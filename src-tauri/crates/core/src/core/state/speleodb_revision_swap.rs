//! Installing a downloaded revision as the open project (View, Restore, Unwind),
//! bound to the project it was started from.
//!
//! A revision swap downloads first and commits last, and nothing bounds the
//! download: View sits in the persistent workspace with no blocking overlay, so
//! the user may open, and edit, a different project while it runs - that is the
//! point of not blocking. The swap used to check the open project only on entry
//! and then close whatever was open when its reply landed, unsaved edits and
//! all, and reload its own copy in place.
//!
//! So the swap binds itself to the world it started in ([`SwapBinding`]) and
//! installs through the prepared reload the fast-forward uses
//! (`open_project_download`): the file replacement and the project commit are
//! ONE acquisition of the `project` guard, and the session generation, the open
//! link's identity and the exact in-memory project are re-checked inside it. If
//! any moved, the swap is refused with [`SpeleoDbError::SessionMoved`] before a
//! byte is replaced, and the project open at that moment is left exactly as it
//! is. There is no window in which the old project is closed and the new one not
//! yet loaded, so there is nothing for a second open to slip into either.

use std::path::Path;

use super::speleodb::local_dto;
use super::speleodb_cache::{InheritedUndo, LocalEditsPolicy, OpenProjectToken};
use super::AppState;
use crate::models::SpeleoLink;
use crate::speleodb::{SpeleoDbError, SpeleoErrorDto};

/// The open project a revision swap was asked for, captured under ONE `project`
/// acquisition so the three facts describe one world.
///
/// Deliberately a snapshot, not a download reservation: reserving bumps the
/// session generation, which would abort a Start Editing or an upload already in
/// flight on this very project merely because View was clicked - even when the
/// un-pushed-edits guard is about to refuse that View. Any boundary that does
/// matter (a close, an open, a logout, another install) bumps the generation on
/// its own, and the swap's commit consumes the generation it was bound to.
pub(super) struct SwapBinding {
    /// The open project exactly as it was (session generation and project
    /// revision), so an edit made while the download ran refuses the swap
    /// instead of being discarded by it.
    token: OpenProjectToken,
    /// The open project's persisted link when the swap started.
    pub(super) link: SpeleoLink,
}

impl SwapBinding {
    /// Whether the swap is bound to the very project state `consent` names.
    pub(super) fn is_for(&self, consent: OpenProjectToken) -> bool {
        self.token == consent
    }
}

impl AppState {
    /// Bind a revision swap to the project open now (see [`SwapBinding`]).
    /// `NoRemoteProject` when that is not a linked project.
    pub(super) fn speleodb_swap_binding(&self) -> Result<SwapBinding, SpeleoDbError> {
        let _project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let link = self.speleodb_open_link()?;
        Ok(SwapBinding {
            token: self.open_project_token_locked(),
            link,
        })
    }

    /// Install the revision, its edit gate and any Unwind provenance under
    /// the binding taken when the swap began. A moved session refuses the swap.
    #[expect(
        clippy::result_large_err,
        reason = "preserve the shared structured IPC recovery payload"
    )]
    pub(super) fn speleodb_swap_in_revision(
        &self,
        (native, revision): (&Path, &str),
        dest: &Path,
        link: SpeleoLink,
        (policy, undo): (LocalEditsPolicy, InheritedUndo),
        binding: SwapBinding,
        editing: bool,
        unwound_to: Option<&str>,
    ) -> Result<(), SpeleoErrorDto> {
        let expected = self
            .guard_replace(&link.project_id, dest, policy)
            .map_err(local_dto)?;
        // The download is read and checked in memory (a legacy SQLite revision
        // migrated), then installed and opened in one commit, which also carries
        // the outgoing copy's view toggles across (`outgoing_display`).
        // The bytes are `revision`'s: a View's BASE, so its digest is recorded; a
        // Restore of anything but the tip sits on the tip, so none is (F2-digest-1).
        let mut prepared = self
            .prepare_download(
                native,
                link,
                undo,
                &super::speleodb_pull::download_decode_options(),
            )
            .map_err(local_dto)?
            .holding_revision(Some(revision));
        if !editing {
            prepared = prepared.view_only();
        }
        // Review G-speleodb-8: a Restore stamps the copy un-pushed on top of the tip,
        // but a revision a newer Stalagmight saved opens read-only here, so its save,
        // and with it every push, is refused: a dirty copy holding the lock that only
        // Discard gets out of. Refused before anything is replaced; a View (clean)
        // still shows it, and restoring the tip itself stamps nothing.
        if editing && prepared.link.has_unpushed_edits && prepared.extras.read_only.is_some() {
            return Err(local_dto(SpeleoDbError::Io(
                "this revision was saved by a newer version of Stalagmight, so this version \
                 can view it but not restore it; update Stalagmight to restore it"
                    .to_owned(),
            )));
        }
        let is_read_only = prepared.extras.read_only.is_some();
        if let Some(revision) = unwound_to {
            let sync = &mut prepared.extras.local.speleodb;
            sync.unwound_from = Some(revision.to_owned());
            let now = chrono::Utc::now();
            sync.inherited_through = Some(
                prepared
                    .extras
                    .history
                    .newest_undo_time()
                    .map_or(now, |at| at.max(now)),
            );
        }
        self.open_project_download(
            prepared,
            dest.to_path_buf(),
            binding.token,
            editing,
            expected,
        )
        .map_err(local_dto)?;
        if editing && is_read_only {
            self.speleodb_release_held_lock_best_effort();
        }
        Ok(())
    }
}
