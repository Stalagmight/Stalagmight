//! Stage downloaded files before the short, session-owned cache commit.
use std::collections::HashMap;
use std::path::Path;

use super::speleodb_cache::{drop_inherited_undo, InheritedUndo, LocalEditsPolicy};
use super::speleodb_sidecars::SetAsideSidecars;
use super::AppState;
use crate::persistence::Database;
use crate::speleodb::SpeleoDbError;

/// Preserve the shared newer-schema refusal through hardened download opens.
pub(super) fn downloaded_file_error(error: anyhow::Error) -> SpeleoDbError {
    if let Some(newer) = error.downcast_ref::<crate::persistence::NewerSchema>() {
        return SpeleoDbError::NewerSchema(crate::persistence::NewerSchema {
            file: "project.stalx".into(),
            ..newer.clone()
        });
    }
    SpeleoDbError::Io(format!("could not open downloaded project: {error}"))
}

pub(super) fn sync_staged_file(path: &Path) -> Result<(), SpeleoDbError> {
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options
        .read(true)
        .write(true)
        .open(path)
        .and_then(|file| file.sync_all())
        .map_err(|e| SpeleoDbError::Io(e.to_string()))
}

pub(super) fn sync_cache_directory(dest: &Path) {
    #[cfg(unix)]
    {
        let parent = dest
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        if let Err(error) = std::fs::File::open(parent).and_then(|dir| dir.sync_all()) {
            tracing::warn!(%error, "could not synchronize the project directory");
        }
    }
    #[cfg(not(unix))]
    let _ = dest;
}

pub(super) fn stage_download(
    source: &Path,
    dest: &Path,
    undo: InheritedUndo,
    sync: fn(&Path) -> Result<(), SpeleoDbError>,
) -> Result<tempfile::TempPath, SpeleoDbError> {
    let parent = dest.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent).map_err(|e| SpeleoDbError::Io(e.to_string()))?;
    let mut staged = tempfile::Builder::new()
        .prefix(".speleodb-")
        .suffix(".tmp")
        .tempfile_in(parent)
        .map_err(|e| SpeleoDbError::Io(e.to_string()))?;
    std::fs::File::open(source)
        .and_then(|mut input| std::io::copy(&mut input, staged.as_file_mut()))
        .map_err(|e| SpeleoDbError::Io(e.to_string()))?;
    let staged = staged.into_temp_path();
    // Newer first: such a file may hold schema objects this build refuses, or be
    // no SQLite database at all, and the remedy the user needs is the update.
    Database::check_not_newer_at(&staged).map_err(|newer| {
        SpeleoDbError::NewerSchema(crate::persistence::NewerSchema {
            file: crate::persistence::display_file_name(dest),
            ..newer
        })
    })?;
    Database::check_schema_at(&staged).map_err(|e| {
        SpeleoDbError::Parse(format!("the downloaded project file was refused: {e:#}"))
    })?;
    if matches!(undo, InheritedUndo::Drop) {
        drop_inherited_undo(&staged)?;
    }
    sync(&staged)?;
    Ok(staged)
}

/// Re-read the destination under the project guard. A live or disconnected
/// session can still describe a clean file that has since been replaced.
pub(super) fn guard_disk_copy(
    project_id: &str,
    dest: &Path,
    mut live: Option<&mut Database>,
) -> Result<(), SpeleoDbError> {
    use super::speleodb_local_state::{read_cached_link, CachedLink};
    let io = |error: std::io::Error| SpeleoDbError::Io(error.to_string());
    if !dest.try_exists().map_err(io)? {
        return Ok(());
    }
    let refuse = |last_edit_at| SpeleoDbError::WouldDiscardLocalEdits {
        project_id: project_id.into(),
        local_path: dest.to_string_lossy().into_owned(),
        last_edit_at,
    };
    match live.as_deref_mut() {
        Some(db) if db.is_open_file(dest).map_err(io)? => {
            db.check_live_for_save().map_err(|error| {
                error
                    .downcast::<crate::persistence::NewerSchema>()
                    .map_or_else(|_| refuse(None), SpeleoDbError::NewerSchema)
            })?;
        }
        _ => Database::check_not_newer_at(dest).map_err(SpeleoDbError::NewerSchema)?,
    }
    match read_cached_link(live.as_deref(), dest) {
        CachedLink::Unreadable => return Err(refuse(None)),
        CachedLink::Linked(link) if link.has_unpushed_edits => {
            return Err(refuse(link.last_edit_at));
        }
        CachedLink::Linked(_) | CachedLink::NotManaged => {}
    }
    Ok(())
}

impl AppState {
    pub(super) fn reserve_download_generation(&self) -> u64 {
        let _project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.bump_speleodb_session();
        self.speleodb_session_generation()
    }

    /// Network and validation happen before this commit. A newer open or login
    /// invalidates the download; pending native readers exclude replacement too.
    pub(super) fn replace_cache_for_session(
        &self,
        source: &Path,
        dest: &Path,
        project_id: &str,
        policy: LocalEditsPolicy,
        undo: InheritedUndo,
        generation: u64,
    ) -> Result<HashMap<String, String>, SpeleoDbError> {
        if policy == LocalEditsPolicy::Protect {
            self.guard_local_edits(project_id, dest)?;
        }
        let staged = stage_download(source, dest, undo, sync_staged_file)?;
        #[cfg(test)]
        super::project_io::before_replace::run(dest);
        let _lock_ops = self.speleodb_lock_ops_guard();
        let mut project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let loading = self
            .active_loading
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.speleodb_session_generation() != generation || loading.is_some() {
            return Err(SpeleoDbError::SessionMoved);
        }
        let mut database = self
            .database
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let open_path = project.as_ref().and_then(|p| p.file_path.as_deref());
        // A hard link can name the live inode without sharing its canonical path.
        let live_inode = match database.as_ref().map(|db| db.is_open_file(dest)) {
            Some(Ok(same)) => same,
            Some(Err(e)) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err(SpeleoDbError::Io(e.to_string()))
            }
            _ => false,
        };
        let replaces_open =
            live_inode || open_path.is_some_and(|path| super::project_io::same_file(path, dest));
        let view = self.download_display_settings(database.as_ref(), dest, replaces_open);
        if policy == LocalEditsPolicy::Protect {
            guard_disk_copy(project_id, dest, database.as_mut())?;
        }
        // Windows needs the file handle closed before rename. Retain the in-memory
        // project and undo stack until rename succeeds, so failure needs no reload.
        if replaces_open {
            if policy == LocalEditsPolicy::Protect {
                let mut link = database
                    .as_ref()
                    .ok_or_else(|| SpeleoDbError::Io("open cache has no database".into()))?
                    .load_speleo_link()
                    .map_err(|e| SpeleoDbError::Io(e.to_string()))?;
                if let (Some(link), Some(at)) = (&mut link, self.disconnected_edit_at()) {
                    super::speleodb_session::apply_pending_edit(link, &at);
                }
                if link.as_ref().is_none_or(|link| link.has_unpushed_edits) {
                    return Err(SpeleoDbError::WouldDiscardLocalEdits {
                        project_id: project_id.into(),
                        local_path: dest.to_string_lossy().into_owned(),
                        last_edit_at: link.and_then(|link| link.last_edit_at),
                    });
                }
            }
            database.take();
        }
        drop(database);
        let reopen_original = || -> Result<(), SpeleoDbError> {
            if replaces_open {
                let original_database = Database::open_existing(open_path.unwrap_or(dest)).map_err(|e| SpeleoDbError::Io(format!("cache replacement failed and its original database could not be reopened: {e}")))?;
                *self
                    .database
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(original_database);
            }
            Ok(())
        };
        // No connection of ours is left on `dest` (closed above, or it was never
        // the open project), so whatever sidecar sits beside it is the outgoing
        // file's and must not be replayed into the incoming one.
        let sidecars = match SetAsideSidecars::take(dest) {
            Ok(sidecars) => sidecars,
            Err(error) => {
                reopen_original()?;
                return Err(error);
            }
        };
        if let Err(error) = std::fs::rename(&staged, dest) {
            sidecars.restore();
            reopen_original()?;
            return Err(SpeleoDbError::Io(error.to_string()));
        }
        sidecars.discard();
        if replaces_open {
            self.close_open_project_locked(&mut project);
        } else {
            // Installing a cache is itself a completed mutation, even from home.
            self.bump_speleodb_session();
        }
        sync_cache_directory(dest);
        Ok(view)
    }
}

#[cfg(test)]
#[expect(clippy::expect_used, reason = "synthetic cache durability tests")]
mod tests {
    use super::*;
    use crate::models::Project;

    #[cfg(unix)]
    #[test]
    fn download_stays_private_and_sync_refuses_symlinks() {
        use std::fs;
        use std::os::unix::fs::{symlink, PermissionsExt as _};
        let dir = tempfile::tempdir().expect("temp");
        let source = dir.path().join("source.stalx");
        let dest = dir.path().join("working.stalx");
        Database::open(&source).expect("database");
        fs::set_permissions(&source, fs::Permissions::from_mode(0o777)).expect("shared");
        let staged =
            stage_download(&source, &dest, InheritedUndo::Keep, sync_staged_file).expect("stage");
        assert_eq!(
            staged.metadata().expect("mode").permissions().mode() & 0o777,
            0o600
        );
        symlink(&staged, &dest).expect("alias");
        assert!(sync_staged_file(&dest).is_err());
    }

    #[test]
    fn failed_stage_sync_preserves_the_cache_and_cleans_the_stage() {
        let dir = tempfile::tempdir().expect("temp");
        let source = dir.path().join("source.stalx");
        let dest = dir.path().join("working.stalx");
        for path in [&source, &dest] {
            Database::open(path)
                .expect("database")
                .save_project(&Project::new("Synthetic".into(), None))
                .expect("project");
        }
        let before = std::fs::read(&dest).expect("old bytes");
        let result = stage_download(&source, &dest, InheritedUndo::Keep, |_| {
            Err(SpeleoDbError::Io("synthetic sync failure".into()))
        });
        assert!(result.is_err());
        assert_eq!(std::fs::read(&dest).expect("unchanged"), before);
        assert_eq!(std::fs::read_dir(dir.path()).expect("directory").count(), 2);
    }
}
