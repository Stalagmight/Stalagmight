//! Finishing "Save as an unmanaged file".
//!
//! The conversion writes the project to a file the user picks, drops the SpeleoDB
//! link of the managed cache copy (`speleodb_unlink`) and opens the new file. That
//! leaves an unlinked `.stalx` at the cache path, listed in recents like any local
//! project: a second copy of the user's work, in the one place the next open from
//! SpeleoDB writes to. [`AppState::speleodb_remove_detached_copy`] takes it away.
//!
//! It is only ever a tidy-up. The file goes when the project open now provably
//! holds the same survey, and anything short of that proof keeps it, where the
//! replace guard asks before a download may take its place
//! (`AppState::guard_replace`).

use std::path::{Path, PathBuf};

use super::dive_plan::copy_dive_plans;
use super::project_io::same_file;
use super::speleodb_cached::cached_copy_project_id;
use super::speleodb_local_state::{cache_root, read_cached_link, CachedLink};
use super::AppState;
use crate::persistence::stalx_v2::{
    read_v2_or_sniff, survey_digest, SniffedRead, MAX_V2_FILE_BYTES,
};

/// The digest of the survey in the version 2 file at `path`.
fn survey_at(path: &Path) -> Result<String, String> {
    match read_v2_or_sniff(path, MAX_V2_FILE_BYTES) {
        // No revision to bind to: both files compared are unlinked.
        Ok(SniffedRead::V2 { bytes, .. }) => {
            survey_digest(&bytes, "").map_err(|e| format!("{} has no digest: {e}", path.display()))
        }
        Ok(_) => Err(format!("{} is not a version 2 file", path.display())),
        Err(e) => Err(format!("cannot read {}: {e}", path.display())),
    }
}

impl AppState {
    /// Remove the managed cache copy at `path` that a conversion to an unmanaged
    /// file left behind: its `.stalx` goes to the trash (where the OS has one) and its
    /// recents row with it.
    /// The dive plans saved beside it are copied beside the open project first, and
    /// stay in the cache for the next open from SpeleoDB.
    ///
    /// `true` when it is gone. `false` when it was kept, which is no failure of the
    /// conversion: the log says why.
    pub fn speleodb_remove_detached_copy(&self, path: &Path) -> bool {
        let removed = cache_root()
            .ok_or_else(|| "no app cache directory available".to_owned())
            .and_then(|root| self.remove_detached_copy_in(&root, path));
        match removed {
            Ok(()) => {
                tracing::info!(
                    path = %path.display(),
                    purpose = "leave one copy of a project converted to an unmanaged file",
                    "speleodb: removed the cached copy the conversion left behind"
                );
                true
            }
            Err(reason) => {
                tracing::warn!(
                    path = %path.display(),
                    reason,
                    purpose = "leave one copy of a project converted to an unmanaged file",
                    "speleodb: kept the cached copy the conversion left behind"
                );
                false
            }
        }
    }

    fn remove_detached_copy_in(&self, root: &Path, path: &Path) -> Result<(), String> {
        let project_id = cached_copy_project_id(root, path)
            .ok_or_else(|| "it is not a copy in the SpeleoDB cache".to_owned())?;
        if !matches!(read_cached_link(path), CachedLink::Unlinked) {
            return Err("it is not an unlinked project".to_owned());
        }
        let kept = self
            .open_project_path()
            .filter(|kept| !same_file(kept, path))
            .ok_or_else(|| "the converted project is not open".to_owned())?;
        if survey_at(path)? != survey_at(&kept)? {
            return Err("it does not hold the converted project's survey".to_owned());
        }
        self.copy_plans_to_open_project(path, &kept)?;
        let result = self
            .trash_cached_copy(root, &project_id)
            .ok_or_else(|| "it is open".to_owned())?;
        if !result.success {
            return Err(result.error.unwrap_or_default());
        }
        super::speleodb_cached::forget_removed_copy(path);
        Ok(())
    }

    fn copy_plans_to_open_project(&self, from: &Path, kept: &PathBuf) -> Result<(), String> {
        let project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let open = project
            .as_ref()
            .filter(|open| open.file_path.as_ref() == Some(kept))
            .ok_or_else(|| "the converted project is not open any more".to_owned())?;
        copy_dive_plans(from, kept, open)
    }
}
