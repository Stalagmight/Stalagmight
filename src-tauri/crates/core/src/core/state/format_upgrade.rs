//! Asking before an older-format project is upgraded
//! (docs/plans/2026-12-30_upgrade-gate.md).
//!
//! An open of a 0.6.0 (SQLite) file converts it in memory and commits a normal
//! session that is read-only for one reason more ([`AwaitingUpgrade`]): every
//! edit, undo and save is refused with `READ_ONLY_FILE`, as for a file a newer
//! build made, so nothing is written until the user accepts. Accepting
//! ([`AppState::accept_format_upgrade`]) keeps the original in the backups
//! folder, clears the reason and saves: that save upgrades the file as the
//! first save always did, and finds the original already kept. A project
//! linked to SpeleoDB waits until its server lists version 2, which
//! [`AppState::check_format_upgrade`] asks it.

use serde::Serialize;
use ts_rs::TS;

use super::open_file::{guard_refusal, FileOrigin, FileState, READ_ONLY_FILE_CODE};
use super::AppState;
use crate::core::CommandResult;
use crate::persistence::stalx_v2::{AwaitingUpgrade, Fingerprint, ReadOnly, WriteError};
use crate::speleodb::formats::{probe_due, server_accepts, FORMAT_V2};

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

/// An accepted upgrade: where the original is kept, and the save that wrote
/// the new format. A failed save leaves the project editable, its file still
/// the old one. `kept_path` is `None` only for an original whose unfinished
/// changes cannot be folded in: nothing is kept, and the save says why it
/// refuses to replace it. Exported only to `src/types/ipc/`, as the
/// `CommandResult` it holds is.
#[derive(Debug, Clone, Serialize, TS)]
pub struct AcceptedFormatUpgrade {
    pub kept_path: Option<String>,
    pub saved: CommandResult,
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

    /// [`Self::read_only_reason_view`], after asking the linked SpeleoDB
    /// server whether it accepts version 2 when the open project waits for
    /// that: signed in to that server only, and at most once per server per
    /// `PROBE_INTERVAL`. A probe that fails changes nothing.
    pub fn check_format_upgrade(&self) -> Option<ReadOnlyReasonView> {
        if let Some(view) = self.format_upgrade_status() {
            if view.held_by_speleodb && !view.can_upgrade {
                self.probe_linked_server();
            }
        }
        self.read_only_reason_view()
    }

    fn probe_linked_server(&self) {
        let Some(endpoint) = self.speleo_link().map(|link| link.endpoint) else {
            return;
        };
        let Ok((signed_in, token, _)) = self.speleodb_active_account() else {
            return;
        };
        let same = |a: &str| crate::speleodb::auth::normalize_endpoint(a);
        if same(&signed_in) != same(&endpoint) || !probe_due(&endpoint, std::time::Instant::now()) {
            return;
        }
        let insecure = self.speleodb_insecure_http();
        if let Err(e) = crate::speleodb::client::probe_accepted_formats(&endpoint, &token, insecure)
        {
            tracing::info!(
                error = %e,
                purpose = "learn whether SpeleoDB accepts the new format",
                "speleodb: the formats probe failed; the project keeps waiting"
            );
        }
    }

    /// Refuse a write that would upgrade an older-format file the user has
    /// not accepted the upgrade of (a SpeleoDB unlink writes at once).
    pub(super) fn refuse_while_awaiting_upgrade(&self) -> Result<(), String> {
        if self.with_file(|file| file.awaiting_upgrade().is_none()) {
            return Ok(());
        }
        let clause = self.read_only_clause_now().unwrap_or_default();
        Err(format!(
            "{READ_ONLY_FILE_CODE}: {clause}; it is open read-only and cannot be changed"
        ))
    }

    /// Accept the upgrade of the open older-format project: keep its original
    /// in the backups folder, make it editable, and save it in the new format
    /// through the normal save. Refused, with nothing written, as
    /// [`Self::keep_for_upgrade`] refuses; a save that fails afterwards leaves
    /// the project editable and says why in `saved`.
    pub fn accept_format_upgrade(
        &self,
        acknowledge_mismatch: bool,
    ) -> Result<AcceptedFormatUpgrade, String> {
        let kept = self.keep_for_upgrade(acknowledge_mismatch)?;
        let saved = self.save_project(None);
        Ok(AcceptedFormatUpgrade {
            kept_path: kept.map(|kept| kept.display().to_string()),
            saved,
        })
    }

    /// The first half of [`Self::accept_format_upgrade`]: keep the original
    /// and make the project editable, writing nothing over it. Refused when
    /// the project is not waiting for an upgrade, when the conversion left a
    /// difference it cannot explain and `acknowledge_mismatch` is false, when
    /// it is linked to SpeleoDB and the server has not listed version 2, or
    /// when the file is no longer what the open read.
    pub(super) fn keep_for_upgrade(
        &self,
        acknowledge_mismatch: bool,
    ) -> Result<Option<std::path::PathBuf>, String> {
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
        self.with_file(|file| file.extras.read_only = None);
        drop(io_guard);
        drop(guard);
        tracing::info!(
            backup = ?kept,
            purpose = "upgrade an older-format project only when the user says so",
            "The user accepted the upgrade; the original is kept"
        );
        Ok(kept)
    }
}

#[cfg(test)]
impl AppState {
    /// The user's Upgrade up to its save, for a test that opens an
    /// older-format file to edit or save it itself (the state a failed save
    /// of the accept leaves): a SpeleoDB-linked one gets its server's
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
        self.keep_for_upgrade(true)
            .expect("the upgrade is accepted")
    }

    /// [`Self::accept_upgrade`] when the open project waits for one.
    pub(crate) fn upgrade_if_awaiting(&self) {
        if self.format_upgrade_status().is_some() {
            self.accept_upgrade();
        }
    }
}
