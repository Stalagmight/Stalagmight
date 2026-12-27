//! Fresh server ownership checks for remote writes. Local offline editing uses
//! the acquired session gate; uploads and metadata writes require connectivity.
use super::speleodb::local_dto;
use super::speleodb_lock_loss::holder_of;
use super::AppState;
use crate::models::SpeleoLink;
use crate::speleodb::contract::{dto_for_error, Endpoint};
use crate::speleodb::{client, Permission, SpeleoDbError, SpeleoErrorDto};

/// The refusal of a remote write whose lock, or write permission, is gone. Its
/// words are shown as they are: nothing went wrong on this computer, so not under
/// the "filesystem error" an `Io` error is introduced with.
pub(super) fn ownership_lost() -> SpeleoErrorDto {
    let message =
        "the editing lock or your write permission is gone. Resume editing, then try again.";
    let mut refusal = local_dto(SpeleoDbError::Io(message.to_owned()));
    message.clone_into(&mut refusal.message);
    refusal
}

impl AppState {
    #[cfg(test)]
    pub(super) fn speleodb_require_owned_lock(
        &self,
        link: &SpeleoLink,
    ) -> Result<(String, String), SpeleoErrorDto> {
        let _lock_ops = self.speleodb_lock_ops_guard();
        self.speleodb_require_owned_lock_locked(link)
    }

    /// The caller holds lock-ops through the mutation as well as this probe.
    pub(super) fn speleodb_require_owned_lock_locked(
        &self,
        link: &SpeleoLink,
    ) -> Result<(String, String), SpeleoErrorDto> {
        let (generation, open) = self.speleodb_session_snapshot()?;
        if open.project_id != link.project_id
            || crate::speleodb::auth::normalize_endpoint(&open.endpoint)
                != crate::speleodb::auth::normalize_endpoint(&link.endpoint)
        {
            return Err(local_dto(SpeleoDbError::SessionMoved));
        }
        if !self.edit_enabled() {
            return Err(local_dto(SpeleoDbError::Io(
                "acquire the editing lock before changing this project".to_owned(),
            )));
        }
        let (endpoint, token) = self.speleodb_active_token().map_err(local_dto)?;
        if crate::speleodb::auth::normalize_endpoint(&endpoint)
            != crate::speleodb::auth::normalize_endpoint(&link.endpoint)
        {
            return Err(local_dto(SpeleoDbError::SessionMoved));
        }
        let watch = self.speleodb_watch_lock(&endpoint, &token, &link.project_id);
        let project = self
            .speleodb_handle_auth(
                Endpoint::GetProject,
                (&endpoint, &token),
                client::get_project(
                    &endpoint,
                    &token,
                    self.speleodb_insecure_http(),
                    &link.project_id,
                ),
            )
            .map_err(|error| {
                if matches!(
                    &error,
                    SpeleoDbError::Status {
                        status: 401 | 403,
                        ..
                    }
                ) {
                    self.speleodb_disable_editing_if_current(generation);
                }
                dto_for_error(Endpoint::GetProject, &error)
            })?;
        // A lock SpeleoDB says is gone ends the claim it was held under, wherever the
        // session has moved since (`speleodb_lock_loss`).
        let lock_lost = self.speleodb_settle_lock_watch(&watch, holder_of(&project));
        // Session boundaries take this mutex. The final ownership check and a
        // possible gate close must be atomic against a replacement project.
        let _project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (now_endpoint, now_token) = self.speleodb_active_token().map_err(local_dto)?;
        if self.speleodb_session_generation() != generation
            || !crate::speleodb::auth::same_server(&now_endpoint, &endpoint)
            || now_token != token
            || (!lock_lost && !self.edit_enabled())
        {
            return Err(local_dto(SpeleoDbError::Io(
                "the project or account changed; retry in the current session".to_owned(),
            )));
        }
        if project
            .permission
            .is_none_or(|permission| permission < Permission::ReadAndWrite)
            || lock_lost
        {
            // The lock itself may still be ours when only the permission went: the
            // claim stays then, to hand it back.
            self.speleodb_shut_edit_gate();
            return Err(ownership_lost());
        }
        // Callers must use these verified credentials, rather than reading a
        // replacement account after this probe has completed.
        Ok((endpoint, token))
    }

    /// A stale status response must never close a successor session's gate.
    pub(super) fn speleodb_disable_editing_if_current(&self, generation: u64) {
        let _project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.speleodb_session_generation() == generation {
            self.speleodb_shut_edit_gate();
        }
    }
}
