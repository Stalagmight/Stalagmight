//! A hot rollback journal can resize the file on the first schema read,
//! before SQLite accepts a page limit. Check its destinations before opening SQLite.

use std::io::{BufReader, Read as _, Seek as _, SeekFrom};
use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::Result;

use super::{is_absent, sidecar_of};
use crate::persistence::open_regular_nofollow;

const MAGIC: &[u8; 8] = b"\xd9\xd5\x05\xf9\x20\xa1\x63\xd7";

fn valid_size(size: u32, minimum: u32) -> bool {
    size.is_power_of_two() && (minimum..=65_536).contains(&size)
}

// Old journals with no page size use the pager's initial database page size.
fn database_page_size(copy: &Path) -> Result<u32> {
    let (mut file, _) = open_regular_nofollow(copy)?;
    let mut header = [0; 18];
    file.read_exact(&mut header)?;
    let size = match u16::from_be_bytes([header[16], header[17]]) {
        1 => 65_536,
        n => u32::from(n),
    };
    anyhow::ensure!(valid_size(size, 512), "Unknown rollback page size");
    Ok(size)
}

pub(in crate::persistence) fn check_bounds(
    copy: &Path,
    max_bytes: u64,
    started: Instant,
    deadline: Duration,
) -> Result<()> {
    let path = sidecar_of(copy, "-journal");
    if is_absent(&path) {
        return Ok(());
    }
    let (mut file, metadata) = open_regular_nofollow(&path)?;
    let len = metadata.len();
    // A super-journal can direct SQLite to another file. Stalagmight only
    // writes single-database transactions, so even a suspect footer is refused.
    if len >= 28 {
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
                page_size = database_page_size(copy)?;
            }
            if !valid_size(sector, 32) || !valid_size(page_size, 512) {
                break;
            }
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
        // A count of 0xffffffff runs to EOF. A torn last record cannot play back.
        for _ in 0..count {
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
        }
        let next = offset.next_multiple_of(u64::from(sector));
        journal.seek_relative(i64::try_from(next - offset)?)?;
        offset = next;
    }
    Ok(())
}
