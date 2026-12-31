//! Inspect committed SQLite contents without recovering a journal on the source.

use std::fs::{self, File};
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{ensure, Context, Result};
use rusqlite::{limits::Limit, Connection, OpenFlags};

pub(crate) struct Limits {
    remaining: u64,
    max_value_bytes: i32,
    expires: Instant,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            remaining: 1024 * 1024 * 1024,
            max_value_bytes: 16 * 1024 * 1024,
            expires: Instant::now() + Duration::from_secs(5),
        }
    }
}

impl Limits {
    pub(super) fn untrusted(max_value_bytes: i32, expires: Instant) -> Self {
        let local = Self::default();
        Self {
            remaining: local
                .remaining
                .min(u64::try_from(max_value_bytes).unwrap_or(0)),
            max_value_bytes: local.max_value_bytes.min(max_value_bytes),
            expires: local.expires.min(expires),
        }
    }

    fn check_deadline(&self) -> Result<()> {
        ensure!(
            Instant::now() < self.expires,
            "SQLite schema probe timed out"
        );
        Ok(())
    }
}

enum DatabaseFiles {
    Missing,
    Standalone,
    WithJournal,
}

fn inspect_files(path: &Path) -> Result<DatabaseFiles> {
    match fs::metadata(path) {
        Ok(meta) => ensure!(meta.is_file(), "expected a regular file"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DatabaseFiles::Missing)
        }
        Err(error) => return Err(error.into()),
    }
    let wal = sidecar_exists(&sidecar(path, "-wal"))?;
    let journal = sidecar_exists(&sidecar(path, "-journal"))?;
    sidecar_exists(&sidecar(path, "-shm"))?;
    Ok(if wal || journal {
        DatabaseFiles::WithJournal
    } else {
        DatabaseFiles::Standalone
    })
}

pub(crate) fn regular_file_exists(path: &Path) -> Result<bool> {
    Ok(!matches!(inspect_files(path)?, DatabaseFiles::Missing))
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn sidecar_exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(meta.is_file(), "expected a regular file for SQLite sidecar");
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

// Recheck the opened file in case the directory entry changed after inspection.
pub(crate) fn open_regular(path: &Path, is_sidecar: bool) -> Result<File> {
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NONBLOCK | if is_sidecar { libc::O_NOFOLLOW } else { 0 });
    }
    #[cfg(not(unix))]
    if is_sidecar {
        ensure!(sidecar_exists(path)?, "missing SQLite sidecar");
    }
    let file = options.open(path)?;
    ensure!(file.metadata()?.is_file(), "expected a regular file");
    Ok(file)
}

fn copy_file(path: &Path, dest: &Path, is_sidecar: bool, limits: &mut Limits) -> Result<()> {
    limits.check_deadline()?;
    let file = open_regular(path, is_sidecar)?;
    // Reject sparse files before copying. Bound the read too in case the file grows.
    ensure!(
        file.metadata()?.len() <= limits.remaining,
        "SQLite probe copy exceeds size limit"
    );
    let mut input = file.take(limits.remaining + 1);
    let mut output = File::create_new(dest)?;
    let mut buffer = [0; 8192];
    loop {
        limits.check_deadline()?;
        let n = input.read(&mut buffer)?;
        if n == 0 {
            return Ok(());
        }
        limits.remaining = limits
            .remaining
            .checked_sub(n as u64)
            .context("SQLite probe copy exceeds size limit")?;
        output.write_all(&buffer[..n])?;
    }
}

/// SQLite may roll back a journal or checkpoint a WAL on its first read.
/// Only repair needs a private copy even when there is no sidecar.
pub(crate) fn vet_before_open(
    path: &Path,
    limits: Limits,
    check: impl FnOnce(&Connection) -> Result<()>,
) -> Result<()> {
    if matches!(inspect_files(path)?, DatabaseFiles::WithJournal) {
        vet_copy(path, limits, check)?;
    }
    Ok(())
}

pub(super) fn vet_copy(
    path: &Path,
    mut limits: Limits,
    check: impl FnOnce(&Connection) -> Result<()>,
) -> Result<()> {
    ensure!(regular_file_exists(path)?, "missing SQLite file");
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
    copy_file(path, &copy, false, &mut limits)?;
    // The WAL index is transient. SQLite rebuilds it from the copied WAL.
    for suffix in ["-journal", "-wal"] {
        let source = sidecar(path, suffix);
        if sidecar_exists(&source)? {
            copy_file(&source, &sidecar(&copy, suffix), true, &mut limits)?;
        }
    }
    limits.check_deadline()?;
    let mut conn = Connection::open_with_flags(copy, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.set_limit(Limit::SQLITE_LIMIT_LENGTH, limits.max_value_bytes)?;
    let expires = limits.expires;
    conn.progress_handler(1_000, Some(move || Instant::now() >= expires))?;
    check(&conn)?;
    limits.check_deadline()
}
