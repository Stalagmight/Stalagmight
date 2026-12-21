//! Undo, redo and the history jumps on the changeset engine (plan 8,
//! `docs/undo-redo.md`).
//!
//! A step applies the entry's changeset either way with its preconditions
//! (`changeset::step`): a refusal changes nothing and keeps the entry where
//! it was. An entry decoded from a file (`UndoEntry::is_decoded`) is also
//! validated after its step and, on a violation, the project is put back as
//! it was before the step (U10: only a crafted file can get there). The
//! rollback is the copy kept aside, not the inverse step: a step checks only
//! the side it reads, so a crafted entry's other side can be refused. An
//! entry captured in this session was already validated when recorded, so it
//! skips the backup clone and full validation even when it touches no line's
//! shot list. Nothing derived is stored, so nothing is re-measured or healed
//! after a step: `undo_to` / `redo_to` apply N steps and bump the revision
//! once.

use crate::core::{CommandResult, ReversedLine, UndoHistoryItem};
use crate::models::survey::changeset::{step, DerivedImpact, Direction};

use super::AppState;

impl AppState {
    /// Undo the most recent step.
    pub fn undo(&self) -> CommandResult {
        self.step_history(Direction::Undo, None)
    }

    /// Redo the most recently undone step.
    pub fn redo(&self) -> CommandResult {
        self.step_history(Direction::Redo, None)
    }

    /// Undo through history item `index` (0 = most recent): `index + 1`
    /// steps. A refusal mid-jump reports how far it got, and the reversed
    /// lines of the steps already applied.
    pub fn undo_to(&self, index: usize) -> CommandResult {
        self.step_history(Direction::Undo, Some(index))
    }

    /// Redo through redo item `index` (0 = next redo).
    pub fn redo_to(&self, index: usize) -> CommandResult {
        self.step_history(Direction::Redo, Some(index))
    }

    fn step_history(&self, direction: Direction, to: Option<usize>) -> CommandResult {
        let Ok(_cmd_guard) = self.command_lock.lock() else {
            return CommandResult::failure("Failed to acquire command lock".to_string());
        };
        let verb = match direction {
            Direction::Undo => "Undo",
            Direction::Redo => "Redo",
        };
        // Read-only edit gate (#191, D-B6): a read-only remote project cannot
        // be changed even to revert.
        if let Err(f) = self.guard_mutation(verb) {
            return f;
        }
        let read_only = self.with_file(|file| file.extras.read_only.is_some());
        if read_only {
            return CommandResult::failure(format!(
                "{}: {verb} is disabled: this project was made with a newer Stalagmight",
                super::open_file::READ_ONLY_FILE_CODE
            ));
        }
        let mut guard = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(project) = guard.as_mut() else {
            return CommandResult::failure("No project open".to_string());
        };
        let available = {
            let stack = self
                .undo_stack
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match direction {
                Direction::Undo => stack.len(),
                Direction::Redo => stack.redo_len(),
            }
        };
        let count = match to {
            None if available == 0 => {
                return CommandResult::failure(format!("Nothing to {}", verb.to_lowercase()));
            }
            None => 1,
            Some(index) if index >= available => {
                return CommandResult::failure(format!(
                    "Invalid {} index: {index} (stack has {available} entries)",
                    verb.to_lowercase()
                ));
            }
            Some(index) => index + 1,
        };
        let mut reversed: Vec<ReversedLine> = Vec::new();
        let mut failure = None;
        let mut applied = 0usize;
        let mut impact = DerivedImpact::NONE;
        for i in 0..count {
            let entry = {
                let mut stack = self
                    .undo_stack
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                match direction {
                    Direction::Undo => stack.pop_undo(),
                    Direction::Redo => stack.pop_redo(),
                }
            };
            let Some(entry) = entry else {
                break;
            };
            // A file-decoded entry is untrusted input and is stepped with the
            // project as it was kept aside: a step checks only the side it
            // reads, so the inverse of a crafted entry can be refused, and the
            // rollback must not depend on it. An in-session entry was already
            // validated when recorded, so it skips the backup clone and full
            // validation.
            let decoded = entry.is_decoded();
            let before = decoded.then(|| {
                note_decoded_step_safeguard();
                project.clone()
            });
            let refused = match step(project, &entry.entry().changes, direction) {
                Err(refusal) => Some(refusal.to_string()),
                Ok(()) => before.and_then(|before| {
                    let violations = project.validate();
                    let first = violations.first()?.to_string();
                    *project = before;
                    Some(format!("the step would leave the survey invalid: {first}"))
                }),
            };
            let mut stack = self
                .undo_stack
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(reason) = refused {
                tracing::warn!(step = i + 1, of = count, reason = %reason, "history step refused");
                match direction {
                    Direction::Undo => stack.push_undo(entry),
                    Direction::Redo => stack.push_redo(entry),
                }
                failure = Some(if count == 1 {
                    format!("{verb} failed: {reason}")
                } else {
                    format!("{verb} failed at step {} of {count}: {reason}", i + 1)
                });
                break;
            }
            impact.merge(entry.entry().changes.derived_impact());
            reversed.extend(
                entry
                    .entry()
                    .changes
                    .reversed_lines()
                    .map(|(line_id, shot_count)| ReversedLine {
                        line_id,
                        shot_count,
                    }),
            );
            match direction {
                Direction::Undo => stack.push_redo(entry),
                Direction::Redo => stack.push_undo(entry),
            }
            applied += 1;
        }
        if applied > 0 {
            project.touch();
            self.bump_revision_for(impact);
            self.with_file(super::open_file::FileState::mark_dirty);
        }
        drop(guard);
        if applied > 0 {
            // A step is an edit of a linked project (set-only dirty bit).
            self.mark_remote_dirty();
        }
        let result = match failure {
            Some(message) => CommandResult::failure(message),
            None => CommandResult::success().with_changed(applied > 0),
        };
        if reversed.is_empty() {
            result
        } else {
            result.with_reversed_lines(reversed)
        }
    }

    // The reads take the stack poison-tolerantly, as the steps do: a stack
    // a panic poisoned still steps, so it must still say what it holds.
    pub fn can_undo(&self) -> bool {
        self.undo_stack
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .can_undo()
    }

    pub fn can_redo(&self) -> bool {
        self.undo_stack
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .can_redo()
    }

    /// The undo history, most recent first: the record-time labels and the
    /// previews of each entry.
    pub fn get_undo_stack(&self) -> Vec<UndoHistoryItem> {
        self.undo_stack
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .undo_entries()
            .enumerate()
            .map(|(i, e)| e.history_item(i))
            .collect()
    }

    /// The redo history, next redo first.
    pub fn get_redo_stack(&self) -> Vec<UndoHistoryItem> {
        self.undo_stack
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .redo_entries()
            .enumerate()
            .map(|(i, e)| e.history_item(i))
            .collect()
    }
}

#[cfg(not(test))]
fn note_decoded_step_safeguard() {}

#[cfg(test)]
thread_local! {
    static DECODED_STEP_SAFEGUARDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn note_decoded_step_safeguard() {
    DECODED_STEP_SAFEGUARDS.with(|n| n.set(n.get() + 1));
}

#[cfg(test)]
impl AppState {
    /// Number of decoded-entry safeguard passes (backup clone + post-step
    /// `Project::validate()`) executed on the current thread so far.
    pub(super) fn decoded_step_safeguard_count(&self) -> usize {
        DECODED_STEP_SAFEGUARDS.with(std::cell::Cell::get)
    }

    /// Reset the current thread's decoded-entry safeguard counter.
    pub(super) fn reset_decoded_step_safeguard_count(&self) {
        DECODED_STEP_SAFEGUARDS.with(|n| n.set(0));
    }
}
