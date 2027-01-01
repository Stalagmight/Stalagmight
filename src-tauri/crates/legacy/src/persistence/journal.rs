//! A hot rollback journal can resize the file on the first schema read,
//! before SQLite accepts a page limit. Check its destinations before opening SQLite.

use anyhow::{Context as _, Result};
use std::fs::File;
use std::io::{BufReader, Read as _, Seek as _, SeekFrom};
use std::time::{Duration, Instant};

const MAGIC: &[u8; 8] = b"\xd9\xd5\x05\xf9\x20\xa1\x63\xd7";
const WAL_MAGIC_LE: u32 = 0x377f_0682;
const WAL_MAGIC_BE: u32 = 0x377f_0683;

fn valid_size(size: u32, minimum: u32) -> bool {
    size.is_power_of_two() && (minimum..=65_536).contains(&size)
}

// Old journals with no page size use the pager's initial database page size.
fn database_page_size(mut file: File) -> Result<u32> {
    let mut header = [0; 18];
    file.read_exact(&mut header)?;
    let size = match u16::from_be_bytes([header[16], header[17]]) {
        1 => 65_536,
        n => u32::from(n),
    };
    anyhow::ensure!(valid_size(size, 512), "Unknown rollback page size");
    Ok(size)
}

pub fn check_bounds(
    mut file: File,
    database: impl Fn() -> std::io::Result<File>,
    max_bytes: u64,
    started: Instant,
    deadline: Duration,
) -> Result<()> {
    let len = file.metadata()?.len();
    anyhow::ensure!(len <= max_bytes, "The rollback journal is too large");
    // A super-journal can direct SQLite to another file. Stalagmight only
    // writes single-database transactions, so even a suspect footer is refused.
    if len >= 16 {
        file.seek(SeekFrom::End(-8))?;
        let mut tail = [0; 8];
        file.read_exact(&mut tail)?;
        anyhow::ensure!(&tail != MAGIC, "Unexpected SQLite super-journal pointer");
        file.rewind()?;
    }
    let mut journal = BufReader::with_capacity(64 * 1024, file);
    let mut offset = 0;
    let mut sector = 0;
    let mut page_size = 0;
    let check_time = || -> Result<()> {
        anyhow::ensure!(
            started.elapsed() < deadline,
            "Checking the journal took too long"
        );
        Ok(())
    };
    while offset + 28 <= len {
        check_time()?;
        let mut header = [0; 28];
        journal.read_exact(&mut header)?;
        if &header[..8] != MAGIC {
            break;
        }
        let field =
            |i: usize| u32::from_be_bytes([header[i], header[i + 1], header[i + 2], header[i + 3]]);
        // SQLite uses the first header's geometry for all subsequent segments.
        if offset == 0 {
            sector = field(20);
            page_size = field(24);
            if page_size == 0 {
                page_size = database_page_size(database()?)?;
            }
            anyhow::ensure!(
                valid_size(sector, 512) && valid_size(page_size, 512),
                "Invalid rollback journal geometry"
            );
        }
        let max_pages = max_bytes / u64::from(page_size);
        anyhow::ensure!(
            u64::from(field(16)) <= max_pages,
            "The rollback database is too large"
        );
        let count = field(8);
        let stride = u64::from(page_size) + 8;
        offset += u64::from(sector);
        journal.seek_relative(i64::from(sector) - 28)?;
        // A count of 0 or 0xffffffff runs to EOF. A torn last record cannot play back.
        let mut remaining = if count == 0 {
            u64::MAX
        } else {
            u64::from(count)
        };
        while remaining > 0 {
            if offset + stride > len {
                return Ok(());
            }
            check_time()?;
            let mut page = [0; 4];
            journal.read_exact(&mut page)?;
            anyhow::ensure!(
                u64::from(u32::from_be_bytes(page)) <= max_pages,
                "The rollback page number is too large"
            );
            journal.seek_relative(i64::from(page_size) + 4)?;
            offset += stride;
            remaining -= 1;
        }
        let next = offset.next_multiple_of(u64::from(sector));
        journal.seek_relative(i64::try_from(next - offset)?)?;
        offset = next;
    }
    Ok(())
}

/// Refuse a WAL whose committed or uncommitted frames target a page past
/// `max_bytes`, before SQLite replays or checkpoints them.
pub fn check_wal_bounds(
    file: File,
    max_bytes: u64,
    started: Instant,
    deadline: Duration,
) -> Result<()> {
    let len = file.metadata()?.len();
    anyhow::ensure!(len <= max_bytes, "The WAL is too large");
    if len < 32 {
        return Ok(());
    }
    let mut wal = BufReader::with_capacity(64 * 1024, file);
    let mut header = [0u8; 32];
    wal.read_exact(&mut header)?;
    let word =
        |buf: &[u8], i: usize| u32::from_be_bytes([buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]);
    let magic = word(&header, 0);
    if magic != WAL_MAGIC_LE && magic != WAL_MAGIC_BE {
        return Ok(());
    }
    let page_size = word(&header, 8);
    anyhow::ensure!(valid_size(page_size, 512), "Invalid WAL page size");
    let header_salt = &header[16..24];
    let max_pages = max_bytes / u64::from(page_size);
    let stride = u64::from(page_size) + 24;
    let mut offset = 32_u64;
    let check_time = || -> Result<()> {
        anyhow::ensure!(
            started.elapsed() < deadline,
            "Checking the WAL took too long"
        );
        Ok(())
    };
    while offset + stride <= len {
        check_time()?;
        let mut frame = [0u8; 24];
        wal.read_exact(&mut frame)?;
        if &frame[8..16] != header_salt {
            break;
        }
        let pgno = word(&frame, 0);
        let db_size = word(&frame, 4);
        anyhow::ensure!(
            u64::from(pgno) <= max_pages,
            "The WAL page number is too large"
        );
        anyhow::ensure!(
            u64::from(db_size) <= max_pages,
            "The WAL database is too large"
        );
        wal.seek_relative(i64::from(page_size))?;
        offset += stride;
    }
    Ok(())
}

/// SQLite may raise the requested limit to accommodate pages already
/// committed in the WAL. Refuse that increase before checkpointing.
pub fn limit_pages(conn: &rusqlite::Connection, max_bytes: u64) -> Result<()> {
    let page_size: i64 = conn.query_row("PRAGMA page_size", [], |row| row.get(0))?;
    let pages = i64::try_from(max_bytes)?
        .checked_div(page_size)
        .context("Invalid database page size")?;
    let current: i64 = conn.query_row("PRAGMA page_count", [], |row| row.get(0))?;
    anyhow::ensure!(current <= pages, "The database is too large");
    let actual: i64 =
        conn.pragma_update_and_check(None, "max_page_count", pages, |row| row.get(0))?;
    anyhow::ensure!(actual <= pages, "The database is too large");
    Ok(())
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "unit tests fail loudly on setup or assertion errors"
)]
mod tests {
    use super::{check_bounds, check_wal_bounds};
    use std::time::{Duration, Instant};

    #[test]
    fn check_bounds_and_check_wal_bounds_reject_oversized_files_immediately() {
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join("oversized.stalx-journal");
        let wal = dir.path().join("oversized.stalx-wal");
        let db = dir.path().join("oversized.stalx");
        std::fs::write(&db, vec![0u8; 64]).unwrap();
        std::fs::write(&journal, vec![0u8; 256]).unwrap();
        std::fs::write(&wal, vec![0u8; 256]).unwrap();

        let err = check_bounds(
            std::fs::File::open(&journal).unwrap(),
            || std::fs::File::open(&db),
            128,
            Instant::now(),
            Duration::from_secs(5),
        )
        .unwrap_err();
        assert!(err.to_string().contains("too large"), "{err}");

        let err = check_wal_bounds(
            std::fs::File::open(&wal).unwrap(),
            128,
            Instant::now(),
            Duration::from_secs(5),
        )
        .unwrap_err();
        assert!(err.to_string().contains("too large"), "{err}");
    }
}
