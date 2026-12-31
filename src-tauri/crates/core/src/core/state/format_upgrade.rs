//! Asking before an older-format project is upgraded
//! (docs/plans/2026-12-30_upgrade-gate.md).
//!
//! An open of a 0.6.0 (SQLite) file converts it in memory and commits a normal
//! session that is read-only for one reason more ([`AwaitingUpgrade`]): every
//! edit, undo and save is refused with `READ_ONLY_FILE`, as for a file a newer
//! build made, so nothing is written until the user accepts. Accepting
//! ([`AppState::accept_format_upgrade`]) keeps the original in the backups
//! folder at once and clears the reason; the first save then upgrades the
//! file as it always did, and finds the original already kept.

use serde::Serialize;
use ts_rs::TS;

use super::open_file::{guard_refusal, FileOrigin, FileState};
use super::AppState;
use crate::persistence::stalx_v2::{AwaitingUpgrade, Fingerprint, ReadOnly, WriteError};
use crate::speleodb::formats::{server_accepts, FORMAT_V2};

/// Coded-failure prefix of an [`AppState::accept_format_upgrade`] refusal.
pub const UPGRADE_REFUSED_CODE: &str = "UPGRADE_REFUSED";

/// What the upgrade prompt and banner need to know about an older-format
/// project waiting for its upgrade.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "../../bindings/")]
pub struct FormatUpgradeView {
    /// What the conversion could not explain, in words; the prompt then
    /// offers "Upgrade anyway" instead of "Upgrade".
    pub mismatch: Option<String>,
    /// Linked to SpeleoDB: it waits until the server accepts version 2.
    pub held_by_speleodb: bool,
    /// Whether [`AppState::accept_format_upgrade`] can upgrade it now: false
    /// only while SpeleoDB has not said it accepts version 2.
    pub can_upgrade: bool,
    /// The folder the original is kept in, for the prompt to name.
    pub backups_dir: Option<String>,
}

/// Why the open project is read-only: the reason in words, and, for an
/// older-format file, what its upgrade prompt shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "../../bindings/")]
pub struct ReadOnlyReasonView {
    pub text: String,
    pub awaiting_upgrade: Option<FormatUpgradeView>,
}

/// An accepted upgrade: where the original is kept, and whether the open
/// project now holds a conversion change no save has written. `kept_path` is
/// `None` only for an original whose unfinished changes cannot be folded in:
/// its save refuses to replace it, so there is nothing to keep, and Save As
/// still works.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "../../bindings/")]
pub struct AcceptedFormatUpgrade {
    pub kept_path: Option<String>,
    pub conversion_unsaved: bool,
}

/// The reason an open older-format file waits with: what the conversion did
/// not explain, and whether it is linked to SpeleoDB.
pub(super) fn awaiting_reason(file: &FileState) -> ReadOnly {
    ReadOnly::awaiting(AwaitingUpgrade {
        mismatch: file
            .conversion
            .as_ref()
            .and_then(super::conversion_notice::ConversionNotice::unexplained_summary),
        held_by_speleodb: file.extras.speleodb.is_some(),
    })
}

/// Give a freshly opened older-format file its awaiting reason. A newer
/// build's reason, never set on a migrated file, is left alone.
pub(super) fn hold_for_upgrade(file: &mut FileState) {
    if file.origin == FileOrigin::Legacy && file.extras.read_only.is_none() {
        file.extras.read_only = Some(awaiting_reason(file));
    }
}

/// The clause a refusal of an edit or a save opens with, true for why the
/// file is read-only.
pub(super) fn read_only_clause(file: &FileState) -> &'static str {
    if file.awaiting_upgrade().is_some() {
        "this project is in an older format and has not been upgraded yet"
    } else {
        "this project was made with a newer Stalagmight"
    }
}

/// Whether the last reply this session from the server `endpoint` names
/// listed version 2. No link, or no reply yet, is "not listed".
fn speleodb_accepts_v2(endpoint: Option<&str>) -> bool {
    endpoint.is_some_and(|endpoint| server_accepts(endpoint, FORMAT_V2))
}

fn refused(why: &str) -> String {
    format!("{UPGRADE_REFUSED_CODE}: {why}")
}

impl AppState {
    /// [`read_only_clause`] for the open file, or `None` when it allows edits.
    pub(super) fn read_only_clause_now(&self) -> Option<&'static str> {
        self.with_file(|file| {
            file.extras
                .read_only
                .is_some()
                .then(|| read_only_clause(file))
        })
    }

    /// What the upgrade prompt shows for the open project, or `None` when it
    /// is not an older-format file waiting for its upgrade.
    pub fn format_upgrade_status(&self) -> Option<FormatUpgradeView> {
        let (awaiting, endpoint) = self.with_file(|file| {
            (
                file.awaiting_upgrade().cloned(),
                file.extras.speleodb.as_ref().map(|l| l.endpoint.clone()),
            )
        });
        let awaiting = awaiting?;
        let can_upgrade = !awaiting.held_by_speleodb || speleodb_accepts_v2(endpoint.as_deref());
        Some(FormatUpgradeView {
            mismatch: awaiting.mismatch,
            held_by_speleodb: awaiting.held_by_speleodb,
            can_upgrade,
            backups_dir: super::project_io::upgrade_backup_dir()
                .map(|dir| dir.display().to_string()),
        })
    }

    /// [`Self::read_only_reason`] with the upgrade prompt's view.
    pub fn read_only_reason_view(&self) -> Option<ReadOnlyReasonView> {
        Some(ReadOnlyReasonView {
            text: self.read_only_reason()?,
            awaiting_upgrade: self.format_upgrade_status(),
        })
    }

    /// Accept the upgrade of the open older-format project: keep its original
    /// in the backups folder now, then make it editable. Returns where the
    /// original is kept. Refused, with nothing written, when the project is
    /// not waiting for an upgrade, when the conversion left a difference it
    /// cannot explain and `acknowledge_mismatch` is false, when it is linked
    /// to SpeleoDB and the server has not listed version 2, or when the file
    /// is no longer what the open read.
    pub fn accept_format_upgrade(
        &self,
        acknowledge_mismatch: bool,
    ) -> Result<AcceptedFormatUpgrade, String> {
        let guard = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(path) = guard.as_ref().and_then(|p| p.file_path.clone()) else {
            return Err(refused("no project file is open"));
        };
        let io_guard = self
            .file_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (awaiting, expected, endpoint) = self.with_file(|file| {
            (
                file.awaiting_upgrade().cloned(),
                file.fingerprint.clone(),
                file.extras.speleodb.as_ref().map(|l| l.endpoint.clone()),
            )
        });
        let Some(awaiting) = awaiting else {
            return Err(refused("the open project is not waiting for an upgrade"));
        };
        if awaiting.mismatch.is_some() && !acknowledge_mismatch {
            return Err(refused(
                "the conversion found differences it cannot explain; the upgrade needs \
                 Upgrade anyway",
            ));
        }
        if awaiting.held_by_speleodb && !speleodb_accepts_v2(endpoint.as_deref()) {
            return Err(refused(
                "the project is linked to SpeleoDB, which has not said it accepts the new \
                 format yet",
            ));
        }
        let Some(expected) = expected else {
            return Err(refused("the project file was never read"));
        };
        let changed = |found_len| {
            guard_refusal(&WriteError::ExternallyModified {
                path: path.clone(),
                found_len,
            })
        };
        let (main, found) = match Fingerprint::read(&path, expected.len) {
            Ok(read) => read,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(changed(None)),
            Err(_) => {
                return Err(changed(std::fs::metadata(&path).ok().map(|m| m.len())));
            }
        };
        if !found.same_content(&expected) {
            return Err(changed(Some(found.len)));
        }
        // The bytes the upgrading save keeps: with its unfinished changes
        // folded in, so that save finds this copy and keeps no second one.
        let whole = if super::legacy_upgrade::unfinished(&path).is_some() {
            match super::legacy_upgrade::settled_bytes(&main, &path) {
                Ok(whole) => Some(whole),
                Err(e) => {
                    tracing::warn!(
                        error = %e,
                        purpose = "never replace an original that cannot be made whole",
                        "The original's unfinished changes cannot be folded in; nothing is kept"
                    );
                    None
                }
            }
        } else {
            Some(main)
        };
        let kept = whole
            .map(|whole| super::legacy_upgrade::keep_original(&path, &whole))
            .transpose()
            .map_err(|e| format!("Can't keep the original before the upgrade: {e}"))?;
        let conversion_unsaved = self.with_file(|file| {
            file.extras.read_only = None;
            file.unsaved_conversion()
        });
        drop(io_guard);
        drop(guard);
        tracing::info!(
            backup = ?kept,
            purpose = "upgrade an older-format project only when the user says so",
            "The user accepted the upgrade; the original is kept"
        );
        Ok(AcceptedFormatUpgrade {
            kept_path: kept.map(|kept| kept.display().to_string()),
            conversion_unsaved,
        })
    }
}

#[cfg(test)]
impl AppState {
    /// What the user's Upgrade does, for a test that opens an older-format
    /// file to edit or save it: a SpeleoDB-linked one gets its server's
    /// acceptance first. Returns where the original is kept.
    #[expect(
        clippy::expect_used,
        reason = "test helper: a refused accept fails the test that needs it"
    )]
    pub(crate) fn accept_upgrade(&self) -> Option<std::path::PathBuf> {
        let endpoint =
            self.with_file(|file| file.extras.speleodb.as_ref().map(|l| l.endpoint.clone()));
        if let Some(endpoint) = endpoint {
            crate::speleodb::formats::note_formats(&endpoint, [1, FORMAT_V2].into());
        }
        let accepted = self
            .accept_format_upgrade(true)
            .expect("the upgrade is accepted");
        accepted.kept_path.map(std::path::PathBuf::from)
    }

    /// [`Self::accept_upgrade`] when the open project waits for one.
    pub(crate) fn upgrade_if_awaiting(&self) {
        if self.format_upgrade_status().is_some() {
            self.accept_upgrade();
        }
    }
}
