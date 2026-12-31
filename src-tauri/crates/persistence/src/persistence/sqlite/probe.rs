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

    pub(super) fn repair() -> Self {
        Self {
            expires: Instant::now() + Duration::from_mins(1),
            ..Self::default()
        }
    }

    /// Keep long-lived project handles usable after the schema probe finishes.
    pub(crate) fn run<T>(
        &self,
        conn: &mut Connection,
        check: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        self.check_deadline()?;
        let limit = Limit::SQLITE_LIMIT_LENGTH;
        let old = conn.set_limit(limit, self.max_value_bytes)?;
        let expires = self.expires;
        conn.progress_handler(1_000, Some(move || Instant::now() >= expires))?;
        let result = check(conn);
        conn.progress_handler(0, None::<fn() -> bool>)?;
        conn.set_limit(limit, old)?;
        self.check_deadline()?;
        result
    }

    fn check_deadline(&self) -> Result<()> {
        ensure!(
            Instant::now() < self.expires,
            "SQLite schema probe timed out"
        );
        Ok(())
    }

    /// Recovery and plan reads still consume file-controlled rows after vetting.
    pub(crate) fn run_bounded<T>(
        &self,
        conn: &mut Connection,
        check: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        let result = self.run(conn, check)?;
        conn.set_limit(Limit::SQLITE_LIMIT_LENGTH, self.max_value_bytes)?;
        Ok(result)
    }
}

/// Resolve an existing alias before looking for journals. SQLite locates
/// them beside the target, even when the caller supplied a symlink.
pub(crate) fn existing_path(path: &Path) -> Result<PathBuf> {
    #[cfg(unix)]
    let path = path.canonicalize()?;
    #[cfg(not(unix))]
    let path = path.to_owned();
    Ok(path)
}

/// Creation must never follow the last component, including a dangling link.
pub(crate) fn writable_path(path: &Path) -> Result<(PathBuf, OpenFlags)> {
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW;
    match path.symlink_metadata() {
        Ok(meta) => ensure!(meta.is_file(), "expected a regular file"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            reject_orphan_sidecars(path)?;
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
        Err(error) => return Err(error.into()),
    }
    // SQLite checks parent components for symlinks too.
    #[cfg(unix)]
    let path = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|dir| {
            dir.canonicalize()
                .map(|dir| dir.join(path.file_name().unwrap_or_default()))
        })
        .transpose()?
        .unwrap_or_else(|| path.to_owned());
    #[cfg(not(unix))]
    let path = path.to_owned();
    Ok((path, flags))
}

fn reject_orphan_sidecars(path: &Path) -> Result<()> {
    for suffix in ["-wal", "-journal", "-shm"] {
        ensure!(
            !sidecar_exists(&sidecar(path, suffix))?,
            "refusing to create a database beside an orphaned SQLite sidecar"
        );
    }
    Ok(())
}

pub(crate) enum DatabaseFiles {
    Missing,
    Standalone,
    WithJournal,
    Wal,
}

fn has_wal_header(path: &Path) -> Result<bool> {
    let mut header = [0; 20];
    match open_regular(path, true)?.read_exact(&mut header) {
        Ok(()) => Ok(header[18] == 2 || header[19] == 2),
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => Ok(false),
        Err(error) => Err(error.into()),
    }
}

pub(crate) fn inspect_files(path: &Path) -> Result<DatabaseFiles> {
    match fs::symlink_metadata(path) {
        Ok(meta) => ensure!(meta.is_file(), "expected a regular file"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            reject_orphan_sidecars(path)?;
            return Ok(DatabaseFiles::Missing);
        }
        Err(error) => return Err(error.into()),
    }
    let wal = sidecar_exists(&sidecar(path, "-wal"))?;
    // A zero-length rollback journal has no pages to recover. Reading such
    // a file must still work when the source directory is read-only.
    let journal = sidecar_size(&sidecar(path, "-journal"))?.is_some_and(|len| len > 0);
    sidecar_exists(&sidecar(path, "-shm"))?;
    // SQLite can create both WAL sidecars on its first read of a checkpointed file.
    Ok(if wal || has_wal_header(path)? {
        DatabaseFiles::Wal
    } else if journal {
        DatabaseFiles::WithJournal
    } else {
        DatabaseFiles::Standalone
    })
}

pub(crate) fn regular_file_exists(path: &Path) -> Result<bool> {
    Ok(!matches!(inspect_files(path)?, DatabaseFiles::Missing))
}

pub(super) fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

pub(super) fn sidecar_exists(path: &Path) -> Result<bool> {
    Ok(sidecar_size(path)?.is_some())
}

fn sidecar_size(path: &Path) -> Result<Option<u64>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(meta.is_file(), "expected a regular file for SQLite sidecar");
            Ok(Some(meta.len()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Refuse symlinks and special files when checking a journal beside a project.
pub fn open_sqlite_sidecar(path: &Path) -> Result<File> {
    open_regular(path, true)
}

// Recheck the opened file in case the directory entry changed after inspection.
pub(crate) fn open_regular(path: &Path, no_follow: bool) -> Result<File> {
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NONBLOCK | if no_follow { libc::O_NOFOLLOW } else { 0 });
    }
    #[cfg(not(unix))]
    if no_follow {
        if !sidecar_exists(path)? {
            return Err(std::io::Error::from(std::io::ErrorKind::NotFound).into());
        }
    }
    let file = options.open(path)?;
    ensure!(file.metadata()?.is_file(), "expected a regular file");
    Ok(file)
}

fn copy_file(path: &Path, dest: &Path, limits: &mut Limits) -> Result<()> {
    limits.check_deadline()?;
    let file = open_regular(path, true)?;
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

/// Vet the committed pages before SQLite can recover anything on the source.
pub(crate) fn vet_before_open(
    path: &Path,
    limits: Limits,
    check: impl FnOnce(&Connection) -> Result<()>,
) -> Result<()> {
    if matches!(
        inspect_files(path)?,
        DatabaseFiles::WithJournal | DatabaseFiles::Wal
    ) {
        vet_copy(path, limits, check)?;
    }
    Ok(())
}

pub(crate) fn vet_copy(
    path: &Path,
    limits: Limits,
    check: impl FnOnce(&Connection) -> Result<()>,
) -> Result<PrivateCopy> {
    let copy = PrivateCopy::new(path, limits, true)?;
    copy.run(check)?;
    Ok(copy)
}

pub(crate) struct PrivateCopy {
    pub(super) dir: tempfile::TempDir,
    pub(crate) path: PathBuf,
    limits: Limits,
}

impl PrivateCopy {
    pub(super) fn run<T>(&self, check: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let mut conn = Connection::open_with_flags(
            &self.path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        let result = self.limits.run(&mut conn, check)?;
        conn.close().map_err(|(_, error)| error)?;
        Ok(result)
    }

    pub(super) fn for_repair(path: &Path) -> Result<Self> {
        // Repair installs by rename and must stay on the original filesystem.
        Self::new(path, Limits::repair(), false)
    }

    fn new(path: &Path, mut limits: Limits, probe_only: bool) -> Result<Self> {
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
        builder.prefix(super::staging::PROBE_PREFIX);
        let dir = match builder.tempdir_in(parent) {
            Err(error)
                if probe_only
                    && matches!(
                        error.kind(),
                        std::io::ErrorKind::PermissionDenied
                            | std::io::ErrorKind::ReadOnlyFilesystem
                    ) =>
            {
                #[cfg(unix)]
                let temp = std::env::temp_dir().canonicalize()?;
                #[cfg(not(unix))]
                let temp = std::env::temp_dir();
                builder.tempdir_in(temp)?
            }
            result => result?,
        };
        let copy = dir
            .path()
            .join(path.file_name().context("missing database filename")?);
        copy_file(path, &copy, &mut limits)?;
        // The WAL index is transient. SQLite rebuilds it from the copied WAL.
        for suffix in ["-journal", "-wal"] {
            let source = sidecar(path, suffix);
            if sidecar_exists(&source)? {
                copy_file(&source, &sidecar(&copy, suffix), &mut limits)?;
            }
        }
        Ok(Self {
            dir,
            path: copy,
            limits,
        })
    }
}
