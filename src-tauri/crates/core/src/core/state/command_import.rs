//! The import entry points: `execute_import_lines` (every importer's funnel,
//! `import_funnel.rs`), the Ariane variant carrying the entrance elevation,
//! and the New Line dialog's line snapped onto a station
//! (`execute_create_and_merge`). Each is one recorded edit: the pipeline's
//! `run_recorded` snapshots, validates (rolling back on a violation),
//! captures one changeset and pushes ONE undo entry, the dedup hashes, the
//! Sections, the closures and the Jump/Reference kinds included.

use std::collections::HashMap;

use super::commands::Record;
use super::import_funnel::{
    self, ImportOutcome, ImportRequest, LineBuilder, LineError, RefusedLine, Unplaceable,
};
use super::AppState;
use crate::core::command::ImportReceipt;
use crate::core::{CommandResult, ValidationWarning};
use crate::models::survey::changeset::HistoryRefs;
use crate::models::survey::EditContext;
use crate::models::{
    ClosureStrategy, ExistingShotUpdate, ImportClosure, ImportGpsFix, ImportLineConfig,
    ImportPlacement, SectionId, ShotData, StationRef,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// How a freshly-imported file's virtual shots should be classified (#27 q3).
///
/// A parser can only tell that a shot is virtual; which of the two virtual kinds
/// it is needs the project graph, which only exists once the import is placed
/// and merged. [`Auto`](VirtualShotMode::Auto) runs the chain rule at that
/// point. The two explicit modes let a user who knows the file override it in
/// one control, instead of the per-shot picker the issue originally proposed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum VirtualShotMode {
    /// Chain rule: a virtual run bounded by real survey on both ends is a Jump,
    /// anything else a Reference.
    #[default]
    Auto,
    /// Every virtual shot in this file is a swum shortcut.
    AllJumps,
    /// Every virtual shot in this file is a non-swimmable survey tie.
    AllReferences,
}

/// The most ids of each kind a history entry's refs list (an import can make
/// thousands of lines; the label names three).
const MAX_REFS: usize = 256;

/// `ids`, at most [`MAX_REFS`] of them, sorted and deduplicated.
fn capped<T: Ord + Copy>(ids: impl IntoIterator<Item = T>) -> Vec<T> {
    let mut ids: Vec<T> = ids.into_iter().collect();
    ids.sort_unstable();
    ids.dedup();
    ids.truncate(MAX_REFS);
    ids
}

/// `config` with every shot of no length (finite, in `[-MAX_MEASUREMENT_M, 0]`)
/// given the negligible length the parsers share, and how many it changed.
/// Non-finite lengths and negative lengths past `-MAX_MEASUREMENT_M` are left
/// untouched so `import_funnel`'s line check refuses them in words.
/// `landed_warnings` is left empty on the cloned config so large tie-warning
/// lists are never duplicated; the caller reads them from the original config.
pub(super) fn with_coincident_ties(
    config: &ImportLineConfig,
) -> (std::borrow::Cow<'_, ImportLineConfig>, u32) {
    use crate::parsers::geo::{is_coincident_tie_length as is_tie, COINCIDENT_TIE_EPSILON_M};
    let ties = config.shots.iter().filter(|s| is_tie(s.length)).count();
    if ties == 0 {
        return (std::borrow::Cow::Borrowed(config), 0);
    }
    let mut shots = config.shots.clone();
    for shot in &mut shots {
        if is_tie(shot.length) {
            shot.length = COINCIDENT_TIE_EPSILON_M;
        }
    }
    let tied = ImportLineConfig {
        line_index: config.line_index,
        name: config.name.clone(),
        surveyor: config.surveyor.clone(),
        date: config.date,
        surveyors: config.surveyors.clone(),
        explorers: config.explorers.clone(),
        override_date: config.override_date,
        color: config.color.clone(),
        direction: config.direction,
        quality: config.quality,
        shots,
        placement: config.placement.clone(),
        station_comments: config.station_comments.clone(),
        station_names: config.station_names.clone(),
        station_external: config.station_external.clone(),
        reverse: config.reverse,
        azimuth_reference: config.azimuth_reference,
        cave_section: config.cave_section.clone(),
        landed_warnings: Vec::new(),
    };
    (std::borrow::Cow::Owned(tied), ties as u32)
}

/// Append per-line `landed_warnings` up to `ImportReceipt::MAX_WARNINGS`,
/// counting any excess (including any per-line overflow tail from
/// `ImportReceipt::push_capped_warning`) in `overflow`.
pub(super) fn record_landed_warnings(
    dest: &mut Vec<String>,
    overflow: &mut usize,
    incoming: &[String],
) {
    let (items, incoming_overflow) = match incoming
        .last()
        .and_then(|last| ImportReceipt::parse_warning_overflow_tail(last))
    {
        Some(n) => (&incoming[..incoming.len() - 1], n),
        None => (incoming, 0),
    };
    let room = ImportReceipt::MAX_WARNINGS.saturating_sub(dest.len());
    let take = items.len().min(room);
    dest.extend(items[..take].iter().cloned());
    *overflow = overflow
        .saturating_add(items.len() - take)
        .saturating_add(incoming_overflow);
}

/// The receipt of a successful import (0.6.0's fields; the importer adds its
/// source, file name and unit note in `decorate_receipt`).
fn receipt_of(outcome: &ImportOutcome, closures_requested: u32) -> ImportReceipt {
    let mut warnings = Vec::new();
    let ties = outcome.coincident_ties;
    if ties > 0 {
        let one = ties == 1;
        warnings.push(format!(
            "{ties} shot{} with no length {} given a negligible {} m length, so the stations \
             on either end share one position on the map; any depth reading recorded at its \
             two ends is kept",
            if one { "" } else { "s" },
            if one { "was" } else { "were" },
            crate::parsers::geo::COINCIDENT_TIE_EPSILON_M,
        ));
    }
    if let Some(warning) = &outcome.surface_elevation_warning {
        warnings.push(warning.clone());
    }
    let skipped = outcome.doubly_anchored_shots;
    if skipped > 0 {
        let one = skipped == 1;
        warnings.push(format!(
            "{skipped} shot{} kept {} position{}: line anchored on both sides",
            if one { "" } else { "s" },
            if one { "its" } else { "their" },
            if one { "" } else { "s" },
        ));
    }
    let dropped = outcome.closures_dropped;
    if dropped > 0 {
        warnings.push(format!(
            "{dropped} loop closure{} could not be created and {} skipped",
            if dropped == 1 { "" } else { "s" },
            if dropped == 1 { "was" } else { "were" }
        ));
    }
    warnings.extend(outcome.gps_fixes.warnings());
    // What changed a station the user knows or names (RS 9): a file
    // station a join could not keep, a project station a loop closure now
    // shows as another, a letter a closure made. Then a station whose file
    // name was taken by the junction its line joins: the user matches names
    // against the slates, so a suffix is said. Last, so a file joining many
    // lines cannot push the summaries above out of the capped list.
    warnings.extend(outcome.identity_warnings.iter().cloned());
    warnings.extend(outcome.renamed_stations.iter().cloned());
    warnings.extend(outcome.landed_warnings.iter().cloned());
    if outcome.landed_warnings_overflow > 0 {
        let n = outcome.landed_warnings_overflow;
        warnings.push(format!(
            "... and {n} more warning{}",
            if n == 1 { "" } else { "s" }
        ));
    }
    // "and N more": naming only the first zero-datum line without saying so
    // would read as a claim that it was the only one.
    let zero_datum_created = outcome.zero_datum_line.clone().map(|name| {
        if outcome.zero_datum_count > 1 {
            format!("{name} (and {} more)", outcome.zero_datum_count - 1)
        } else {
            name
        }
    });
    let mut receipt = ImportReceipt {
        source_format: String::new(),
        file_name: String::new(),
        lines_found: 0,
        lines_imported: outcome.line_ids.len() as u32,
        shot_count: outcome.shot_count,
        closures_requested,
        closures_created: outcome.closures_created,
        unit_conversion: None,
        warnings,
        // The file's stations archived at joins and the closures' archives
        // (RS 4.1, 9): what the import did by design, so notes that never
        // turn a clean receipt into a dialog.
        info: outcome
            .gps_fixes
            .note()
            .into_iter()
            .chain(outcome.identity_notes.iter().cloned())
            .collect(),
        zero_datum_created,
        // What the file lost has its own field, which the dialog shows in
        // full above the warnings: it is what the user most needs to read.
        line_problems: (!outcome.line_problems.is_empty()).then(|| outcome.line_problems.clone()),
    };
    receipt.cap_warnings();
    receipt
}

/// The result of a successful edit: `result` with `warnings` attached.
fn with_warnings(result: CommandResult, warnings: Vec<ValidationWarning>) -> CommandResult {
    if warnings.is_empty() {
        result
    } else {
        result.with_warnings(warnings)
    }
}

impl AppState {
    /// Execute a create-line-and-merge operation as a single atomic undo/redo unit.
    /// This is used when importing a new line and immediately merging one of its stations
    /// with an existing station. Both operations are combined into a single undo entry.
    pub fn execute_create_and_merge(
        &self,
        name: Option<String>,
        surveyor: Option<String>,
        date: Option<chrono::NaiveDate>,
        color: String,
        direction: Option<crate::models::SurveyDirection>,
        shots: Vec<ShotData>,
        import_station_index: u32,
        target_station: StationRef,
        closure_strategy: ClosureStrategy,
    ) -> CommandResult {
        self.execute_create_and_merge_in_cave_section(
            name,
            surveyor,
            date,
            color,
            direction,
            shots,
            import_station_index,
            target_station,
            closure_strategy,
            None,
        )
    }

    /// [`Self::execute_create_and_merge`] that also puts the new line in the
    /// Section `cave_section_id` (#327), inside the same undo step: a New
    /// Line placed by snapping onto a station is ONE undo, Section included.
    /// A Section that no longer exists refuses the whole step before anything
    /// changes, as `CreateLine` does.
    ///
    /// On the station graph the line is created ON the target station: its
    /// station `import_station_index` is the target (a junction), so nothing
    /// is merged or moved and no station id is spent on it. The history entry
    /// keeps 0.6.0's batch: `Create line "X" at Line / station`, with the
    /// `Create line` and `Merge stations` rows.
    pub fn execute_create_and_merge_in_cave_section(
        &self,
        name: Option<String>,
        surveyor: Option<String>,
        date: Option<chrono::NaiveDate>,
        color: String,
        direction: Option<crate::models::SurveyDirection>,
        shots: Vec<ShotData>,
        import_station_index: u32,
        target_station: StationRef,
        _closure_strategy: ClosureStrategy,
        cave_section_id: Option<SectionId>,
    ) -> CommandResult {
        // Read-only edit gate (#191, D-B6).
        let permit = match self.begin_edit("Import line and merge") {
            Ok(permit) => permit,
            Err(refused) => return refused,
        };
        tracing::info!(
            purpose = "keep undo atomic for import merge",
            "Executing create_line_and_merge as single undo unit"
        );
        let config = ImportLineConfig {
            line_index: 0,
            name,
            surveyor,
            date,
            surveyors: None,
            explorers: None,
            override_date: None,
            color,
            direction,
            quality: 1.0,
            shots,
            placement: ImportPlacement::FromExisting {
                import_station: import_station_index,
                existing_station: target_station,
            },
            station_comments: Vec::new(),
            station_names: Vec::new(),
            station_external: Vec::new(),
            reverse: false,
            azimuth_reference: None,
            cave_section: None,
            landed_warnings: Vec::new(),
        };
        let recorded = self.run_recorded(
            &permit,
            |_| Record {
                kind: "batch".to_string(),
                ..Record::default()
            },
            |project, record| {
                if let Some(section) = cave_section_id {
                    if !project.sections.iter().any(|s| s.id == section) {
                        return Err("The section for the new line no longer exists; \
                                    it may have been deleted"
                            .to_string());
                    }
                }
                let before = project.anchor_snapshot();
                let mut builder = LineBuilder::new(project, [target_station]);
                let mut ctx = EditContext::none();
                let mut steps = Vec::new();
                let built = builder
                    .build(
                        project,
                        &config,
                        &HashMap::new(),
                        &mut ctx,
                        &mut steps,
                        Unplaceable::Refuse,
                    )
                    .map_err(|e| match e {
                        LineError::Create(why)
                        | LineError::Placement(why)
                        | LineError::Fatal(why) => why,
                        LineError::NotCreatedYet(index) => {
                            format!("Import line index {index} has not been created yet")
                        }
                    })?;
                if let Some(section) = cave_section_id {
                    if let Some(line) = project.line_mut(built.id) {
                        line.section_id = Some(section);
                    }
                }
                project.settle_anchors(&before, &ctx);
                record.set_label(super::labels::create_line_at_label(
                    project,
                    built.id,
                    target_station,
                ));
                record.refs = HistoryRefs {
                    lines: capped([built.id, target_station.line_id]),
                    stations: capped(built.junction.map(|(_, s, _)| s)),
                    sections: capped(cave_section_id),
                    ..HistoryRefs::default()
                };
                record.preview = import_funnel::import_preview(&steps, project);
                Ok((built.id, built.warnings))
            },
        );
        match recorded {
            Ok(recorded) => recorded.into_result(|(line_id, warnings)| {
                with_warnings(CommandResult::success().with_line_id(line_id), warnings)
            }),
            Err(failure) => failure,
        }
    }

    /// Execute a batch import of lines as a single atomic undo/redo unit.
    /// Creates all lines with their placements (junctions, zero datums,
    /// moves) and optionally tracks the file hash, so one undo reverts
    /// everything including the hash.
    ///
    /// `mode` picks how this file's virtual shots are split into Jump vs
    /// Reference (#27). The pass runs inside this edit, so undo-then-redo of
    /// an import keeps the classified kinds.
    ///
    /// One line that cannot be imported costs only itself (#814): it is left
    /// out, or imported unconnected when its placement cannot be made, and
    /// the receipt's `line_problems` names it. The import fails only when no
    /// line can be imported.
    pub fn execute_import_lines(
        &self,
        lines: Vec<ImportLineConfig>,
        closures: Vec<ImportClosure>,
        file_hash: Option<String>,
        line_hashes: Vec<String>,
        existing_shot_updates: Vec<ExistingShotUpdate>,
        mode: VirtualShotMode,
    ) -> CommandResult {
        self.execute_import_lines_inner(
            lines,
            closures,
            file_hash,
            line_hashes,
            existing_shot_updates,
            mode,
            None,
            Vec::new(),
            RefusedLine::SkipAndReport,
        )
    }

    /// [`Self::execute_import_lines`] for the DMP import wizard, which
    /// still needs the whole import or nothing (#814): it maps the returned
    /// `line_ids` onto its configs by position, records a content hash per
    /// selected line, and sends overlap edits to existing shots that belong
    /// to particular incoming lines. A skipped or unconnected line would
    /// break all three, so here any one rolls the import back.
    pub fn execute_import_lines_all_or_nothing(
        &self,
        lines: Vec<ImportLineConfig>,
        file_hash: Option<String>,
        line_hashes: Vec<String>,
        existing_shot_updates: Vec<ExistingShotUpdate>,
        mode: VirtualShotMode,
    ) -> CommandResult {
        self.execute_import_lines_inner(
            lines,
            Vec::new(),
            file_hash,
            line_hashes,
            existing_shot_updates,
            mode,
            None,
            Vec::new(),
            RefusedLine::FailImport,
        )
    }

    /// Same as [`Self::execute_import_lines`], but also merges an Ariane
    /// file's project-level entrance elevation (#431) into the project's
    /// `surface_elevation` and sets its GPS fixes (#765) atomically with the
    /// import, so undo/redo covers all of it. The only caller that has either
    /// is the Ariane TML/TMLU importer.
    pub fn execute_tml_import_sections(
        &self,
        lines: Vec<ImportLineConfig>,
        closures: Vec<ImportClosure>,
        file_hash: Option<String>,
        line_hashes: Vec<String>,
        existing_shot_updates: Vec<ExistingShotUpdate>,
        mode: VirtualShotMode,
        surface_elevation: Option<f64>,
        gps_fixes: Vec<ImportGpsFix>,
    ) -> CommandResult {
        self.execute_import_lines_inner(
            lines,
            closures,
            file_hash,
            line_hashes,
            existing_shot_updates,
            mode,
            surface_elevation,
            gps_fixes,
            RefusedLine::SkipAndReport,
        )
    }

    fn execute_import_lines_inner(
        &self,
        lines: Vec<ImportLineConfig>,
        closures: Vec<ImportClosure>,
        file_hash: Option<String>,
        line_hashes: Vec<String>,
        existing_shot_updates: Vec<ExistingShotUpdate>,
        mode: VirtualShotMode,
        surface_elevation: Option<f64>,
        gps_fixes: Vec<ImportGpsFix>,
        on_refused: RefusedLine,
    ) -> CommandResult {
        // Read-only edit gate (#191, D-B6), before the empty early return so
        // the chokepoint stays uniform.
        let permit = match self.begin_edit("Import lines") {
            Ok(permit) => permit,
            Err(refused) => return refused,
        };
        // Overlap updates come from parsed file content: enforce the same
        // finite, measurement-bound, and positive-length invariants as
        // UpdateShot before any change or empty-lines return.
        if let Err(err) =
            super::import_overlap::validate_existing_shot_updates(&existing_shot_updates)
        {
            return CommandResult::failure(err);
        }
        if lines.is_empty() {
            // An EMPTY receipt, not none: every line of the file was dropped,
            // and `decorate_receipt` attaches the converter's warnings saying
            // why to it. (The DMP wizard only sends overlap updates with the
            // lines they belong to, so none are lost here.)
            return CommandResult::success()
                .with_no_change()
                .with_import_receipt(ImportReceipt::empty());
        }
        tracing::info!(
            count = lines.len(),
            purpose = "apply imported lines as single undo",
            "Executing import_lines as single undo unit"
        );
        let started = std::time::Instant::now();
        let request = ImportRequest {
            lines: &lines,
            closures: &closures,
            gps_fixes: &gps_fixes,
            file_hash: file_hash.as_deref(),
            line_hashes: &line_hashes,
            updates: &existing_shot_updates,
            mode,
            surface_elevation,
            on_refused,
        };
        let recorded = self.run_recorded(
            &permit,
            |_| Record {
                kind: "batch".to_string(),
                invalid_message: Some(
                    "Blocked: the imported data would corrupt the survey structure \
                     (dangling references or invalid geometry). Nothing was imported."
                        .to_string(),
                ),
                ..Record::default()
            },
            |project, record| {
                let outcome = import_funnel::import_lines(project, &request)?;
                record.set_label(super::labels::import_lines_label(
                    project,
                    &outcome.labelled_lines,
                ));
                record.refs = HistoryRefs {
                    lines: capped(outcome.line_ids.iter().copied()),
                    stations: capped(outcome.junctions.iter().copied()),
                    closures: capped(outcome.closure_ids.iter().copied()),
                    sections: capped(outcome.section_ids.iter().copied()),
                    ..HistoryRefs::default()
                };
                record.preview = import_funnel::import_preview(&outcome.steps, project);
                Ok(outcome)
            },
        );
        let recorded = match recorded {
            Ok(recorded) => recorded,
            Err(failure) => return failure,
        };
        tracing::debug!(
            lines = recorded.value.line_ids.len(),
            total_ms = started.elapsed().as_millis() as u64,
            purpose = "import timing",
            "execute_import_lines done"
        );
        recorded.into_result(|outcome| {
            let receipt = receipt_of(&outcome, closures.len() as u32);
            let result = CommandResult::success()
                .with_line_ids(outcome.line_ids)
                .with_import_receipt(receipt);
            with_warnings(result, outcome.warnings)
        })
    }
}
