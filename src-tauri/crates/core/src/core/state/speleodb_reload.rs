//! Write a checked download into the cache slot, leaving the current copy in
//! place on any failure.
//!
//! The bytes are already a decoded, validated version 2 file
//! (`PreparedDownload`), so an install cannot produce a copy that fails to
//! open; what is left is the write itself. It goes through `write_atomic`
//! (temp beside the destination, data fsync, rename, directory fsync): the
//! cache holds either the old copy or the new one, never a mix, and a failure
//! leaves the old copy byte-identical.
//!
//! A legacy (SQLite) copy an older build left in the cache can have SQLite
//! sidecars beside it. They are moved out of SQLite's sight before the new file
//! takes the name and deleted once it has (`speleodb_sidecars`): a stale journal
//! beside a version 2 file is harmless to this build, but an older build that
//! opened the file would roll it into the JSON. Unlike every other write over
//! a legacy file (`legacy_upgrade`), this one keeps no backup of the 0.6.0
//! copy: what it held is on the server.
use std::collections::BTreeMap;
use std::path::Path;

use super::display_store::{DisplayKeys, DisplayWrite};
use super::speleodb_cache::{changed_copy, ReplaceGuard};
use super::speleodb_cache_install::PreparedDownload;
use super::speleodb_sidecars::SetAsideSidecars;
use super::AppState;
use crate::models::survey::Project;
use crate::models::SpeleoLink;
use crate::persistence::legacy_copy::SidecarSnapshot;
use crate::persistence::migrate::LegacyParity;
use crate::persistence::plnx::PlanUpgrade;
use crate::persistence::stalx_v2::{Fingerprint, Guard};
use crate::speleodb::SpeleoDbError;

pub(super) struct OutgoingCache<'a> {
    pub(super) project: &'a Project,
    pub(super) link: Option<SpeleoLink>,
    pub(super) parity: Option<LegacyParity>,
}

#[cfg(test)]
thread_local! {
    pub(super) static INSTALLED_CACHE: std::cell::Cell<Option<Fingerprint>> = const { std::cell::Cell::new(None) };
}

/// Normalize `..` segments in an existing non-canonical cache parent path
/// without crossing symlinks, missing directories, or climbing out of
/// `cache_root()`.
fn normalize_existing_parent_dir(parent: &Path) -> std::io::Result<std::path::PathBuf> {
    use std::path::Component;
    if !parent
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Ok(parent.to_path_buf());
    }
    let cache_root = super::speleodb_local_state::cache_root();
    let canon_cache_root = cache_root.as_deref().and_then(|r| r.canonicalize().ok());
    let mut cur = std::path::PathBuf::new();
    for component in parent.components() {
        match component {
            Component::Prefix(prefix) => cur.push(prefix.as_os_str()),
            Component::RootDir => cur.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::Normal(seg) => cur.push(seg),
            Component::ParentDir => {
                let meta = std::fs::symlink_metadata(&cur)?;
                if !meta.is_dir() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("{} is not a private directory", cur.display()),
                    ));
                }
                if cache_root.as_deref() == Some(cur.as_path())
                    || canon_cache_root.as_deref() == Some(cur.as_path())
                {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("{} escapes the cache root", parent.display()),
                    ));
                }
                if !cur.pop() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("{} contains a disallowed path segment", parent.display()),
                    ));
                }
            }
        }
    }
    Ok(cur)
}

/// Write `bytes` over the cache file at `dest` (creating its directory),
/// setting any SQLite sidecar of the outgoing copy aside first. Returns the
/// new file's fingerprint (the save guard of a project opened from it).
pub(super) fn install_cache_bytes(
    dest: &Path,
    bytes: &[u8],
    expected: ReplaceGuard,
    upgrade: impl FnOnce() -> Result<Option<PlanUpgrade>, String>,
) -> Result<Fingerprint, SpeleoDbError> {
    if let Some(parent) = dest.parent() {
        let dir = normalize_existing_parent_dir(parent)
            .map_err(|e| SpeleoDbError::Io(format!("could not create the cache directory: {e}")))?;
        super::project_io::create_private_dir(&dir)
            .map_err(|e| SpeleoDbError::Io(format!("could not create the cache directory: {e}")))?;
    }
    // No handle of ours is ever open on a cache file, so whatever sidecar sits
    // beside it is the outgoing legacy copy's, and must not outlive it.
    let sidecars = SetAsideSidecars::take(dest)?;
    let guard = match &expected {
        ReplaceGuard::Overwrite => Guard::Overwrite,
        ReplaceGuard::Protect {
            project_id,
            main,
            sidecars: inspected,
        } => {
            let len = main.as_ref().map_or(0, |fp| fp.len);
            let parked = SidecarSnapshot::read_at(len, |suffix| sidecars.parked(dest, suffix));
            if parked.as_ref().ok() != Some(inspected)
                || !crate::persistence::legacy_settle::sidecars_absent(dest)
            {
                sidecars.restore();
                return Err(changed_copy(project_id, dest));
            }
            main.as_ref().map_or(Guard::Absent, Guard::Settled)
        }
    };
    match super::legacy_upgrade::write_with_plans(dest, bytes, guard, true, upgrade) {
        Ok(fingerprint) => {
            #[cfg(test)]
            INSTALLED_CACHE.set(Some(fingerprint.clone()));
            sidecars.discard();
            Ok(fingerprint)
        }
        Err(error) => {
            sidecars.restore();
            Err(SpeleoDbError::Io(format!(
                "could not replace the project: {error}"
            )))
        }
    }
}

impl AppState {
    /// Install under the project and file I/O locks. A failed store write
    /// leaves the local view in the cache until a writable open can seed it.
    pub(super) fn install_prepared(
        &self,
        prepared: &mut PreparedDownload,
        dest: &Path,
        keys: &DisplayKeys,
        display: &BTreeMap<String, String>,
        written: &DisplayWrite,
        expected: ReplaceGuard,
        outgoing: Option<OutgoingCache<'_>>,
    ) -> Result<Fingerprint, SpeleoDbError> {
        if !written.persisted() {
            prepared.extras.local.display = super::display_settings::legacy_display(display);
            prepared.extras.local.keep_legacy_display = true;
        }
        let installed = prepared.cache_bytes().and_then(|bytes| {
            install_cache_bytes(dest, &bytes, expected, || {
                // Only transfer existing cache plans when replacing the same
                // managed SpeleoDB project lineage, never an unrelated or
                // unlinked file being discarded.
                if let Some(outgoing) = outgoing.filter(|o| {
                    o.link.as_ref().is_some_and(|link| {
                        link.project_id == prepared.link.project_id
                            && crate::speleodb::auth::same_server(
                                &link.endpoint,
                                &prepared.link.endpoint,
                            )
                    })
                }) {
                    match super::dive_plan::transfer_cache_plans_for_install(
                        dest,
                        outgoing.project,
                        outgoing.parity.as_ref(),
                        prepared.project.id.as_deref(),
                    ) {
                        Ok(Some(plans)) => return Ok(Some(plans)),
                        Ok(None) => {}
                        Err(super::dive_plan::CachePlanError::Unreadable(error)) => {
                            tracing::warn!(
                                %error,
                                path = ?dest,
                                "Could not read dive plans during cache install; proceeding"
                            );
                            return Ok(None);
                        }
                        Err(super::dive_plan::CachePlanError::UpgradeFailed(error)) => {
                            return Err(error);
                        }
                    }
                }
                match super::dive_plan::upgrade_cache_plans_for_install(
                    dest,
                    &prepared.project,
                    prepared.legacy_parity.as_ref(),
                ) {
                    Ok(plans) => Ok(plans),
                    Err(super::dive_plan::CachePlanError::Unreadable(error)) => {
                        tracing::warn!(
                            %error,
                            path = ?dest,
                            "Could not read dive plans during cache install; proceeding"
                        );
                        Ok(None)
                    }
                    Err(super::dive_plan::CachePlanError::UpgradeFailed(error)) => Err(error),
                }
            })
        });
        self.display_persist
            .finish_cache_display(keys, written, installed.is_ok());
        installed
    }
}
