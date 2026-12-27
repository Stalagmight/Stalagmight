//! The one way into an edit of the open project (#840 S9).
//!
//! Every action that changes survey content - a command, a recipe (split,
//! combine, delete-split, imports, settings, elevation, import tracking), undo
//! and redo, a rename, a warning ignore - is admitted here, by the same
//! sequence, in this order:
//!
//! 1. take `command_lock`, which the returned [`EditPermit`] holds until the edit
//!    is over;
//! 2. collect a finished background check of the SpeleoDB write lock (#202). One
//!    that found the lock gone shuts the edit gate and refuses this edit with
//!    `EDIT_REVERIFY_DIVERGED`, once: every later edit is a plain
//!    `EDIT_DISABLED`;
//! 3. the read-only edit gate ([`AppState::guard_mutation`]);
//! 4. start the next background check when the last one is over 20 minutes old.
//!
//! The sequence used to be written out at each entry point, and most of them had
//! only step 3: a user who worked with Undo, Split, Combine or imports never
//! started a check and never heard the result of one. Ignoring a warning ran it
//! without `command_lock`, so it and an edit could both start a check for the
//! same interval. Now [`AppState::run_recorded`] takes the permit, and only this
//! module can make one, so a recorded edit that skips the sequence does not
//! compile. The entries that record nothing (undo and redo, a rename, an ignore)
//! are held to it by `edit_admission_tests`.
//!
//! What an action refuses on top (a file made with a newer Stalagmight, a bad
//! argument) stays with the action. A preview is not an edit: it reads
//! [`AppState::guard_mutation`] alone, so it neither starts a check nor uses up
//! the one report of a lost lock.

use std::sync::MutexGuard;

use super::AppState;
use crate::core::CommandResult;

/// Proof that an edit passed the admission sequence (module docs). Holds
/// `command_lock`, so no other edit, undo or save runs until it is dropped.
#[must_use = "dropping the permit releases command_lock before the edit runs"]
#[derive(Debug)]
pub(crate) struct EditPermit<'a> {
    _command_lock: MutexGuard<'a, ()>,
}

impl AppState {
    /// Take `command_lock` and admit the edit called `what` in a refusal.
    pub(super) fn begin_edit(&self, what: &str) -> Result<EditPermit<'_>, CommandResult> {
        self.admit_edit(self.lock_commands()?, || what.to_string())
    }

    /// `command_lock`, or the failure every entry point answers when it is
    /// poisoned.
    pub(super) fn lock_commands(&self) -> Result<MutexGuard<'_, ()>, CommandResult> {
        self.command_lock
            .lock()
            .map_err(|_| CommandResult::failure("Failed to acquire command lock".to_string()))
    }

    /// Steps 2-4 of the sequence, for a caller that already holds
    /// `command_lock` (`execute`, which runs the lifecycle commands under it
    /// too). `what` is only worded for a refusal.
    pub(super) fn admit_edit<'a>(
        &self,
        command_lock: MutexGuard<'a, ()>,
        what: impl FnOnce() -> String,
    ) -> Result<EditPermit<'a>, CommandResult> {
        self.speleodb_collect_reverify()?;
        if !self.edit_enabled() {
            self.guard_mutation(&what())?;
        }
        // A file open read-only takes no edit, so there is no work to protect
        // and nothing to ask the server; the action words that refusal itself.
        if self.guard_file_writable().is_ok() {
            self.speleodb_verify_lock_if_expired();
        }
        Ok(EditPermit {
            _command_lock: command_lock,
        })
    }
}

#[cfg(test)]
impl AppState {
    /// [`Self::run_recorded`] as an entry point runs it: admitted first. For a
    /// test that records a model operation of its own.
    pub(crate) fn run_admitted<T>(
        &self,
        record: impl FnOnce(&crate::models::survey::Project) -> super::commands::Record,
        mutate: impl FnOnce(
            &mut crate::models::survey::Project,
            &mut super::commands::Record,
        ) -> Result<T, String>,
    ) -> Result<super::commands::Recorded<T>, CommandResult> {
        let permit = self.begin_edit("Test edit")?;
        self.run_recorded(&permit, record, mutate)
    }
}
