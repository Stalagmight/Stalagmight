//! Folding what SQLite left unfinished beside a legacy (SQLite) `.stalx` into
//! the file itself, on a copy the caller owns.
//!
//! A SQLite database is not always one file. An old build killed mid-save
//! leaves its file and a HOT `-journal`: the journal holds the before-images of
//! the pages the interrupted transaction had already written into the file, so
//! the file alone is that half-written transaction, and only the pair is the
//! survey 0.6.0 had committed. A file some other tool left in WAL mode keeps
//! its newest committed transactions in its `-wal` until a checkpoint, so the
//! file alone is an older survey. SQLite finds both by NAME and finishes them on
//! the next read-write open: it rolls a hot journal back into the file, and it
//! reads through a WAL (and checkpoints it when the last connection closes).
//!
//! [`settle`] makes SQLite do exactly that and nothing else (no migration, no
//! other write), so afterwards the file ALONE is what the pair was. It is the
//! frozen reader's own rule (`stalagmight_legacy::open_path` copies the file
//! with its [`SIDECARS`] and opens the copy read-write), so a settled copy is
//! the survey the app's open showed. Run it only on a copy: SQLite writes into
//! the file it settles.

use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result};
use rusqlite::{config::DbConfig, Connection, OpenFlags};

use super::legacy_copy::is_absent;
use super::schema_verdict::{bound, MAX_SURVEY_VALUE_BYTES};

pub(super) mod journal;
pub use journal::check_bounds as check_journal_bounds;

/// The sidecars that can hold part of a database's committed state, as the
/// frozen reader copies them: a `-journal` (rolled back) and a `-wal` (read
/// through). The `-shm` is an index SQLite rebuilds; it is never copied.
pub const SIDECARS: [&str; 2] = ["-journal", "-wal"];

/// A new database must also have a free name for SQLite's shared-memory index.
pub(super) const ALL_SIDECARS: [&str; 3] = ["-journal", "-wal", "-shm"];

pub fn sidecars_absent(path: &Path) -> bool {
    ALL_SIDECARS
        .iter()
        .all(|suffix| is_absent(&sidecar_of(path, suffix)))
}

/// `db`'s file name with `suffix` appended, beside it (where SQLite looks).
pub fn sidecar_of(db: &Path, suffix: &str) -> PathBuf {
    let mut name = db.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Stream the journal and WAL into the private directory under the same
/// byte cap as the main file. A fresh file avoids carrying a Windows
/// read-only attribute onto a copy SQLite must be able to recover.
pub fn copy_sidecars(
    beside: &Path,
    copy: &Path,
    main_bytes: u64,
    max_bytes: u64,
) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind};
    let mut remaining = max_bytes.saturating_sub(main_bytes);
    for suffix in SIDECARS {
        let from = sidecar_of(beside, suffix);
        let over_cap = || {
            Error::new(
                ErrorKind::FileTooLarge,
                format!(
                    "{} with its SQLite sidecars is larger than the {}-byte file limit",
                    beside.display(),
                    max_bytes
                ),
            )
        };
        let (src, meta) = match super::open_regular_nofollow(&from) {
            Ok(opened) => opened,
            Err(_) if is_absent(&from) => continue,
            Err(e) if e.kind() == ErrorKind::InvalidInput => {
                return Err(Error::new(
                    e.kind(),
                    format!("{} is not a regular file", from.display()),
                ));
            }
            Err(e) => {
                return Err(Error::new(
                    e.kind(),
                    format!("could not read {}: {e}", from.display()),
                ))
            }
        };
        if meta.len() > remaining {
            return Err(over_cap());
        }
        let copied = std::fs::File::create(sidecar_of(copy, suffix))
            .and_then(|mut dst| std::io::copy(&mut src.take(remaining.saturating_add(1)), &mut dst))
            .map_err(|e| Error::new(e.kind(), format!("could not copy {}: {e}", from.display())))?;
        remaining = remaining.checked_sub(copied).ok_or_else(over_cap)?;
    }
    Ok(())
}

/// Fold the hot journal or the WAL beside the SQLite file `copy` into it,
/// then remove every sidecar SQLite left beside it (`-journal`, `-wal`,
/// `-shm`). A clean file is read and left as it was.
///
/// An error leaves `copy` and its sidecars in a state SQLite can still finish
/// (a rollback and a checkpoint are crash safe and can run again), but the
/// caller should treat the copy as unusable.
pub fn settle(copy: &Path) -> Result<()> {
    settle_with_deadline(
        copy,
        Duration::from_mins(1),
        super::stalx_v2::MAX_PROJECT_FILE_BYTES,
    )
}

/// SQLite may raise the requested limit to accommodate pages already
/// committed in the WAL. Refuse that increase before checkpointing.
pub(super) fn limit_pages(conn: &Connection, max_bytes: u64) -> Result<()> {
    let page_size: i64 = conn.query_row("PRAGMA page_size", [], |row| row.get(0))?;
    let pages = i64::try_from(max_bytes)?
        .checked_div(page_size)
        .context("Invalid database page size")?;
    let actual: i64 =
        conn.pragma_update_and_check(None, "max_page_count", pages, |row| row.get(0))?;
    anyhow::ensure!(actual <= pages, "The database is too large");
    Ok(())
}

pub(super) fn settle_with_deadline(copy: &Path, deadline: Duration, max_bytes: u64) -> Result<()> {
    let started = Instant::now();
    journal::check_bounds(copy, max_bytes, started, deadline)?;
    anyhow::ensure!(
        started.elapsed() < deadline,
        "Checking the database took too long"
    );
    let mut conn = Connection::open_with_flags(
        copy,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .context("could not open the copy read-write")?;
    // A refusal must not checkpoint an oversized WAL when the connection drops.
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    bound(
        &mut conn,
        MAX_SURVEY_VALUE_BYTES,
        deadline.saturating_sub(started.elapsed()),
    )?;
    // Reading the schema rolls back a hot journal first. Keep the typed
    // SQLite error so recovery can still distinguish damage from a refusal.
    stalagmight_legacy::persistence::check_schema(&conn)?;
    limit_pages(&conn, max_bytes)?;
    if started.elapsed() >= deadline {
        anyhow::bail!("Checking the database took too long");
    }
    // A WAL's committed frames go into the file; TRUNCATE also empties the log.
    // On a file that is not in WAL mode this is a no-op that answers (0, -1, -1).
    let blocked: i64 = conn
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
        .context("could not checkpoint the write-ahead log")?;
    if blocked != 0 {
        anyhow::bail!("the write-ahead log could not be checkpointed completely");
    }
    if started.elapsed() >= deadline {
        anyhow::bail!("Checkpointing the database took too long");
    }
    conn.close()
        .map_err(|(_, e)| e)
        .context("could not close the copy")?;
    anyhow::ensure!(
        std::fs::metadata(copy)?.len() <= max_bytes,
        "The settled database is too large"
    );
    for suffix in ALL_SIDECARS {
        match std::fs::remove_file(sidecar_of(copy, suffix)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(anyhow::Error::new(e).context(format!(
                    "could not remove the copy's {suffix} after settling it"
                )))
            }
        }
    }
    Ok(())
}
