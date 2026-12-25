//! Consent for the verbs that throw un-uploaded work away, and the explicit
//! "Discard changes" (#303).
//!
//! A discard is agreed to on a screen and carried out later: a dialog is
//! answered, SpeleoDB is asked for its latest revision, that revision is
//! downloaded, and only then is the local copy replaced. Whatever changes in
//! between was never part of the answer (#840 S7). So the answer is bound to
//! what the user was looking at: the frontend reads a [`SpeleoReleaseContext`]
//! when it ASKS (account, project, session generation, edit version) and hands
//! it back with the answer, [`AppState::speleodb_bind_consent`] turns it into an
//! [`OpenProjectToken`], and the token is checked again under the `project`
//! guard at the commit that destroys the copy. Anything that moved refuses with
//! [`SpeleoDbError::SessionMoved`], with nothing replaced.
//!
//! Every verb that destroys the OPEN project's un-uploaded work goes through it:
//! Discard changes, Take the SpeleoDB version, Reload Project, a Restore that
//! replaces local work, and the exit / sign-out prompts' Discard. The refused
//! open's discard replaces a copy that need not be open, so it has no session to
//! bind to; its consent is the edit time the prompt showed (`ShownLocalEdits`).

use super::speleodb::{local_dto, validate_project_id};
use super::speleodb_cache::{LocalEditsPolicy, OpenProjectToken};
use super::speleodb_lock_release::{HolderCheckedRelease, LockReleaseParams};
use super::speleodb_pull::ReloadTransition;
use super::speleodb_push::head_with_empty_retry;
use super::AppState;
use crate::models::SpeleoLink;
use crate::speleodb::auth::normalize_endpoint;
use crate::speleodb::contract::{dto_for_error, Endpoint};
use crate::speleodb::models::RevisionCommit;
use crate::speleodb::{
    DiscardLock, DiscardResult, SpeleoDbError, SpeleoErrorDto, SpeleoReleaseContext,
};

/// Whether a history read names no single latest revision although there is one
/// to name: a fork (several heads), or an empty history for a copy that was
/// downloaded from a revision. A verb that destroys local work must not guess
/// which server version replaces it.
pub(super) fn no_unique_tip(
    base: Option<&str>,
    tip: Option<&str>,
    commits: &[RevisionCommit],
) -> bool {
    tip.is_none() && (!commits.is_empty() || base.is_some())
}

impl AppState {
    /// The signed-in account as a consent names it; both empty when signed out,
    /// which is an identity of its own (signing in or out changes it).
    fn speleodb_consent_account(&self) -> (String, String) {
        self.speleodb_active_account()
            .map(|(endpoint, _, email)| (normalize_endpoint(&endpoint), email))
            .unwrap_or_default()
    }

    /// What a discard of the open project's work is agreed to over, read when the
    /// question is put on screen. From memory alone: a copy whose file is damaged
    /// or gone, or a project open while signed out, can still be discarded. `None`
    /// when no linked project is open.
    pub fn speleodb_consent_context(&self) -> Option<SpeleoReleaseContext> {
        let (endpoint, user_email) = self.speleodb_consent_account();
        let project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let link = self.speleodb_open_link().ok()?;
        let token = self.open_project_token_locked();
        Some(SpeleoReleaseContext {
            project_modified_at: project.as_ref()?.modified_at.to_rfc3339(),
            project_edits: token.edits(),
            session_generation: token.generation.to_string(),
            project_id: link.project_id,
            endpoint,
            user_email,
        })
    }

    /// Turn the consent the user gave into the token its commit re-checks, or
    /// refuse with `SessionMoved` when the account, the project, the session or
    /// the project's edits are no longer what the user was asked about. No
    /// consent at all refuses the same way. The link is read under the same
    /// `project` guard, so token and link describe one world.
    ///
    /// For a discard that asks SpeleoDB nothing (closing the project); every other
    /// one goes through [`Self::speleodb_bind_online_consent`].
    pub(super) fn speleodb_bind_consent(
        &self,
        expected: Option<&SpeleoReleaseContext>,
    ) -> Result<(OpenProjectToken, SpeleoLink), SpeleoDbError> {
        let expected = expected.ok_or(SpeleoDbError::SessionMoved)?;
        let (endpoint, email) = self.speleodb_consent_account();
        let project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let link = self
            .speleodb_open_link()
            .map_err(|_| SpeleoDbError::SessionMoved)?;
        validate_project_id(&link.project_id)?;
        let token = self.open_project_token_locked();
        if project
            .as_ref()
            .is_none_or(|p| p.modified_at.to_rfc3339() != expected.project_modified_at)
            || token.edits() != expected.project_edits
            || token.generation.to_string() != expected.session_generation
            || link.project_id != expected.project_id
            || normalize_endpoint(&expected.endpoint) != normalize_endpoint(&endpoint)
            || !expected.user_email.eq_ignore_ascii_case(&email)
        {
            return Err(SpeleoDbError::SessionMoved);
        }
        Ok((token, link))
    }

    /// [`Self::speleodb_bind_consent`] for a verb that goes to SpeleoDB: signed
    /// in, on the deployment the project belongs to.
    pub(super) fn speleodb_bind_online_consent(
        &self,
        expected: Option<&SpeleoReleaseContext>,
    ) -> Result<(OpenProjectToken, SpeleoLink), SpeleoDbError> {
        let (endpoint, _, _) = self.speleodb_active_account()?;
        let (consent, link) = self.speleodb_bind_consent(expected)?;
        if normalize_endpoint(&link.endpoint) != normalize_endpoint(&endpoint) {
            return Err(SpeleoDbError::SessionMoved);
        }
        Ok((consent, link))
    }

    /// Refuse when `consent` no longer describes the open project. The commit
    /// asks again under its own guard; this saves a download nobody may install.
    pub(super) fn speleodb_consent_still_holds(
        &self,
        consent: OpenProjectToken,
    ) -> Result<(), SpeleoDbError> {
        let _project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.open_project_token_holds_locked(consent) {
            Ok(())
        } else {
            Err(SpeleoDbError::SessionMoved)
        }
    }

    /// [#303] Throw the local copy away and come back at the server tip.
    ///
    /// `acknowledged` is the caller reporting that it put the loss in front of the
    /// user; `expected` is what the user was looking at then. The discard is for
    /// exactly that: an edit, a project switch or an account change since (while
    /// the dialog was up, during the history read or during the download) refuses
    /// with nothing replaced, and the user is asked again (#840 S7). A history
    /// with no single latest revision refuses too (`DivergenceNeeded`), as Reload
    /// Project does.
    ///
    /// It does not check `unwound_not_edited`: it is offered over ordinary edits
    /// as well. Nor is it gated on the edit gate or a held lock: a 401 auto-drop
    /// (`speleodb_forget`) leaves the session read-only while the copy still holds
    /// un-uploaded work, and after signing in again this is the way out of it.
    ///
    /// Once the copy is replaced the call succeeds, whatever the lock then does:
    /// `DiscardResult::Discarded` carries that separately, so a failure to hand
    /// the lock back (or to take it) is never read as "nothing was discarded".
    ///
    /// - `keep_lock`: an edit session goes on over the reload while SpeleoDB still
    ///   records this account's lock, as in Reload Project. Without one it is
    ///   started through the ordinary verb.
    /// - Otherwise the project reopens read-only, so no edit can land on the fresh
    ///   copy, and the lock is handed back inside the same lock-operations span:
    ///   no other lock operation runs between the two.
    #[expect(
        clippy::result_large_err,
        reason = "preserve the shared structured IPC recovery payload"
    )]
    pub fn speleodb_discard_changes(
        &self,
        keep_lock: bool,
        acknowledged: bool,
        expected: Option<&SpeleoReleaseContext>,
    ) -> Result<DiscardResult, SpeleoErrorDto> {
        if !acknowledged {
            return Err(local_dto(SpeleoDbError::Io(
                "discarding the local copy destroys un-pushed work and must be confirmed"
                    .to_owned(),
            )));
        }
        let lock_ops = self.speleodb_lock_ops_guard();
        let (consent, link) = self
            .speleodb_bind_online_consent(expected)
            .map_err(local_dto)?;
        let (endpoint, token, email) = self.speleodb_active_account().map_err(local_dto)?;
        let insecure_http = self.speleodb_insecure_http();

        let (tip, commits) = head_with_empty_retry(link.base_commit_sha.as_deref(), || {
            self.speleodb_server_head(&endpoint, &token, insecure_http, &link.project_id)
        })
        .map_err(|e| dto_for_error(Endpoint::GetProject, &e))?;
        self.speleodb_consent_still_holds(consent)
            .map_err(local_dto)?;
        if no_unique_tip(link.base_commit_sha.as_deref(), tip.as_deref(), &commits) {
            tracing::warn!(
                project_id = %link.project_id,
                purpose = "never guess which server version replaces discarded work (#840 S7)",
                "speleodb: the history names no single latest revision; nothing was discarded"
            );
            return Ok(DiscardResult::DivergenceNeeded);
        }
        tracing::info!(
            project_id = %link.project_id,
            keep_lock,
            purpose = "discard the local copy (#303)",
            "discarding local changes and returning to the server tip"
        );
        if keep_lock {
            // Shuts the gate when SpeleoDB no longer records our lock, so the reload
            // below carries nothing and the lock is asked for again after it.
            let _ = self.speleodb_confirm_lock_for_reload(
                (&endpoint, &token, insecure_http),
                &link.project_id,
            );
        }
        let local_path = self
            .speleodb_fast_forward(
                &endpoint,
                &token,
                insecure_http,
                &link,
                tip.as_deref(),
                ReloadTransition {
                    policy: LocalEditsPolicy::Discard,
                    generation: consent.generation,
                    consent: Some(consent),
                    carry_editing: keep_lock,
                },
            )
            .map_err(local_dto)?;
        // The copy is gone and SpeleoDB's version is open. From here on nothing is
        // an `Err`: that would say the discard did not happen.
        let lock = if !keep_lock {
            self.speleodb_hand_back_after_discard(&LockReleaseParams {
                endpoint,
                token,
                email,
                insecure_http,
                // This explicit release holds lock_ops and checks the current claim below.
                claim: None,
                project_id: link.project_id,
            })
        } else if self.edit_enabled() {
            DiscardLock::Editing
        } else {
            // Start Editing takes the span itself (it is not reentrant), and only
            // for the copy this discard installed: one session boundary on.
            drop(lock_ops);
            match self.speleodb_start_editing_reloaded(consent.generation.wrapping_add(1)) {
                Ok(result) => DiscardLock::StartEditing { result },
                Err(error) => DiscardLock::StartEditingFailed {
                    error: Box::new(error),
                },
            }
        };
        Ok(DiscardResult::Discarded { local_path, lock })
    }

    /// Hand back the lock of the project whose copy was just discarded: the user
    /// asked for it by name, so a claim kept on purpose earlier goes too. The
    /// caller holds the lock-operations guard. Holder-checked like every release
    /// (lock#4); a claim whose release failed stays, unbound, as the pointer the
    /// next attempt needs.
    fn speleodb_hand_back_after_discard(&self, params: &LockReleaseParams) -> DiscardLock {
        let Some(mut claim) = self.speleodb_forget_claim_released_by(params) else {
            return DiscardLock::NotHeld;
        };
        match self.speleodb_release_unless_reclaimed_locked(params) {
            Ok(HolderCheckedRelease::Released) => DiscardLock::Released,
            Ok(HolderCheckedRelease::NotHeldByUs) => DiscardLock::NotHeld,
            Err(error) => {
                tracing::warn!(
                    %error,
                    project_id = %params.project_id,
                    purpose = "hand the lock back after a confirmed discard",
                    "speleodb: the changes were discarded, but the lock release failed; the claim is kept"
                );
                // Asked for by name, so the next close tries again too.
                claim.end_keep();
                self.speleodb_restore_lock_claim(Some(claim));
                DiscardLock::HandBackFailed {
                    error: Box::new(dto_for_error(Endpoint::Release, &error)),
                }
            }
        }
    }
}
