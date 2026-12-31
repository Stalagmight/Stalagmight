//! Install an already parsed project while retaining the current tree on failure.
use std::path::Path;

use super::speleodb_cache::LocalEditsPolicy;
use super::speleodb_sidecars::SetAsideSidecars;
use super::AppState;
use crate::models::Project;
use crate::persistence::{open_sqlite_sidecar, Database};
use crate::speleodb::SpeleoDbError;

impl AppState {
    /// Caller holds project through file installation and the prepared state commit.
    pub(super) fn install_prepared_database(
        &self,
        source: &Path,
        dest: &Path,
        prepared: Database,
        current: Option<&Project>,
        policy: LocalEditsPolicy,
    ) -> Result<Database, SpeleoDbError> {
        let io_error = |error: std::io::Error| SpeleoDbError::Io(error.to_string());
        let parent = dest.parent().unwrap_or_else(|| Path::new("."));
        let mut backup = tempfile::NamedTempFile::new_in(parent).map_err(io_error)?;
        #[cfg(test)]
        if policy == LocalEditsPolicy::Protect {
            super::project_io::before_replace::run(dest);
        }
        let mut database = self
            .database
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let had_file = match dest.symlink_metadata() {
            Ok(meta) if meta.is_file() => true,
            Ok(_) => {
                return Err(SpeleoDbError::Io(
                    "expected a regular cache file".to_owned(),
                ))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(error) => return Err(io_error(error)),
        };
        if policy == LocalEditsPolicy::Protect {
            let link = prepared
                .load_speleo_link()
                .map_err(|e| SpeleoDbError::Io(e.to_string()))?
                .ok_or(SpeleoDbError::NoRemoteProject)?;
            super::speleodb_cache_install::guard_disk_copy(
                &link.project_id,
                dest,
                database.as_mut(),
            )?;
        }
        // Windows requires both SQLite handles closed before replacing their files.
        drop(prepared);
        database.take();
        drop(database);
        let reopen_current = |error: String| -> Result<Database, SpeleoDbError> {
            if let Some(path) = current.and_then(|project| project.file_path.as_deref()) {
                let original = Database::open_existing(path).map_err(|e| {
                    SpeleoDbError::Io(format!("could not reopen original project: {e}"))
                })?;
                *self
                    .database
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(original);
            }
            Err(SpeleoDbError::Io(format!(
                "could not replace project: {error}"
            )))
        };
        if had_file {
            // Copy through the private handle so the outgoing file's sharing
            // permissions cannot make the backup readable by other users.
            let saved = open_sqlite_sidecar(dest).and_then(|mut input| {
                std::io::copy(&mut input, backup.as_file_mut())?;
                backup.as_file().sync_all()?;
                Ok(())
            });
            if let Err(error) = saved {
                return reopen_current(error.to_string());
            }
        }
        // With both handles closed, a sidecar beside `dest` is the outgoing file's;
        // see `speleodb_sidecars`. A failure to move it replaces nothing.
        let sidecars = match SetAsideSidecars::take(dest) {
            Ok(sidecars) => sidecars,
            Err(error) => return reopen_current(error.to_string()),
        };
        if let Err(error) = std::fs::rename(source, dest) {
            sidecars.restore();
            return reopen_current(error.to_string());
        }
        match Database::open_existing(dest) {
            Ok(db) => {
                sidecars.discard();
                super::speleodb_cache_install::sync_cache_directory(dest);
                Ok(db)
            }
            Err(error) => {
                // The outgoing sidecars may only go back beside the outgoing bytes:
                // beside the NEW file they are exactly the replay being prevented.
                #[cfg(test)]
                super::project_io::before_replace::run(dest);
                if !had_file {
                    sidecars.discard();
                } else if let Err(restore) = backup.into_temp_path().persist(dest) {
                    // SetAsideSidecars retains and logs the matching journals on drop.
                    tracing::error!(
                        %error, restore = %restore.error, backup = %restore.path.display(),
                        "Could not reopen the replacement or restore the original SpeleoDB project"
                    );
                    if let Err(mut keep) = restore.path.keep() {
                        keep.path.disable_cleanup(true);
                        tracing::warn!(error = %keep.error, "Could not clear the backup's temporary attributes");
                    }
                    return Err(io_error(restore.error));
                } else {
                    sidecars.restore();
                    super::speleodb_cache_install::sync_cache_directory(dest);
                }
                reopen_current(error.to_string())
            }
        }
    }
}
