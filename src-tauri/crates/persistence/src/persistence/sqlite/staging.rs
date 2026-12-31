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

fn sync_staging(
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
fn apply_sharing_mode(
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

fn staging_directory(destination: &Path) -> &Path {
    destination
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

impl Database {
    /// A crash can strand a staging file. Leave recent files to concurrent saves.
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
            if !name
                .to_str()
                .is_some_and(|s| s.starts_with(STAGING_PREFIX) && s.ends_with(STAGING_SUFFIX))
                || Some(name.as_os_str()) == destination.file_name()
            {
                continue;
            }
            // DirEntry::metadata does not follow symlinks.
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_file() && meta.modified().is_ok_and(|mtime| mtime < cutoff) {
                let _ = std::fs::remove_file(entry.path());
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
        sync_staging(file.sync_all(), || file.sync_data())?;
        Ok(())
    }

    /// Keep staging private until installation. An empty sibling lets the
    /// filesystem apply the directory defaults and umask without changing
    /// process-wide state.
    #[cfg(unix)]
    pub fn apply_save_permissions(staged: &Path, destination: &Path) -> Result<()> {
        use std::fs::{self, Permissions};
        use std::os::unix::fs::PermissionsExt as _;
        let mode = match fs::metadata(destination) {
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
        apply_sharing_mode(
            file.metadata()?.permissions().mode(),
            mode | 0o200,
            |desired| file.set_permissions(Permissions::from_mode(desired)),
        );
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
    use super::sync_staging;
    use std::io::{Error, ErrorKind};

    #[cfg(unix)]
    #[test]
    fn sharing_changes_are_optional_and_skip_matching_permissions() {
        let calls = std::cell::Cell::new(0);
        let denied = |mode| {
            assert_eq!(mode, 0o664);
            calls.set(calls.get() + 1);
            Err(Error::from_raw_os_error(libc::EPERM))
        };
        super::apply_sharing_mode(0o600, 0o100_600, denied);
        assert_eq!(calls.get(), 0);
        super::apply_sharing_mode(0o600, 0o104_664, denied);
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn only_unsupported_sync_can_fall_back_or_be_skipped() {
        let unsupported = || Err(Error::from(ErrorKind::Unsupported));
        let full = || Err(Error::from(ErrorKind::StorageFull));
        assert!(sync_staging(unsupported(), unsupported).is_ok());
        assert!(sync_staging(unsupported(), full).is_err());
        assert!(sync_staging(full(), || Ok(())).is_err());
        assert!(sync_staging(Ok(()), full).is_ok());
        #[cfg(unix)]
        for code in [libc::ENOTSUP, libc::EINVAL] {
            let called = std::cell::Cell::new(false);
            assert!(sync_staging(Err(Error::from_raw_os_error(code)), || {
                called.set(true);
                Ok(())
            })
            .is_ok());
            assert!(called.get());
            assert!(sync_staging(Err(Error::from_raw_os_error(code)), || {
                Err(Error::from_raw_os_error(libc::EIO))
            })
            .is_err());
        }
    }
}
