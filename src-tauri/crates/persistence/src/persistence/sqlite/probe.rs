//! Inspect committed SQLite contents without recovering a journal on the source.

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{ensure, Context, Result};
use rusqlite::{limits::Limit, Connection, OpenFlags};

pub(crate) fn regular_file_exists(path: &Path) -> Result<bool> {
    match fs::metadata(path) {
        Ok(meta) => {
            ensure!(meta.is_file(), "expected a regular file");
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn copy_file(path: &Path, dest: &Path) -> Result<()> {
    ensure!(regular_file_exists(path)?, "missing SQLite file");
    std::io::copy(&mut File::open(path)?, &mut File::create_new(dest)?)?;
    Ok(())
}

/// SQLite may roll back a journal or checkpoint a WAL on its first read.
/// Only repair needs a private copy even when there is no sidecar.
pub(crate) fn vet_before_open(
    path: &Path,
    check: impl FnOnce(&Connection) -> Result<()>,
) -> Result<()> {
    if regular_file_exists(path)?
        && (regular_file_exists(&sidecar(path, "-journal"))?
            || regular_file_exists(&sidecar(path, "-wal"))?)
    {
        vet_copy(path, check)?;
    }
    Ok(())
}

pub(super) fn vet_copy(path: &Path, check: impl FnOnce(&Connection) -> Result<()>) -> Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let dir = builder.prefix(".stalagmight-probe-").tempdir_in(parent)?;
    let copy = dir
        .path()
        .join(path.file_name().context("missing database filename")?);
    copy_file(path, &copy)?;
    // The WAL index is transient. SQLite rebuilds it from the copied WAL.
    for suffix in ["-journal", "-wal"] {
        let source = sidecar(path, suffix);
        if regular_file_exists(&source)? {
            copy_file(&source, &sidecar(&copy, suffix))?;
        }
    }
    let mut conn = Connection::open_with_flags(copy, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.set_limit(Limit::SQLITE_LIMIT_LENGTH, 16 * 1024 * 1024)?;
    let expires = Instant::now() + Duration::from_secs(5);
    conn.progress_handler(1_000, Some(move || Instant::now() >= expires))?;
    check(&conn)?;
    ensure!(Instant::now() < expires, "SQLite schema probe timed out");
    Ok(())
}
