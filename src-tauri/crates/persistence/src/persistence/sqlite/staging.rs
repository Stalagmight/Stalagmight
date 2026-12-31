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

impl Database {
    /// Reserve a private staging file beside the destination. Keep the path
    /// alive until the database has been closed and the save installed.
    pub fn open_staging(destination: &Path) -> Result<(tempfile::TempPath, Self)> {
        let directory = destination
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        // SQLite's NOFOLLOW rejects symlinks in parent components too.
        #[cfg(unix)]
        let directory = directory.canonicalize()?;
        let path = tempfile::Builder::new()
            .prefix(".stalagmight-")
            .suffix(".tmp")
            .tempfile_in(directory)?
            .into_temp_path();
        let conn = Connection::open_with_flags(
            &path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .context("Failed to open staging database")?;
        conn.execute_batch(STAGING_PRAGMAS)?;
        let db = Self { conn };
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
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)?
            .sync_all()?;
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
                    .prefix(".stalagmight-")
                    .suffix(".tmp")
                    .permissions(Permissions::from_mode(0o666))
                    .tempfile_in(staged.parent().context("missing staging directory")?)?;
                probe.as_file().metadata()?.permissions().mode()
            }
            Err(error) => return Err(error.into()),
        };
        fs::set_permissions(staged, Permissions::from_mode(mode & 0o777))?;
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
