//! The file a save builds beside the project and then renames over it.
//!
//! Nothing reads it as the project before the rename, so SQLite's own safety
//! (a rollback journal, a disk sync per commit) protects nothing there and was
//! most of a save's time. It is written with both off, in one transaction, and
//! synced to disk once, closed and complete, before the rename.
//!
//! The price is that a failed write cannot be rolled back. After ANY error on a
//! staging connection the file must be deleted, never finished; a save that
//! wants to go on without the part that failed builds a new one.

use std::fs::Metadata;
use std::path::Path;

use anyhow::{Context, Result};
use rusqlite::Connection;

use super::{Database, SCHEMA_VERSION};

/// No journal, no syncs, and room for a whole project in memory, so the file is
/// written about once per page. All of it is per connection: none of it is
/// stored in the file.
const STAGING_PRAGMAS: &str = "PRAGMA journal_mode = OFF;
     PRAGMA synchronous = OFF;
     PRAGMA cache_size = -64000;
     PRAGMA temp_store = MEMORY;";

fn unsupported_sync(error: &std::io::Error) -> bool {
    if error.kind() == std::io::ErrorKind::Unsupported {
        return true;
    }
    #[cfg(unix)]
    if matches!(error.raw_os_error(), Some(libc::ENOTSUP | libc::EINVAL)) {
        return true;
    }
    false
}

pub(super) fn sync_staging(file: &std::fs::File) -> std::io::Result<()> {
    sync_with_fallback(file.sync_all(), || file.sync_data())
}

fn sync_with_fallback(
    full: std::io::Result<()>,
    data: impl FnOnce() -> std::io::Result<()>,
) -> std::io::Result<()> {
    match full {
        Err(error) if unsupported_sync(&error) => match data() {
            Err(error) if unsupported_sync(&error) => {
                tracing::warn!(%error, "The filesystem does not support syncing the staged project");
                Ok(())
            }
            result => result,
        },
        result => result,
    }
}

#[cfg(unix)]
pub(super) fn apply_sharing_mode(file: &std::fs::File, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    set_sharing_mode_if_changed(
        file.metadata()?.permissions().mode(),
        mode | 0o200,
        |desired| file.set_permissions(std::fs::Permissions::from_mode(desired)),
    );
    Ok(())
}

#[cfg(unix)]
fn set_sharing_mode_if_changed(
    current: u32,
    desired: u32,
    set_mode: impl FnOnce(u32) -> std::io::Result<()>,
) {
    let desired = desired & 0o777;
    if current & 0o777 != desired {
        if let Err(error) = set_mode(desired) {
            tracing::warn!(%error, "Could not apply the project's sharing permissions");
        }
    }
}

const STAGING_PREFIX: &str = ".stalagmight-";
const STAGING_SUFFIX: &str = ".tmp";
pub(super) const PROBE_PREFIX: &str = ".stalagmight-probe-";
pub(super) const BACKUP_PREFIX: &str = ".stalagmight-backup-";

fn temporary_id(id: &str) -> bool {
    id.len() == 6 && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn staging_name(name: &str) -> bool {
    name.strip_prefix(BACKUP_PREFIX)
        .or_else(|| name.strip_prefix(STAGING_PREFIX))
        .and_then(|s| s.strip_suffix(STAGING_SUFFIX))
        .is_some_and(temporary_id)
}

fn probe_entry_name(name: &str) -> bool {
    let database = ["-wal", "-journal", "-shm", ".vacuum.tmp"]
        .into_iter()
        .find_map(|suffix| name.strip_suffix(suffix))
        .unwrap_or(name);
    database
        .strip_suffix(".stalx")
        .or_else(|| database.strip_suffix(".plnx"))
        .is_some_and(|stem| !stem.is_empty())
}

fn remove_stale_probe(path: &Path) -> std::io::Result<()> {
    // Validate the entire directory first. A failed repair can leave the
    // only surviving journals in a sidecars directory here.
    let mut files = Vec::new();
    for entry in std::fs::read_dir(path)? {
        let entry = entry?;
        if !entry.file_type()?.is_file()
            || !entry.file_name().to_str().is_some_and(probe_entry_name)
        {
            return Ok(());
        }
        files.push(entry.path());
    }
    // A concurrent addition must survive even after the check.
    for file in files {
        std::fs::remove_file(file)?;
    }
    std::fs::remove_dir(path)
}

// Some filesystems support neither exclusive rename nor hard links.
fn unsupported_persist(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    if matches!(
        error.raw_os_error(),
        Some(libc::ENOSYS | libc::EINVAL | libc::EOPNOTSUPP | libc::EXDEV)
    ) {
        return true;
    }
    error.kind() == std::io::ErrorKind::Unsupported
}

fn copy_new(destination: &Path, mut source: impl std::io::Read, mode: u32) -> Result<Metadata> {
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    #[cfg(not(unix))]
    let _ = mode;
    let mut file = options.write(true).create_new(true).open(destination)?;
    let result = (|| -> std::io::Result<Metadata> {
        std::io::copy(&mut source, &mut file)?;
        #[cfg(unix)]
        apply_sharing_mode(&file, mode)?;
        sync_staging(&file)?;
        file.metadata()
    })();
    if result.is_err() {
        // The destination may have been replaced while we were writing.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            let ours = file.metadata()?;
            let current = destination.symlink_metadata()?;
            anyhow::ensure!(
                (ours.dev(), ours.ino()) == (current.dev(), current.ino()),
                "destination changed during copy"
            );
        }
        drop(file);
        std::fs::remove_file(destination)?;
    }
    Ok(result?)
}

fn copy_after_failed_persist(
    error: tempfile::PathPersistError,
    destination: &Path,
) -> Result<Metadata> {
    if !unsupported_persist(&error.error) {
        return Err(error.error.into());
    }
    let source = super::probe::open_regular(&error.path, true)?;
    #[cfg(unix)]
    let mode = std::os::unix::fs::PermissionsExt::mode(&source.metadata()?.permissions());
    #[cfg(not(unix))]
    let mode = 0;
    copy_new(destination, source, mode)
}

fn staging_directory(destination: &Path) -> &Path {
    destination
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

impl Database {
    /// Install a save or backup without replacing a concurrent writer's file.
    /// Return the installed file's identity without reopening a possibly replaced path.
    pub fn install_new_file(staged: tempfile::TempPath, destination: &Path) -> Result<Metadata> {
        let metadata = staged.metadata()?;
        #[cfg(any(test, feature = "test-support"))]
        if let Some(error) = faults::NEXT_PERSIST_ERROR.take() {
            return copy_after_failed_persist(
                tempfile::PathPersistError {
                    error,
                    path: staged,
                },
                destination,
            );
        }
        match staged.persist_noclobber(destination) {
            Ok(()) => Ok(metadata),
            Err(error) => copy_after_failed_persist(error, destination),
        }
    }

    /// Leave recent staging files and probe directories to concurrent operations.
    pub fn sweep_stale_staging(destination: &Path) {
        let directory = staging_directory(destination);
        let Ok(entries) = std::fs::read_dir(directory) else {
            return;
        };
        let Some(cutoff) =
            std::time::SystemTime::now().checked_sub(std::time::Duration::from_hours(1))
        else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if Some(name.as_os_str()) == destination.file_name() {
                continue;
            }
            let Some(name) = name.to_str() else { continue };
            let probe = name.strip_prefix(PROBE_PREFIX).is_some_and(temporary_id);
            if !probe && !staging_name(name) {
                continue;
            }
            // DirEntry::metadata does not follow symlinks.
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.modified().is_ok_and(|mtime| mtime < cutoff) {
                continue;
            }
            if !probe && meta.is_file() {
                let _ = std::fs::remove_file(entry.path());
            } else if probe && meta.is_dir() {
                let _ = remove_stale_probe(&entry.path());
            }
        }
    }

    /// Reserve a private staging file beside the destination. Keep the path
    /// alive until the database has been closed and the save installed.
    pub fn open_staging(destination: &Path) -> Result<(tempfile::TempPath, Self)> {
        let directory = staging_directory(destination);
        // SQLite's NOFOLLOW rejects symlinks in parent components too.
        #[cfg(unix)]
        let directory = directory.canonicalize()?;
        let path = tempfile::Builder::new()
            .prefix(STAGING_PREFIX)
            .suffix(STAGING_SUFFIX)
            .tempfile_in(directory)?
            .into_temp_path();
        let conn = Connection::open_with_flags(
            &path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .context("Failed to open staging database")?;
        conn.execute_batch(STAGING_PRAGMAS)?;
        let db = Self::from_connection(conn, Some(&path))?;
        db.enable_foreign_keys()?;
        db.conn.execute_batch("BEGIN")?;
        db.init_schema()?;
        db.set_user_version(SCHEMA_VERSION)?;
        #[cfg(any(test, feature = "test-support"))]
        faults::inject(&db.conn)?;
        Ok((path, db))
    }

    /// Commit the staging file, close it, and sync it to disk. `path` is the one
    /// [`Self::open_staging`] returned. Only after this may it be renamed over the
    /// project: a rename that reaches the disk before the data would leave the
    /// project's name on a file that is not all there.
    pub fn finish_staging(self, path: &Path) -> Result<()> {
        self.conn
            .execute_batch("COMMIT; PRAGMA journal_mode = DELETE;")?;
        self.conn.close().map_err(|(_, error)| error)?;
        // Windows syncs a file only through a handle that may write to it.
        let mut options = std::fs::OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        let file = options.read(true).write(true).open(path)?;
        sync_staging(&file)?;
        Ok(())
    }

    /// Keep staging private until installation. An empty sibling lets the
    /// filesystem apply the directory defaults and umask without changing
    /// process-wide state.
    #[cfg(unix)]
    pub fn apply_save_permissions(staged: &Path, destination: &Path) -> Result<()> {
        use std::fs::{self, Permissions};
        use std::os::unix::fs::PermissionsExt as _;
        let mode = match fs::symlink_metadata(destination) {
            Ok(meta) if meta.is_file() => meta.permissions().mode(),
            Ok(_) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let probe = tempfile::Builder::new()
                    .prefix(STAGING_PREFIX)
                    .suffix(STAGING_SUFFIX)
                    .permissions(Permissions::from_mode(0o666))
                    .tempfile_in(staged.parent().context("missing staging directory")?)?;
                probe.as_file().metadata()?.permissions().mode()
            }
            Err(error) => return Err(error.into()),
        };
        let file = super::probe::open_regular(staged, true)?;
        apply_sharing_mode(&file, mode)?;
        Ok(())
    }

    /// Run `write` in a transaction: the one already open on this connection (a
    /// staging file is one transaction from end to end), or else its own.
    pub(super) fn in_transaction<T>(
        &self,
        write: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        if !self.conn.is_autocommit() {
            return write(&self.conn);
        }
        let tx = self.conn.unchecked_transaction()?;
        let written = write(&tx)?;
        tx.commit()?;
        Ok(written)
    }
}

/// Failures injected into staging files, for the tests of what a save does when
/// one of its writes fails.
#[cfg(any(test, feature = "test-support"))]
pub(super) mod faults {
    use std::cell::RefCell;

    thread_local! {
        static NEXT: RefCell<Option<String>> = const { RefCell::new(None) };
        pub(super) static NEXT_PERSIST_ERROR: std::cell::Cell<Option<std::io::Error>> = const { std::cell::Cell::new(None) };
    }

    pub fn fail_next_persist(error: std::io::Error) {
        NEXT_PERSIST_ERROR.set(Some(error));
    }

    /// Run `sql` on the next staging file this thread opens, right after its
    /// tables are created. A trigger that raises makes one later write fail.
    pub fn inject_into_next_staging(sql: &str) {
        NEXT.with(|next| *next.borrow_mut() = Some(sql.to_string()));
    }

    pub(super) fn inject(conn: &rusqlite::Connection) -> anyhow::Result<()> {
        if let Some(sql) = NEXT.with(|next| next.borrow_mut().take()) {
            conn.execute_batch(&sql)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::sync_with_fallback;
    use std::io::{Error, ErrorKind};

    #[test]
    fn probe_cleanup_accepts_only_database_names_and_exact_sidecar_suffixes() {
        for database in ["cave.stalx", "dive.1.plnx"] {
            for suffix in ["", "-wal", "-journal", "-shm", ".vacuum.tmp"] {
                assert!(super::probe_entry_name(&format!("{database}{suffix}")));
            }
        }
        for name in [
            ".stalx",
            ".plnx-wal",
            "notes.txt",
            "probe.stalx.bak",
            "plan.plnx-wal-shm",
        ] {
            assert!(!super::probe_entry_name(name), "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn probe_cleanup_keeps_every_entry_if_a_plan_sidecar_is_a_symlink() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let probe = dir.path().join(".stalagmight-probe-x7Y6z5");
        std::fs::create_dir(&probe)?;
        let plan = probe.join("dive.plnx");
        let wal = probe.join("dive.plnx-wal");
        std::fs::write(&plan, b"copy")?;
        std::os::unix::fs::symlink(&plan, &wal)?;
        super::remove_stale_probe(&probe)?;
        assert!(plan.exists());
        assert!(wal.is_symlink());
        std::fs::remove_file(&wal)?;
        std::fs::write(&wal, b"journal")?;
        super::remove_stale_probe(&probe)?;
        assert!(!probe.exists());
        Ok(())
    }

    #[test]
    fn exclusive_copy_is_only_for_unsupported_persist_and_cleans_up() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let dest = dir.path().join("new");
        let fallback = |error| -> anyhow::Result<std::fs::Metadata> {
            let staged = tempfile::NamedTempFile::new_in(dir.path())?;
            std::fs::write(staged.path(), b"complete")?;
            super::copy_after_failed_persist(
                tempfile::PathPersistError {
                    error,
                    path: staged.into_temp_path(),
                },
                &dest,
            )
        };
        assert!(fallback(Error::from(ErrorKind::PermissionDenied)).is_err());
        assert!(!dest.exists());
        #[cfg(unix)]
        for code in [libc::ENOSYS, libc::EINVAL, libc::EOPNOTSUPP, libc::EXDEV] {
            fallback(Error::from_raw_os_error(code))?;
            assert_eq!(std::fs::read(&dest)?, b"complete");
            std::fs::remove_file(&dest)?;
        }
        fallback(Error::from(ErrorKind::Unsupported))?;
        std::fs::write(&dest, b"competing writer")?;
        assert!(fallback(Error::from(ErrorKind::Unsupported)).is_err());
        assert_eq!(std::fs::read(&dest)?, b"competing writer");
        std::fs::remove_file(&dest)?;
        struct Failed;
        impl std::io::Read for Failed {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(Error::other("copy failed"))
            }
        }
        use std::io::Read as _;
        assert!(super::copy_new(&dest, b"partial".as_slice().chain(Failed), 0o600).is_err());
        assert_eq!(dir.path().read_dir()?.count(), 0);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn sharing_changes_are_optional_and_skip_matching_permissions() {
        let calls = std::cell::Cell::new(0);
        let denied = |mode| {
            assert_eq!(mode, 0o664);
            calls.set(calls.get() + 1);
            Err(Error::from_raw_os_error(libc::EPERM))
        };
        super::set_sharing_mode_if_changed(0o600, 0o100_600, denied);
        assert_eq!(calls.get(), 0);
        super::set_sharing_mode_if_changed(0o600, 0o104_664, denied);
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn only_unsupported_sync_can_fall_back_or_be_skipped() {
        let unsupported = || Err(Error::from(ErrorKind::Unsupported));
        let full = || Err(Error::from(ErrorKind::StorageFull));
        assert!(sync_with_fallback(unsupported(), unsupported).is_ok());
        assert!(sync_with_fallback(unsupported(), full).is_err());
        assert!(sync_with_fallback(full(), || Ok(())).is_err());
        assert!(sync_with_fallback(Ok(()), full).is_ok());
        #[cfg(unix)]
        for code in [libc::ENOTSUP, libc::EINVAL] {
            let called = std::cell::Cell::new(false);
            assert!(sync_with_fallback(Err(Error::from_raw_os_error(code)), || {
                called.set(true);
                Ok(())
            })
            .is_ok());
            assert!(called.get());
            assert!(sync_with_fallback(Err(Error::from_raw_os_error(code)), || {
                Err(Error::from_raw_os_error(libc::EIO))
            })
            .is_err());
        }
    }
}
