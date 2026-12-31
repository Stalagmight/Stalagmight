//! The execute pipeline of the station-graph model (plan 9.1; C0).
//!
//! One pipeline runs every recorded edit: [`AppState::execute`] for a
//! command or a batch, and every bypass recipe (split, combine, delete-split,
//! imports, repair, settings, elevation) through [`AppState::run_recorded`]
//! with its own record:
//!
//! 1. the admission every edit shares (`edit_admission`: `command_lock`, the
//!    SpeleoDB lock check and edit session), whose permit the pipeline takes,
//!    then the refusal of a file made with a newer Stalagmight;
//! 2. the record (kind, label worded with the names in force now, stable
//!    refs, recorded preview rows);
//! 3. `before = project.clone()`;
//! 4. the mutation through the survey operations, which resolve positional
//!    slots to `StationId`s (`resolve_slot`, refusing an out-of-range slot),
//!    settle anchors and run the orphan-closure sweep themselves for the
//!    topology edits; a refusal restores `before`;
//! 5. `validate()`: a violation restores `before` and refuses;
//! 6. `capture(&before, &project)`: an empty changeset is a provable no-op
//!    (no entry, the redo branch kept, nothing dirtied);
//! 7. `modified_at` stamped (the model never does), the revision bumped,
//!    the entry pushed (redo cleared), the file marked dirty, the SpeleoDB
//!    dirty bit and Unwind position updated.

use super::edit_admission::EditPermit;
use super::AppState;
use crate::core::{Command, CommandResult, ReversedLine, ValidationWarning};
use crate::models::survey::changeset::{capture, HistoryRefs, RecordedPreview};
use crate::models::survey::{HistoryEntry, Project};

/// Outcome of [`AppState::run_recorded`] / [`AppState::run_recorded_from`]:
/// the mutation's return value paired with whether the captured changeset was
/// non-empty. Callers convert it via [`Self::into_result`] so every empty-diff
/// no-op propagates `no_change: Some(true)` onto the wire `CommandResult`.
#[derive(Debug)]
pub(crate) struct Recorded<T> {
    pub(crate) value: T,
    pub(crate) changed: bool,
}

impl<T> Recorded<T> {
    pub(crate) fn into_result(self, build: impl FnOnce(T) -> CommandResult) -> CommandResult {
        build(self.value).with_changed(self.changed)
    }
}

/// What a recorded edit says about itself (plan 8.3's entry minus the time
/// and the changeset).
#[derive(Debug, Clone, Default)]
pub(crate) struct Record {
    pub(crate) kind: String,
    pub(crate) label: String,
    /// `label` as prose parts (RS-PROSE, `HistoryEntry::label_parts`): set
    /// with the label by [`Self::set_label`]; empty for a plain label.
    pub(crate) label_parts: Vec<crate::models::ProsePart>,
    pub(crate) refs: HistoryRefs,
    pub(crate) preview: RecordedPreview,
    /// Optional custom error message if post-mutation [`Project::validate`]
    /// fails (used by imports so they do not run a redundant second validation
    /// just to supply 0.6.0's refusal text).
    pub(crate) invalid_message: Option<String>,
    /// An Add needs the encoded undo step to check the next save before commit.
    pub(super) pending_add: Option<super::project_add::PendingAdd>,
}

impl Record {
    /// The record of `cmd` on `project` before it runs.
    pub(crate) fn of(project: &Project, cmd: &Command) -> Self {
        let label = super::labels::entry_label(project, cmd);
        Self {
            kind: crate::core::command_kind(cmd).to_string(),
            label: label.text,
            label_parts: label.parts,
            refs: super::labels::command_refs(project, cmd),
            preview: super::labels::command_preview(project, cmd),
            invalid_message: None,
            pending_add: None,
        }
    }

    /// Word the record with `label` and its parts (a recipe's label).
    pub(crate) fn set_label(&mut self, label: super::labels::Label) {
        self.label = label.text;
        self.label_parts = label.parts;
    }
}

/// What a command's mutation reports besides the new state.
#[derive(Debug, Default)]
pub(crate) struct Applied {
    pub(crate) warnings: Vec<ValidationWarning>,
    pub(crate) line_id: Option<u32>,
    pub(crate) line_ids: Vec<u32>,
    pub(crate) shot_id: Option<u32>,
    pub(crate) reversed: Vec<ReversedLine>,
    /// The Section a `CreateCaveSection` created (#327).
    pub(crate) cave_section_id: Option<u32>,
    /// What the command did to identities on its own (RS 7 "Notices"):
    /// rule-L letters, restored archived identities, dropped closure
    /// archives.
    pub(crate) identities: crate::models::IdentityNotice,
}

impl Applied {
    /// A batch sub-command's report folded into the batch's, as 0.6.0's
    /// `execute_batch` folded it: every sub-command's `line_id` and
    /// `line_ids` go to `line_ids` (the batch itself names no `line_id`),
    /// the warnings in order; the reverses are parity-reduced at the end
    /// ([`Self::into_result`]).
    fn merge(&mut self, other: Applied) {
        self.warnings.extend(other.warnings);
        self.line_ids.extend(other.line_id);
        self.line_ids.extend(other.line_ids);
        if other.shot_id.is_some() {
            self.shot_id = other.shot_id;
        }
        self.reversed.extend(other.reversed);
        self.identities.extend(other.identities);
    }

    fn into_result(self) -> CommandResult {
        let mut result = CommandResult::success().with_warnings(self.warnings);
        result.line_id = self.line_id;
        result.line_ids = self.line_ids;
        result.shot_id = self.shot_id;
        result.cave_section_id = self.cave_section_id;
        if !self.identities.is_empty() {
            result.identities = Some(self.identities);
        }
        let reversed = net_reversed(self.reversed);
        if !reversed.is_empty() {
            result = result.with_reversed_lines(reversed);
        }
        result
    }
}

/// The lines reversed an ODD number of times, in first-occurrence order
/// (0.6.0's `Command::net_reversed`): a line a batch reverses twice is not
/// renumbered at all, so it is not reported.
fn net_reversed(reversed: Vec<ReversedLine>) -> Vec<ReversedLine> {
    let mut counts: std::collections::HashMap<u32, usize> = std::collections::HashMap::new();
    for r in &reversed {
        *counts.entry(r.line_id).or_insert(0) += 1;
    }
    let mut seen = std::collections::HashSet::new();
    reversed
        .into_iter()
        .filter(|r| counts.get(&r.line_id).is_some_and(|n| n % 2 == 1) && seen.insert(r.line_id))
        .collect()
}

/// Whether `commands` both reverse a line and create shots on it. A batch
/// reports a line it reversed with ONE shot count ([`net_reversed`]), which
/// the frontend mirrors station references by, so that count must hold for
/// the whole batch.
fn reverses_a_line_it_grows(commands: &[Command]) -> bool {
    let grown: std::collections::HashSet<crate::models::LineId> = commands
        .iter()
        .filter_map(|c| match c {
            Command::CreateShot { line_id, .. } => Some(*line_id),
            _ => None,
        })
        .collect();
    commands
        .iter()
        .any(|c| matches!(c, Command::ReverseLine { line_id, .. } if grown.contains(line_id)))
}

/// The message a frozen shot's geometry edit is refused with (S12: the
/// model's operations do not check it; the command layer does).
pub(crate) const FROZEN_GEOMETRY: &str =
    "Cannot edit geometry of a frozen shot. This shot is part of an adjusted survey network.";

/// Apply one command's mutation to `project` (no snapshot, no validation:
/// the pipeline does both). Each family's `apply` lives in its own file.
/// `record` is the entry being recorded, for the preview rows or label
/// refinements only the result can say.
pub(crate) fn apply_command(
    project: &mut Project,
    record: &mut Record,
    cmd: &Command,
) -> Result<Applied, String> {
    use super::{
        command_cave_section, command_comment, command_credit, command_line, command_move,
        command_shot, command_station, command_station_name, import_tracking,
    };
    match cmd {
        Command::CreateLine { .. }
        | Command::DeleteLine { .. }
        | Command::UpdateLineMetadata { .. }
        | Command::ReverseLine { .. } => command_line::apply(project, record, cmd),
        Command::CreateShot { .. }
        | Command::UpdateShot { .. }
        | Command::DeleteShot { .. }
        | Command::SetShotKind { .. } => command_shot::apply(project, record, cmd),
        Command::EditShotCredit { .. } => command_credit::apply(project, record, cmd),
        Command::MergeStations { .. }
        | Command::UnmergeStations { .. }
        | Command::UnmergeStationPair { .. }
        | Command::CreateLoopClosure { .. }
        | Command::RemoveLoopClosure { .. }
        | Command::SetZeroDatum { .. }
        | Command::RemoveZeroDatum { .. } => command_station::apply(project, record, cmd),
        Command::SetStationName { .. } => command_station_name::apply(project, record, cmd),
        Command::SetStationComment { .. } | Command::MoveComment { .. } => {
            command_comment::apply(project, record, cmd)
        }
        Command::MoveLine { .. } | Command::MoveSegment { .. } | Command::MoveStation { .. } => {
            command_move::apply(project, record, cmd)
        }
        Command::CreateCaveSection { .. }
        | Command::UpdateCaveSection { .. }
        | Command::DeleteCaveSection { .. }
        | Command::MoveLinesToCaveSection { .. }
        | Command::ApplyCaveSectionColor { .. } => {
            command_cave_section::apply(project, record, cmd)
        }
        Command::UntrackImport { .. } => import_tracking::apply(project, record, cmd),
        Command::Batch { commands, .. } => {
            if reverses_a_line_it_grows(commands) {
                return Err(
                    "A batch cannot reverse a line and add shots to the same line".to_string(),
                );
            }
            let mut applied = Applied::default();
            // Several slots of one station move it once (plan 9.1).
            let mut station_moves = command_move::StationMoves::default();
            let mut rest = commands.as_slice();
            while let Some((sub, tail)) = rest.split_first() {
                if !AppState::is_batch_allowed(sub) {
                    // 0.6.0's words, naming the command as the history would.
                    return Err(format!(
                        "Command '{}' is not allowed in batch context",
                        super::labels::command_label(project, sub)
                    ));
                }
                if station_moves.repeats(project, sub) {
                    rest = tail;
                    continue;
                }
                // A run of shot updates (a data-table paste) is one survey
                // pass: the same updates one after another, to the bit
                // (`ShotEditRun`). An update reports nothing to fold.
                let updates = rest
                    .iter()
                    .take_while(|c| matches!(c, Command::UpdateShot { .. }))
                    .count();
                if updates > 0 {
                    command_shot::apply_updates(project, &rest[..updates])?;
                    project.note_outer_tx_step();
                    rest = &rest[updates..];
                    continue;
                }
                // So is a run of appends to one line.
                let appends = command_shot::appends(rest);
                if appends > 1 {
                    applied.merge(command_shot::append_run(project, record, &rest[..appends])?);
                    project.note_outer_tx_step();
                    rest = &rest[appends..];
                    continue;
                }
                applied.merge(apply_command(project, record, sub)?);
                project.note_outer_tx_step();
                rest = tail;
            }
            // A reverse is reported for the lines the batch leaves (0.6.0's
            // `settle_reversed_lines`): a line it reversed and then deleted
            // has nothing for the frontend to mirror.
            applied
                .reversed
                .retain(|r| project.line(r.line_id).is_some_and(|l| !l.shots.is_empty()));
            Ok(applied)
        }
        Command::CreateProject { .. }
        | Command::OpenProject { .. }
        | Command::SaveProject { .. }
        | Command::CloseProject
        | Command::MergeProjects { .. }
        | Command::AddProjectFile { .. }
        | Command::RepairIntegrity
        | Command::UpdateProjectSettings
        | Command::SetSurfaceElevation => Err(format!(
            "{} is not an edit of the open project",
            crate::core::command_kind(cmd)
        )),
    }
}

impl AppState {
    pub(super) fn is_batch_allowed(cmd: &Command) -> bool {
        // The allowlist also prevents a path-bearing lifecycle command from being
        // nested inside an otherwise undoable Batch and uploaded in Full mode.
        matches!(
            cmd,
            Command::CreateLine { .. }
                | Command::CreateLoopClosure { .. }
                | Command::MergeStations { .. }
                | Command::MoveLine { .. }
                | Command::MoveSegment { .. }
                | Command::MoveStation { .. }
                | Command::SetZeroDatum { .. }
                | Command::UpdateShot { .. }
                // A data-table paste that runs past a line's last shot edits
                // the shots it covers and appends the rest: one user action.
                | Command::CreateShot { .. }
                // Reversing a multi-selection is one user action: batching gives
                // it all-or-nothing rollback and a single undo entry, instead of
                // N commands that can strand the project half-reversed.
                | Command::ReverseLine { .. }
                // Withdrawing an abandoned import is one user action too (#394) -
                // the deletes and the dedup bookkeeping that describes them have
                // to come back together, so both are batchable.
                | Command::DeleteLine { .. }
                | Command::UntrackImport { .. }
                // Metadata only, and already one step for many shots; a batch
                // may still group it with other edits of the same action.
                | Command::EditShotCredit { .. }
                // A data-table paste of station names is one user action.
                | Command::SetStationName { .. }
                | Command::SetStationComment { .. }
                // Edit Line's Save renames / recolours a line AND edits its
                // shots' credit in one user action, so both go in one batch and
                // come back with one undo.
                | Command::UpdateLineMetadata { .. }
                // Sections (#327) are metadata like the line edits above, so
                // an action that also moves a line into one stays one step.
                | Command::CreateCaveSection { .. }
                | Command::UpdateCaveSection { .. }
                | Command::DeleteCaveSection { .. }
                | Command::MoveLinesToCaveSection { .. }
                | Command::ApplyCaveSectionColor { .. }
        )
    }

    /// The read-only refusal of a file this build cannot rewrite (plan 6.4).
    pub(super) fn guard_file_writable(&self) -> Result<(), CommandResult> {
        let read_only = self.with_file(|file| file.extras.read_only.is_some());
        if read_only {
            return Err(CommandResult::failure(format!(
                "{}: this project was made with a newer Stalagmight and is open read-only",
                super::open_file::READ_ONLY_FILE_CODE
            )));
        }
        Ok(())
    }

    /// The pipeline's steps 2-7 (module docs) for one recorded edit. The
    /// permit is the caller's proof of step 1 (`command_lock`, the SpeleoDB
    /// lock check and the edit-session gate).
    /// `record` words the entry on the project before the edit; `mutate`
    /// changes it (any partial change is rolled back on `Err`) and may add
    /// to the record (preview rows, a refined label) from what it did.
    pub(crate) fn run_recorded<T>(
        &self,
        permit: &EditPermit<'_>,
        record: impl FnOnce(&Project) -> Record,
        mutate: impl FnOnce(&mut Project, &mut Record) -> Result<T, String>,
    ) -> Result<Recorded<T>, CommandResult> {
        self.run_recorded_from(permit, record, |project, record, _before| {
            mutate(project, record)
        })
    }

    /// [`Self::run_recorded`] whose mutation also reads the project as it
    /// was before the edit (the pipeline's own snapshot), for a recipe that
    /// words its result from both states and would otherwise clone the
    /// survey a second time (Combine Lines, C4).
    pub(crate) fn run_recorded_from<T>(
        &self,
        _permit: &EditPermit<'_>,
        record: impl FnOnce(&Project) -> Record,
        mutate: impl FnOnce(&mut Project, &mut Record, &Project) -> Result<T, String>,
    ) -> Result<Recorded<T>, CommandResult> {
        self.guard_file_writable()?;
        let mut guard = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(project) = guard.as_mut() else {
            return Err(CommandResult::failure("No project open".to_string()));
        };
        let before = std::sync::Arc::new(project.clone());
        let cached_raw = self.cached_raw_positions();
        let (record, outcome) =
            project.with_outer_tx(std::sync::Arc::clone(&before), cached_raw, |project| {
                let mut record = record(project);
                let outcome = mutate(project, &mut record, &before);
                (record, outcome)
            });
        let value = match outcome {
            Ok(value) => value,
            Err(message) => {
                *project = std::sync::Arc::try_unwrap(before).unwrap_or_else(|arc| (*arc).clone());
                return Err(CommandResult::failure(message));
            }
        };
        if let Err(error) = crate::persistence::stalx_v2::check_record_counts(project) {
            let action = if record.pending_add.is_some() {
                "Add"
            } else {
                "Edit"
            };
            *project = std::sync::Arc::try_unwrap(before).unwrap_or_else(|arc| (*arc).clone());
            return Err(CommandResult::failure(format!("{action} refused: {error}")));
        }
        let violations = project.validate();
        if let Some(first) = violations.first() {
            tracing::error!(
                count = violations.len(),
                first = %first,
                kind = %record.kind,
                "an edit would have left the survey invalid; rolled back"
            );
            let message = record
                .invalid_message
                .unwrap_or_else(|| format!("The edit would leave the survey invalid: {first}"));
            *project = std::sync::Arc::try_unwrap(before).unwrap_or_else(|arc| (*arc).clone());
            return Err(CommandResult::failure(message));
        }
        let changes = capture(&before, project);
        if changes.is_empty() {
            return Ok(Recorded {
                value,
                changed: false,
            });
        }
        let impact = changes.derived_impact();
        project.touch();
        let entry = HistoryEntry {
            timestamp: chrono::Utc::now(),
            kind: record.kind,
            label: record.label,
            label_parts: record.label_parts,
            refs: record.refs,
            preview: record.preview,
            changes,
        };
        let prepared = self
            .undo_stack
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .prepare(entry);
        if let Some(add) = record.pending_add {
            let checked = prepared
                .as_ref()
                .map_err(|e| format!("Add refused: {e}"))
                .and_then(|entry| self.check_add_save(project, entry, add));
            if let Err(message) = checked {
                *project = std::sync::Arc::try_unwrap(before).unwrap_or_else(|arc| (*arc).clone());
                return Err(CommandResult::failure(message));
            }
        }
        self.bump_revision_for(impact);
        self.with_file(super::open_file::FileState::mark_dirty);
        let mut stack = self
            .undo_stack
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match prepared {
            Ok(entry) => stack.record_prepared(entry),
            Err(e) => {
                // The edit stands; only its history entry could not be encoded
                // (a model bug: validate refuses non-finite numbers). Undo must
                // not step over a missing entry, so the stacks are cleared.
                tracing::error!(error = ?e, "the undo entry of an edit could not be encoded; history cleared");
                stack.clear();
            }
        }
        drop(stack);
        drop(guard);
        self.mark_remote_forward_edit();
        Ok(Recorded {
            value,
            changed: true,
        })
    }

    /// Execute a command and return the result.
    pub fn execute(&self, cmd: Command) -> CommandResult {
        let command_lock = match self.lock_commands() {
            Ok(guard) => guard,
            Err(refused) => return refused,
        };
        match &cmd {
            Command::CreateProject { name, location } => {
                return self.create_project(name.clone(), location.clone());
            }
            Command::OpenProject { path } => return self.open_project(path.clone()),
            Command::SaveProject { path } => return self.save_project(path.clone()),
            Command::CloseProject => return self.close_project(),
            Command::MergeProjects { .. } => return self.execute_merge_projects(&cmd),
            Command::RepairIntegrity
            | Command::UpdateProjectSettings
            | Command::SetSurfaceElevation => {
                return CommandResult::failure(format!(
                    "{} has its own entry point",
                    crate::core::command_kind(&cmd)
                ));
            }
            _ => {}
        }
        let permit = match self.admit_edit(command_lock, || self.command_label(&cmd)) {
            Ok(permit) => permit,
            Err(refused) => return refused,
        };
        // Reads its source file before it takes the project lock, so it is a
        // recipe (`project_add.rs`) rather than a family `apply`.
        if matches!(cmd, Command::AddProjectFile { .. }) {
            return self.execute_add_project_file(&permit, &cmd);
        }
        tracing::info!(
            command = crate::core::command_kind(&cmd),
            purpose = "apply user action",
            "Executing command to update project state"
        );
        match self.run_recorded(
            &permit,
            |p| Record::of(p, &cmd),
            |p, r| apply_command(p, r, &cmd),
        ) {
            Ok(recorded) => recorded.into_result(Applied::into_result),
            Err(failure) => failure,
        }
    }
}

#[cfg(test)]
impl AppState {
    /// The model's invariant violations (plan section 2) of the open project,
    /// as messages: the tests' integrity oracle. A loaded project is valid by
    /// construction (load refuses an invalid file; salvage opens read-only)
    /// and every edit and file-decoded history step validates before it
    /// commits, so this is empty unless a bug let one through. (The app's
    /// integrity banner and its `check_project_integrity` command read the
    /// same and could never show anything; both are gone.)
    pub(crate) fn integrity_violation_messages(&self) -> Vec<String> {
        let guard = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.as_ref().map_or_else(Vec::new, |p| {
            p.validate().iter().map(ToString::to_string).collect()
        })
    }
}
