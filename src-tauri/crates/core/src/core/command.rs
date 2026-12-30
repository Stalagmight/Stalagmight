use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use ts_rs::TS;

use crate::models::{
    shot_display_position, ClosureStrategy, Coordinates, CreditEdit, CreditTargets, GpsCoordinates,
    LineId, LineUpdates, SectionId, ShotData, ShotId, ShotKind, ShotUpdates, StationId, StationRef,
    StationRename, SurveyDirection,
};

/// Identifies either a station or a shot as a comment holder
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CommentHolder {
    Station { station_ref: StationRef },
    Shot { line_id: LineId, shot_id: ShotId },
}

impl std::fmt::Display for CommentHolder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CommentHolder::Station { station_ref } => write!(f, "station {station_ref}"),
            CommentHolder::Shot { line_id, shot_id } => {
                let pos = shot_display_position(*shot_id, *line_id);
                write!(f, "shot {line_id}:{pos}")
            }
        }
    }
}

/// All persistent commands that modify project state
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Command {
    // Project commands
    CreateProject {
        name: String,
        location: Option<String>,
    },
    OpenProject {
        path: PathBuf,
    },
    SaveProject {
        path: Option<PathBuf>,
    },
    CloseProject,

    // Line commands
    CreateLine {
        name: Option<String>,
        surveyor: Option<String>,
        date: Option<NaiveDate>,
        color: String,
        #[serde(default)]
        direction: Option<SurveyDirection>,
        shots: Vec<ShotData>,
        /// The Section (#327) the new line joins, in the same undo step - the
        /// New Line dialog's target Section. A Section that no longer exists
        /// refuses the command before anything changes. Absent (ungrouped) on
        /// every entry written before it existed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cave_section_id: Option<SectionId>,
        /// Where station 0 goes in the plan (x, y in metres, as a drop on open
        /// map space gives it), in the same undo step. Absent: the local
        /// origin.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        placement: Option<[f64; 2]>,
    },
    DeleteLine {
        line_id: LineId,
    },
    UpdateLineMetadata {
        line_id: LineId,
        updates: LineUpdates,
    },
    /// Reverse a line end-to-end so the far end becomes station 0, keeping
    /// every station's world coordinate (see [`crate::models::survey::Project::reverse_line`]).
    /// `swap_left_right` also mirrors the `left`/`right` passage dimensions; it
    /// is opt-in because whether LRUD was recorded facing along travel is a
    /// survey convention we cannot infer.
    ReverseLine {
        line_id: LineId,
        #[serde(default)]
        swap_left_right: bool,
    },

    // Shot commands
    CreateShot {
        line_id: LineId,
        shot: ShotData,
        after_shot_id: Option<ShotId>,
        #[serde(default)]
        before_shot_id: Option<ShotId>,
    },
    UpdateShot {
        line_id: LineId,
        shot_id: ShotId,
        updates: ShotUpdates,
    },
    DeleteShot {
        line_id: LineId,
        shot_id: ShotId,
    },
    /// Set a shot's [`ShotKind`] (#27). Replaces the old boolean
    /// `SetShotReference`.
    ///
    /// Reads pre-#27 persisted undo history **losslessly** rather than forcing
    /// it to be discarded: the variant aliases the old `set_shot_reference` /
    /// `set_shot_virtual` tags, and the `kind` field aliases the old
    /// `is_reference` bool through `models::shot::de_shot_kind`, which
    /// maps `true` to [`ShotKind::Jump`] per q2. An old entry's inverse
    /// (`SetShotReference { is_reference: !x }`) therefore still round-trips, so
    /// upgrading does not cost the user their undo stack.
    #[serde(alias = "set_shot_virtual", alias = "set_shot_reference")]
    SetShotKind {
        line_id: LineId,
        shot_id: ShotId,
        #[serde(
            default,
            alias = "is_reference",
            alias = "is_virtual",
            deserialize_with = "crate::models::shot::de_shot_kind"
        )]
        kind: ShotKind,
    },

    /// Edit the survey credit - surveyors, explorers, date - of a whole
    /// line or of explicit shots. One undo step however many shots it
    /// touches (`UndoData::ShotCredits`, which records each shot's credit
    /// before and after, by uuid). Metadata only: no geometry, no references.
    EditShotCredit {
        targets: CreditTargets,
        edit: CreditEdit,
    },

    // Station commands
    //
    // The kept-station answers (RS 4.1, 4.2, 5.2, 5.3) ride the topology
    // commands. `renames` are the dialog's answers to the name collisions
    // the command makes (each renames the identity with that Station ID in
    // the same step); a collision they leave unanswered refuses the
    // command. Absent `renames` means no dialog asked: rule L letters every
    // collision and the result's `identities` notice names each letter.
    // Every field is `serde(default)`, so undo history and batches written
    // before them still read.
    /// Merge two stations (RS 4.1). `keep` is the Station ID of the station
    /// kept (one of the two slots' stations): its identity is shown on every
    /// line through the merged node and the other is archived. Absent: the
    /// station whose piece stays put is kept. A loop closure between the two
    /// that archives one forces its kept end (4.1 step 4).
    MergeStations {
        station_a: StationRef,
        station_b: StationRef,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        keep: Option<StationId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        renames: Option<Vec<StationRename>>,
    },
    /// Detach the slot's line from its junction (RS 4.2). `rest_keep` picks
    /// the record the other lines take when the line keeps the junction and
    /// several records name them (default: rule K).
    UnmergeStations {
        station_ref: StationRef,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        renames: Option<Vec<StationRename>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rest_keep: Option<StationId>,
    },
    UnmergeStationPair {
        station_a: StationRef,
        station_b: StationRef,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        renames: Option<Vec<StationRename>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rest_keep: Option<StationId>,
    },
    /// Create a loop closure (RS 5.2). `keep` is the Station ID of the end
    /// kept (the other end is archived: it shows the kept end's identity);
    /// absent: "Keep both names" (the closure archives nothing).
    CreateLoopClosure {
        station_a: StationRef,
        station_b: StationRef,
        closure_strategy: ClosureStrategy,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        keep: Option<StationId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        renames: Option<Vec<StationRename>>,
    },
    /// Remove a loop closure (RS 5.3): the end it archived shows its own
    /// identity again.
    RemoveLoopClosure {
        closure_id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        renames: Option<Vec<StationRename>>,
    },
    SetZeroDatum {
        station_ref: StationRef,
        coordinates: GpsCoordinates,
        /// Horizontal accuracy in metres; `None` is the default (#741).
        /// `serde(default)` so undo history persisted before it still loads.
        #[serde(default)]
        accuracy_m: Option<f64>,
        /// The user's answer to "is this station an entrance?" (#741).
        /// `None` keeps what the datum already stores (the default rule for
        /// a new datum); `Some` stores that answer. `serde(default)` so undo
        /// history persisted before it still loads.
        #[serde(default)]
        entrance: Option<bool>,
    },
    RemoveZeroDatum {
        station_ref: StationRef,
    },

    // Station comment commands
    SetStationComment {
        station_ref: StationRef,
        comment: Option<String>,
    },
    /// Rename a station. The name is trimmed and must be non-empty, free of
    /// control and invisible formatting characters, and unique within the
    /// station's line (a name taken on any line through the station refuses).
    /// Metadata only: no geometry, no references. Undone by the inverse
    /// rename. The name the station already has (after trimming) succeeds as
    /// a no-op with no undo entry and no dirty flag (`execute()` returns
    /// before its epilogue, as for a reverse of a shot-less line).
    SetStationName {
        station_ref: StationRef,
        name: String,
    },

    // Move commands
    MoveLine {
        line_id: LineId,
        offset: Coordinates,
    },
    MoveSegment {
        line_id: LineId,
        offset: Coordinates,
    },
    MoveStation {
        station_ref: StationRef,
        offset: Coordinates,
    },

    // Comment move commands
    MoveComment {
        source: CommentHolder,
        target: CommentHolder,
        swap: bool,
    },

    /// Forget import-dedup bookkeeping for an import that was WITHDRAWN (#394).
    ///
    /// `execute_import_lines` records the file hash and each line's content
    /// hash so a later re-import can be recognised as a duplicate, and deleting
    /// the lines does not touch those lists (`cleanup_line_references`
    /// walks merges, closures, offsets, comments and datums - nothing else). So
    /// the DMP wizard's "Cancel, remove what was imported" left the project
    /// claiming the file was already imported while none of it remained, and the
    /// selection dialog silently DESELECTED every line on the next attempt.
    ///
    /// Batched with the deletes it belongs to, so one undo restores the lines
    /// and their tracking together - the snapshot pair covers both, since both
    /// live on `Project`.
    UntrackImport {
        /// File-level hashes to forget (`Project::imported_file_hashes`).
        file_hashes: Vec<String>,
        /// Line content hashes to forget (`Project::imported_line_hashes`).
        line_hashes: Vec<String>,
    },

    // Section commands (#327): a Section is a named grouping of lines. The
    // tags are `*_cave_section` because `create_section` and friends are the
    // disk tags of the LINE commands (see `disk_names`), and the section id
    // travels as `cave_section_id` for the same reason. Metadata only: no
    // geometry, no station reference. Undo restores the recorded Sections and
    // memberships (`UndoData::CaveSections`).
    /// Create a Section named `name` with colour `color`, and move `line_ids`
    /// (possibly none) into it - "New Section" from a selection is one step.
    CreateCaveSection {
        name: String,
        color: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        line_ids: Vec<LineId>,
    },
    /// Rename and/or recolour a Section; `None` keeps the field.
    UpdateCaveSection {
        #[serde(rename = "cave_section_id")]
        section_id: SectionId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
    },
    /// Delete a Section; its lines become ungrouped. Undo puts the Section
    /// back at its place in the list with every membership.
    DeleteCaveSection {
        #[serde(rename = "cave_section_id")]
        section_id: SectionId,
    },
    /// Move lines into a Section, or out of any (`None`).
    MoveLinesToCaveSection {
        line_ids: Vec<LineId>,
        #[serde(rename = "cave_section_id")]
        section_id: Option<SectionId>,
    },
    /// Give every line of a Section the Section's colour, as one step.
    ApplyCaveSectionColor {
        #[serde(rename = "cave_section_id")]
        section_id: SectionId,
    },

    // Batch commands
    Batch {
        commands: Vec<Command>,
        /// The history label of the edit the batch records, written when it
        /// is recorded, with the names the project held then. A composite
        /// edit (Insert Station, Combine Lines, Split Line, Delete and Split,
        /// an import...) records placeholder sub-commands that only sketch
        /// what it did, so it says what it was here; a batch from the frontend
        /// (a paste, Reverse Lines) is summarized from its sub-commands
        /// (`undo::history_batch`). A history label only: the undo and the
        /// redo restore the entry's snapshot pair and never read it.
        ///
        /// FORMAT EVOLUTION (additive, no schema bump): absent in entries
        /// written before it existed, which keep the old `Batch of N
        /// commands`; an older build ignores it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },

    // Project merge command
    MergeProjects {
        /// Paths to the source projects to merge
        source_paths: Vec<PathBuf>,
        /// Path for the merged output project
        output_path: PathBuf,
        /// Name for the merged project
        output_name: String,
        /// Whether to archive (rename) the original files
        archive_originals: bool,
    },
    /// Append the survey of another `.stalx` into the OPEN project (#674), as
    /// one undo step recording only what it brought
    /// (`UndoData::AddedProjectContent`). Build with
    /// [`Command::add_project_file`].
    AddProjectFile {
        /// Read by the forward command only, and NEVER serialized: undo history
        /// rides to SpeleoDB in Full mode, so a local path must not enter it
        /// (the privacy fence on `AppState::is_undoable`). A reloaded entry
        /// carries an empty path that nothing reads - redo reinstalls the
        /// recorded content, it never re-reads the file.
        #[serde(skip)]
        path: PathBuf,
        /// The file's own name, no directory, sanitized: the history label.
        file_name: String,
    },
    /// 0.6.0's integrity Repair (drop dangling refs, re-mint duplicate UUIDs,
    /// re-cascade offsets), which recorded its own snapshot-pair undo entry; this
    /// variant only LABELLED that entry and is never run through `execute()`.
    /// Nothing records one on the station graph (the Repair and its
    /// `repair_project_integrity` command are gone: the open project always
    /// validates); the variant stays with the history kinds.
    RepairIntegrity,
    /// Per-project settings change (name + validation thresholds, #57). Like
    /// RepairIntegrity, applied via `update_project_settings` which records its
    /// own snapshot-pair undo entry; this variant only LABELS that entry and is
    /// never run through `execute()`.
    UpdateProjectSettings,
    /// Entrance elevation edit (#465). Like UpdateProjectSettings, applied via
    /// `set_surface_elevation` which records its own snapshot-pair undo entry;
    /// this variant only LABELS that entry and is never run through `execute()`.
    SetSurfaceElevation,
}

/// Coded-failure prefix for a mutation rejected because the open project is a
/// remote SpeleoDB project opened without a write lock (#191, D-B7). Mirrors the
/// `loading::PERMISSION_DENIED_CODE` string-prefix idiom: `CommandResult` has no
/// `code` field, so the code is prefixed onto the `error` string and the FE
/// (#204) pattern-matches `err.starts_with(EDIT_DISABLED_CODE)` to suppress the
/// toast. Deliberately NO `edit_enabled` query command here (that IPC is
/// #204/#209).
pub const EDIT_DISABLED_CODE: &str = "EDIT_DISABLED";

/// Coded-failure prefix for a mutation blocked by the lazy 20-min lock re-verify
/// (#202) because a definitive server answer showed the write lock is no longer
/// held by us. Same string-prefix idiom as [`EDIT_DISABLED_CODE`],
/// but distinct so the FE routes it to the divergence prompt (reconcile) instead of
/// the plain read-only notice. NOT a correctness guard - the release-time fence + a
/// 403 on push are - so a transient re-verify failure never emits this (it lets the
/// edit through and the fence catches any real conflict).
pub const EDIT_REVERIFY_DIVERGED_CODE: &str = "EDIT_REVERIFY_DIVERGED";

/// One line whose station numbering an operation reversed, together with the
/// shot count `N` that was IN FORCE at that reverse - the divisor the mirror
/// `i -> N - i` needs.
///
/// The count travels with the entry rather than being read off the refreshed
/// project because a multi-step `undo_to` can walk past a `CreateShot`: the
/// post-range count is then not the count the earlier steps mirrored against, and
/// a consumer that divided by it would land one station out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ReversedLine {
    pub line_id: u32,
    pub shot_count: u32,
}

pub use crate::models::{sanitize_display_text, ImportReceipt};

/// The most of a file-controlled name worth keeping in the receipt. A dialog title
/// line, not a path: longer than any real survey filename, shorter than anything that
/// can push the rest of the title off the screen.
///
/// `pub(crate)` so `command_import.rs` can sanitize `zero_datum_created` at the
/// point it is born (see there): the DMP wizard's `import_lines` IPC command
/// never calls `decorate_receipt` (it only overwrites `source_format`/
/// `file_name`/`lines_found` directly), so sanitizing solely in
/// `decorate_receipt` left that route's `zero_datum_created` - a raw
/// `ImportLineConfig::name`, i.e. file-controlled DMP line-label text -
/// unsanitized end to end.
pub(crate) const MAX_FILE_NAME_LEN: usize = 120;

/// Fill in the importer-specific fields of the base `ImportReceipt` that
/// `execute_import_lines` already attached (source/line counts, unit
/// conversion), and extend its warnings with the converter-phase warnings
/// collected while turning the parsed file into `ImportLineConfig`s.
///
/// No-op when `result` carries no receipt (a FAILED import - the empty-import
/// path deliberately carries one, see `ImportReceipt::empty`), so a call site
/// never has to special-case that path.
///
/// Shared with the SpeleoDB Ariane adoption (#411), which is an Ariane import with
/// no wizard in front of it and must produce the same receipt as one that has.
pub fn decorate_receipt(
    result: &mut CommandResult,
    source_format: &str,
    path: &std::path::Path,
    lines_found: u32,
    unit_conversion: Option<String>,
    converter_warnings: Vec<String>,
) {
    let Some(receipt) = result.import_receipt.as_mut() else {
        return;
    };
    receipt.source_format = source_format.to_string();
    // Sanitized and clamped, because this lands in the receipt dialog's TITLE and is
    // not always a name off this machine's disk: the SpeleoDB adoption passes the
    // entry name from inside a dump downloaded from a server, where the whole 64 KB
    // a zip name may hold - bidi overrides included - is the archive author's to
    // choose. A local path is guarded by the same line at no cost.
    receipt.file_name = path
        .file_name()
        .map(|n| sanitize_display_text(&n.to_string_lossy(), MAX_FILE_NAME_LEN))
        .unwrap_or_default();
    receipt.lines_found = lines_found;
    receipt.unit_conversion = unit_conversion;
    // Same treatment as `file_name` above, and for the same reason: this is the
    // IMPORTED LINE'S name (`ImportLineConfig::name`), which for every
    // importer traces straight back to file content - a `.dat`/`.srv`/`.dmp`/
    // `.tml` line or survey label - and it renders verbatim in the receipt
    // dialog (F12c). Unsanitized, a hostile file could smuggle a bidi override
    // or an unbounded string into that dialog the same way an unsanitized
    // `file_name` could.
    receipt.zero_datum_created = receipt
        .zero_datum_created
        .take()
        .map(|name| sanitize_display_text(&name, MAX_FILE_NAME_LEN));
    // Converter warnings go FIRST, ahead of the execute-phase ones. They are
    // whole-file statements - an unrecognized unit, a line dropped entirely -
    // and there is a handful of them at most, while the execute phase can emit
    // one per shot. Appending them meant `cap_warnings`' 50-entry limit dropped
    // the highest-signal warning first on exactly the noisy file that needs it.
    // Every importer routes through here, so the ordering is the same for
    // Ariane, Compass, Walls, GPX and DMP.
    if !converter_warnings.is_empty() {
        let execute_warnings = std::mem::replace(&mut receipt.warnings, converter_warnings);
        receipt.warnings.extend(execute_warnings);
    }
    receipt.cap_warnings();
}

/// Result of command execution
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct CommandResult {
    pub success: bool,
    pub warnings: Vec<ValidationWarning>,
    pub error: Option<String>,
    /// ID of the created line (for CreateLine command)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_id: Option<u32>,
    /// IDs of created lines (for Batch commands containing CreateLine);
    /// EMPTY, never absent, for every command that created none.
    ///
    /// Deliberately NOT `skip_serializing_if` (#441). ts-rs 7 can emit `field?:`
    /// only for an `Option<T>` - `optional` is rejected on any other type - so a
    /// skipped `Vec` generates as a REQUIRED `Array<number>` while the wire omits
    /// the key, and `tsc` is then structurally blind to every bare
    /// `result.line_ids.length`. That is what crashed the zero-line import
    /// receipt in #411.
    ///
    /// Absence and empty state the same fact here, so the honest fix is to always
    /// send the array rather than teach ~17 read sites a distinction that carries
    /// no information. The cost is one `"line_ids":[]` per command result -
    /// once per user action. Contrast [`crate::models::Station::closures_with`],
    /// where the identical skip is paid PER STATION on every `get_project_state`
    /// refresh and therefore stays, with `Option<Vec<_>>` carrying the optionality
    /// into the generated type instead.
    ///
    /// `default` is kept so a result serialized before this change still reads.
    #[serde(default)]
    pub line_ids: Vec<u32>,
    /// ID of the created shot (for CreateShot command)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shot_id: Option<u32>,
    /// Path the project was saved to (for SaveProject command)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_path: Option<String>,
    /// Set when this command TORE DOWN the open project's session - today only
    /// `delete_project`, and only when the `.stalx` it deleted was the file backing
    /// the open project (matched with `same_file`).
    ///
    /// The frontend has to be TOLD, because neither half of the obvious prediction
    /// holds:
    ///
    /// * `success` is not a precondition. The backend closes BEFORE handing the
    ///   file to the OS trash, and it must: SQLite holds the file open without
    ///   `FILE_SHARE_DELETE`, so on Windows the trash is denied while that handle
    ///   lives and a close-afterwards would never be reached. A trash that then
    ///   fails for an unrelated reason (no write access to the parent directory)
    ///   therefore returns FAILURE with the session already gone.
    /// * the deleted path is not what the backend matched. `same_file`
    ///   canonicalizes, so a symlink, a `..` segment or a Windows case/short-name
    ///   variant of the open project's path tears the session down while a `===` on
    ///   the raw strings says it did not.
    ///
    /// Reporting it here also replaces what the frontend used to do instead - call
    /// `get_project_state` afterwards and test it for null. That answers the same
    /// yes/no question by cloning the whole project and recomputing station
    /// coordinates, stats, penetration and frozen shots, which on the 75k-shot
    /// projects this app is built for made every delete-while-open needlessly slow.
    ///
    /// `Option<bool>`, only ever `Some(true)`, for the same wire contract as
    /// `line_id` / `shot_id` / `saved_path` above: `skip_serializing_if` keeps
    /// the key absent for every command that closed nothing, and the `Option` is
    /// what makes ts-rs emit `session_closed?: boolean` rather than a required
    /// field that would break every existing `CommandResult` literal on the
    /// frontend (see `reversed_lines` for the same reasoning).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_closed: Option<bool>,
    /// Set when this save wrote a DETACHED COPY instead of saving the project:
    /// an explicit Save-As destination on a SpeleoDB-managed project writes the
    /// `.stalx` without its `speleo_link` row and leaves the session on the
    /// managed file (see `save_project`). The frontend must be TOLD, because
    /// the two things it normally does on a successful save are both wrong
    /// here: `saved_path` would re-point `project.file_path` at a file this
    /// session does not have open, and clearing `isDirty` would claim the open
    /// project had been persisted when it was not. `saved_path` is deliberately
    /// left `None` for exactly that reason. Same wire contract as the optional
    /// fields above (`skip_serializing_if`, so ts-rs emits `unlinked_copy_path?:`
    /// and the key stays absent for every ordinary save).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unlinked_copy_path: Option<String>,
    /// The lines whose station NUMBERING this operation reversed (station `i`
    /// became station `N - i`), each carrying the shot count `N` in force at that
    /// reverse - for `ReverseLine`, for a `Batch` of them, and for an undo/redo
    /// of either (undoing a reverse re-reverses the numbering, so it reports the
    /// same lines).
    ///
    /// Every station keeps its world position, so this is not a geometry change
    /// the frontend can see by diffing coordinates: it exists so a positional
    /// station reference held on the frontend (a selection, a pinned plan point)
    /// can be mirrored EXACTLY rather than inferred by comparing station
    /// positions across the operation - an inference that misses a line which
    /// was reversed and moved in the same action.
    ///
    /// TWO SHAPES, and a consumer must not treat them alike:
    ///
    /// * From ONE command (`ReverseLine` or a `Batch`), this is a
    ///   PARITY-REDUCED set: [`Command::reversed_line_ids`] drops a line the
    ///   batch reversed an even number of times, because such a batch leaves the
    ///   numbering exactly as it found it and there is nothing to mirror. At most
    ///   one entry per line, and `shot_count` is unambiguous because a batch
    ///   cannot change the shot count of a SURVIVING line it reverses
    ///   (`is_batch_allowed` admits no shot delete, a batch that reverses a line
    ///   and creates shots on it is refused, and the `DeleteLine` it admits
    ///   removes the whole line, which is then dropped from this report).
    /// * From `undo_to` / `redo_to`, this is an ORDERED PER-STEP LOG: one entry
    ///   per reversing step, in the order the steps ran, repeats intact. It is
    ///   deliberately NOT parity-reduced, because `shot_count` can differ between
    ///   steps (a `CreateShot` undone between two reverses of one line). The
    ///   consumer must COMPOSE the entries into a single transform and apply that
    ///   once; replaying the mirror per entry is wrong.
    ///
    /// Composition is required because the FRONTEND's mirror is not an involution: it is
    /// `i -> N - i` CLAMPED into range (`utils/reverseAftermath`), and a clamp is lossy, so
    /// replaying it per entry does not undo itself. The counts can also differ between entries
    /// - a `CreateShot` undone between two reverses of one line changes `N` - which is
    /// exactly the case neither "cancel the repeat" nor "replay the mirror twice" gets right.
    ///
    /// The sibling `.plnx` needs none of this: its plans name a station by the shots it sits
    /// BETWEEN, so a reverse does not move them at all (see `state::dive_plan`).
    ///
    /// `skip_serializing_if` + `default`, so the key is simply absent for every
    /// command that reversed nothing and an older frontend is unaffected - and typed
    /// `Option` rather than `Vec` precisely so ts-rs emits it as `reversed_lines?:`
    /// instead of a required array. That absence IS the wire truth, and a required
    /// field would break every existing `CommandResult` literal on the frontend.
    /// `line_ids` above wears the same serde attributes minus the skip, because
    /// there the array is cheap enough to always send; the pairing rule is in #441.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub reversed_lines: Option<Vec<ReversedLine>>,
    /// Backend-authoritative summary of an import command's outcome (see
    /// [`ImportReceipt`]'s doc comment for why its warnings must stay separate
    /// from the field above). Same wire contract as `reversed_lines`:
    /// `skip_serializing_if` + `default` keeps the key absent for every
    /// non-import command.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub import_receipt: Option<ImportReceipt>,
    /// What handing back the open project's SpeleoDB write lock came to, for the
    /// commands that leave a project (`close_project`, and the lock settlement a
    /// project switch or a quit runs first). Absent when no release was attempted:
    /// a local project, no lock claim, or a lock deliberately kept (the
    /// un-uploaded-work veto, an earlier Keep the lock).
    ///
    /// Reported on the reply of the call that released, so the frontend decides
    /// on the outcome (go on, or ask "Couldn't hand back the lock") without a
    /// second round trip to find out what happened. Same wire contract as the
    /// optional fields above (`skip_serializing_if` + `default`).
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub lock_release: Option<LockReleaseOutcome>,
    /// With `lock_release: Failed`, when the release got no answer it could use
    /// because of a transport failure: why, as a typed cause. The frontend words
    /// "Couldn't hand back the lock" from it (`humanizeSpeleoError`'s line, which
    /// names the server and what to do) instead of showing `error`, whose raw
    /// diagnostic is for the log. Absent otherwise; same wire contract as the
    /// optional fields above.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub lock_release_transport: Option<crate::speleodb::TransportCause>,
    /// The Section a `create_cave_section` created (#327), so the frontend
    /// can select it. Same wire contract as the optional fields above.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub cave_section_id: Option<SectionId>,
    /// Set when this save wrote the new format for a project opened from a
    /// 0.6.0 (SQLite) file (demo issue I-5): `saved` over the file itself,
    /// its original kept in the backups folder; `saved_as_new_file` for a
    /// Save As elsewhere, the 0.6.0 file left as it was. The frontend turns
    /// the conversion banner's sentence on saving to say so, or, with no
    /// banner showing, confirms it with a toast. Same wire contract as the
    /// optional fields above.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub legacy_converted: Option<crate::core::state::ConversionFile>,
    /// Set when this save found that the SpeleoDB copy holds exactly the survey
    /// of its BASE revision again (an edit taken back, by hand or by Undo) and
    /// cleared its un-uploaded mark in the file it wrote (S2). The frontend's
    /// mirror of the mark (`hasUnpushedEdits`, which the exit prompt reads) is
    /// set on every edit and refreshed only from a status read, so it is told.
    /// `Option<bool>`, only ever `Some(true)`, for the same wire contract as
    /// the optional fields above.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub speleodb_unpushed_cleared: Option<bool>,
    /// What the command did to station identities on its own (plan
    /// 2026-11-23, RS 7 "Notices"): the stations rule L gave a letter, the
    /// archived stations it brought back because a junction lost its own
    /// lines, and the loop closures whose hidden end shows its own name
    /// again. The frontend raises one notice per action from it. Absent when
    /// the command did none of these (the dialogs' own renames are the
    /// user's, not reported). Same wire contract as the optional fields
    /// above.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub identities: Option<crate::models::IdentityNotice>,
    /// Set when the command succeeded without changing the open project (e.g.,
    /// reapplying an unchanged colour, unchanged settings, empty import, or
    /// renaming a closed file), so the frontend skips dirty/autosave/refresh.
    ///
    /// `Option<bool>`, only ever `Some(true)`, so `skip_serializing_if` keeps
    /// the key absent on real edits and ts-rs emits `no_change?: boolean`.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub no_change: Option<bool>,
}

/// What one holder-checked release of the open project's lock came to (see
/// [`CommandResult::lock_release`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum LockReleaseOutcome {
    /// SpeleoDB named this account as the holder, and confirmed the release.
    Released,
    /// SpeleoDB named another account, or nobody: there was nothing of ours to
    /// hand back, so nothing was sent.
    NotHeld,
    /// The release failed or its outcome is unknown: the holder could not be
    /// read, the release POST failed or its reply was lost, SpeleoDB still names
    /// this account after the release, or the release could not be attempted
    /// (no usable credential, an unreadable session). The lock may still be ours:
    /// the claim is kept, unbound, so editing is paused and nothing was closed.
    Failed,
}

/// Validation warning from command execution
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ValidationWarning {
    pub code: String,
    pub message: String,
    pub severity: WarningSeverity,
    /// `message` as prose parts (RS-PROSE, `models::prose`): the same words,
    /// each shot, station or line the message names as a part the frontend
    /// draws as a pill (the removed-closure toast, the create-time shot
    /// warnings). `prose::plain` of the parts is `message`, byte for byte.
    /// Absent when the message names nothing. A name worded before the edit
    /// carries no `slot` (the slot may name another station after it); one
    /// worded after it may (a session handle, never persisted). Plain-text
    /// sinks (logs, the catch-all) read `message`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parts: Option<Vec<crate::models::ProsePart>>,
}

impl ValidationWarning {
    /// A warning whose message names nothing.
    pub fn plain(code: &str, message: String, severity: WarningSeverity) -> Self {
        Self {
            code: code.to_string(),
            message,
            severity,
            parts: None,
        }
    }

    /// A warning worded with marked names (`prose::mark`): split at this
    /// boundary into its plain message and its parts, so the marked string
    /// never leaves the backend.
    pub fn marked(code: &str, marked: &str, severity: WarningSeverity) -> Self {
        let (message, parts) = crate::models::prose::split(marked);
        Self {
            code: code.to_string(),
            message,
            severity,
            parts: crate::models::prose::named(parts),
        }
    }

    /// [`Self::marked`] for a message worded before the edit it reports:
    /// its parts lose their slots, which may name other stations after it.
    pub fn marked_before_edit(code: &str, marked: &str, severity: WarningSeverity) -> Self {
        let warning = Self::marked(code, marked, severity);
        Self {
            parts: warning.parts.map(crate::models::prose::without_slots),
            ..warning
        }
    }
}

pub use crate::models::warning::WarningSeverity;

impl CommandResult {
    pub fn success() -> Self {
        Self {
            success: true,
            warnings: Vec::new(),
            error: None,
            line_id: None,
            line_ids: Vec::new(),
            shot_id: None,
            saved_path: None,
            session_closed: None,
            unlinked_copy_path: None,
            reversed_lines: None,
            import_receipt: None,
            lock_release: None,
            lock_release_transport: None,
            cave_section_id: None,
            legacy_converted: None,
            speleodb_unpushed_cleared: None,
            identities: None,
            no_change: None,
        }
    }

    pub fn failure(error: String) -> Self {
        Self {
            success: false,
            warnings: Vec::new(),
            error: Some(error),
            line_id: None,
            line_ids: Vec::new(),
            shot_id: None,
            saved_path: None,
            session_closed: None,
            unlinked_copy_path: None,
            reversed_lines: None,
            import_receipt: None,
            lock_release: None,
            lock_release_transport: None,
            cave_section_id: None,
            legacy_converted: None,
            speleodb_unpushed_cleared: None,
            identities: None,
            no_change: None,
        }
    }

    /// Attach validation warnings to this result.
    pub fn with_warnings(mut self, warnings: Vec<ValidationWarning>) -> Self {
        self.warnings = warnings;
        self
    }

    /// Attach what the command did to identities on its own (RS 7
    /// "Notices"); an empty notice leaves the field absent.
    pub fn with_identities(mut self, notice: crate::models::IdentityNotice) -> Self {
        self.identities = (!notice.is_empty()).then_some(notice);
        self
    }

    /// Record that this command succeeded without changing the open project.
    /// `Some(false)` is never produced; use [`Self::with_changed`] when the
    /// verdict is a boolean.
    #[must_use]
    pub fn with_no_change(mut self) -> Self {
        self.no_change = Some(true);
        self
    }

    /// Keep `no_change` absent when `changed` is `true`, or stamp `Some(true)`
    /// when `changed` is `false`.
    #[must_use]
    pub fn with_changed(self, changed: bool) -> Self {
        if changed {
            self
        } else {
            self.with_no_change()
        }
    }

    /// Attach a created line ID to this result.
    pub fn with_line_id(mut self, line_id: u32) -> Self {
        self.line_id = Some(line_id);
        self
    }

    /// Attach multiple line IDs to this result (for batch operations).
    pub fn with_line_ids(mut self, line_ids: Vec<u32>) -> Self {
        self.line_ids = line_ids;
        self
    }

    /// Attach the id of the Section a command created.
    #[must_use]
    pub fn with_cave_section_id(mut self, section_id: SectionId) -> Self {
        self.cave_section_id = Some(section_id);
        self
    }

    /// Attach a created shot ID to this result.
    pub fn with_shot_id(mut self, shot_id: u32) -> Self {
        self.shot_id = Some(shot_id);
        self
    }

    /// Attach the saved file path to this result.
    pub fn with_path(mut self, path: String) -> Self {
        self.saved_path = Some(path);
        self
    }

    /// Record whether this command tore the open project's session down.
    ///
    /// Takes the verdict rather than asserting it so both of `delete_project`'s
    /// return paths - the success one AND the early failure after a denied trash,
    /// which is the one the frontend most needs the bit on - can carry it from the
    /// same variable and neither can forget it. A `false` deliberately leaves the
    /// field `None` so the key stays off the wire for every command that closed
    /// nothing (see the field's doc comment); `Some(false)` is never produced.
    pub fn with_session_closed(mut self, closed: bool) -> Self {
        if closed {
            self.session_closed = Some(true);
        }
        self
    }

    /// Record that this save wrote a detached (unlinked) copy at `path` rather
    /// than saving the open project (see the field's doc comment).
    pub fn with_unlinked_copy_path(mut self, path: String) -> Self {
        self.unlinked_copy_path = Some(path);
        self
    }

    /// Attach the lines whose station numbering this operation reversed.
    pub fn with_reversed_lines(mut self, lines: Vec<ReversedLine>) -> Self {
        self.reversed_lines = Some(lines);
        self
    }

    /// Attach an import receipt to this result.
    pub fn with_import_receipt(mut self, receipt: ImportReceipt) -> Self {
        self.import_receipt = Some(receipt);
        self
    }

    /// Attach what handing back the open project's lock came to (see
    /// [`CommandResult::lock_release`]); `None` leaves the key off the wire.
    #[must_use]
    pub fn with_lock_release(mut self, outcome: Option<LockReleaseOutcome>) -> Self {
        self.lock_release = outcome;
        self
    }

    /// Attach the transport cause of a failed lock release (see
    /// [`CommandResult::lock_release_transport`]); `None` leaves the key off.
    #[must_use]
    pub fn with_lock_release_transport(
        mut self,
        cause: Option<crate::speleodb::TransportCause>,
    ) -> Self {
        self.lock_release_transport = cause;
        self
    }

    /// Attach a single warning message to this result.
    pub fn with_warning(mut self, message: &str) -> Self {
        self.warnings.push(ValidationWarning::plain(
            "SYSTEM",
            message.to_string(),
            WarningSeverity::Warning,
        ));
        self
    }
}

impl Command {
    /// Whether this command can change measured survey geometry.
    ///
    /// This classification belongs to the command rather than to any one executor:
    /// geometry reconciliation, cache invalidation, and other consumers must agree on
    /// the same exhaustive answer. `UpdateShot` is instance-aware because the variant
    /// carries both measurements and metadata, and a batch inherits the union of its
    /// members.
    #[must_use]
    pub fn affects_geometry(&self) -> bool {
        match self {
            Command::CreateProject { .. }
            | Command::OpenProject { .. }
            | Command::SaveProject { .. }
            | Command::CloseProject
            | Command::UpdateLineMetadata { .. }
            | Command::SetShotKind { .. }
            // Who surveyed a shot and when moves no station.
            | Command::EditShotCredit { .. }
            | Command::SetStationComment { .. }
            | Command::SetStationName { .. }
            | Command::MoveComment { .. }
            | Command::RepairIntegrity
            | Command::UpdateProjectSettings
            // Import-dedup bookkeeping is a set of hashes; it moves no station.
            | Command::UntrackImport { .. }
            // Grouping lines into Sections, and their names and colours.
            | Command::CreateCaveSection { .. }
            | Command::UpdateCaveSection { .. }
            | Command::DeleteCaveSection { .. }
            | Command::MoveLinesToCaveSection { .. }
            | Command::ApplyCaveSectionColor { .. }
            | Command::SetSurfaceElevation => false,
            Command::UpdateShot { updates, .. } => updates.touches_geometry(),
            Command::Batch { commands, .. } => commands.iter().any(Command::affects_geometry),
            Command::CreateLine { .. }
            | Command::DeleteLine { .. }
            | Command::ReverseLine { .. }
            | Command::CreateShot { .. }
            | Command::DeleteShot { .. }
            | Command::MergeStations { .. }
            | Command::UnmergeStations { .. }
            | Command::UnmergeStationPair { .. }
            | Command::CreateLoopClosure { .. }
            | Command::RemoveLoopClosure { .. }
            | Command::SetZeroDatum { .. }
            | Command::RemoveZeroDatum { .. }
            | Command::MoveLine { .. }
            | Command::MoveSegment { .. }
            | Command::MoveStation { .. }
            | Command::MergeProjects { .. }
            | Command::AddProjectFile { .. } => true,
        }
    }

    /// Whether this command can leave a station or a line without its
    /// identity: create, delete, renumber or re-key stations, or store a line
    /// name the station-identity epilogue would have to seed or de-duplicate.
    ///
    /// `false` is the fast path of that epilogue
    /// (`AppState::settle_station_identities` in `execute()` and a batch's
    /// after-snapshot): every command here leaves the stations, their keys and
    /// the line list as they were, and the two that store a name validate it
    /// first (`SetStationName`, a rename through `UpdateLineMetadata`), so a
    /// settled project stays settled and the whole-project pass is skipped.
    /// Exhaustive on purpose, like [`Self::affects_geometry`]: a new command
    /// must be classified, and `true` is the safe answer.
    #[must_use]
    pub fn can_change_station_identity(&self) -> bool {
        match self {
            Command::UpdateLineMetadata { .. }
            | Command::UpdateShot { .. }
            | Command::SetShotKind { .. }
            | Command::EditShotCredit { .. }
            | Command::SetStationComment { .. }
            | Command::SetStationName { .. }
            | Command::MoveComment { .. }
            | Command::MergeStations { .. }
            | Command::UnmergeStations { .. }
            | Command::UnmergeStationPair { .. }
            | Command::CreateLoopClosure { .. }
            | Command::RemoveLoopClosure { .. }
            | Command::SetZeroDatum { .. }
            | Command::RemoveZeroDatum { .. }
            | Command::MoveLine { .. }
            | Command::MoveSegment { .. }
            | Command::MoveStation { .. }
            | Command::UntrackImport { .. }
            | Command::UpdateProjectSettings
            | Command::SetSurfaceElevation
            | Command::CreateCaveSection { .. }
            | Command::UpdateCaveSection { .. }
            | Command::DeleteCaveSection { .. }
            | Command::MoveLinesToCaveSection { .. }
            | Command::ApplyCaveSectionColor { .. } => false,
            Command::Batch { commands, .. } => {
                commands.iter().any(Command::can_change_station_identity)
            }
            Command::CreateProject { .. }
            | Command::OpenProject { .. }
            | Command::SaveProject { .. }
            | Command::CloseProject
            | Command::CreateLine { .. }
            | Command::DeleteLine { .. }
            | Command::ReverseLine { .. }
            | Command::CreateShot { .. }
            | Command::DeleteShot { .. }
            | Command::MergeProjects { .. }
            | Command::AddProjectFile { .. }
            | Command::RepairIntegrity => true,
        }
    }

    /// The `AddProjectFile` command for `path`, its label taken from the file
    /// name alone (sanitized and clamped like a receipt's `file_name`).
    pub fn add_project_file(path: PathBuf) -> Self {
        let file_name = path
            .file_name()
            .map(|n| sanitize_display_text(&n.to_string_lossy(), MAX_FILE_NAME_LEN))
            .unwrap_or_default();
        Command::AddProjectFile { path, file_name }
    }

    /// Reduce a reverse log to its NET effect: keep an id only when it occurs an
    /// ODD number of times, in first-occurrence order.
    ///
    /// Parity is associative and commutative, so reducing sub-lists and then the
    /// concatenation gives the same answer as reducing once - nested batches are
    /// safe. Within a batch the shot count `N` of a SURVIVING line it reverses
    /// cannot change (`is_batch_allowed` admits no `DeleteShot`, a `CreateShot`
    /// on a line the same batch reverses is refused; `merge_stations`
    /// only records relations and `move_segment` only offsets; the `DeleteLine`
    /// it admits takes the whole line, and `settle_reversed_lines` drops a
    /// line that is gone), so a line reversed
    /// twice is not renumbered AT ALL: it must be neither reported nor fixed up.
    /// Reporting it would be actively wrong, because the two fix-ups
    /// `settle_reversed_lines` runs are applied once per list entry against one
    /// final project state, and neither is an involution there - a repeated id
    /// walks every saved `.plnx` key two stations along a numbering that never
    /// moved.
    fn net_reversed(ids: Vec<LineId>) -> Vec<LineId> {
        let mut counts: HashMap<LineId, usize> = HashMap::new();
        for id in &ids {
            *counts.entry(*id).or_insert(0) += 1;
        }
        let mut net: Vec<LineId> = Vec::new();
        for id in ids {
            if counts.get(&id).is_some_and(|n| n % 2 == 1) && !net.contains(&id) {
                net.push(id);
            }
        }
        net
    }

    /// The lines whose station numbering this command reverses, in command
    /// order, `Batch` included (reversing a multi-selection is one batched user
    /// action) and PARITY-REDUCED there via [`Self::net_reversed`].
    ///
    /// Read declaratively off the command rather than inferred afterwards from
    /// moved stations: a reverse keeps every station's world position, so there
    /// is nothing in the geometry to diff, and a line that was reversed AND
    /// moved in the same action defeats a position-based heuristic outright.
    /// Undo/redo of a snapshot pair reuses this on the stored command - undoing a
    /// reverse re-reverses the numbering, so the same lines apply.
    ///
    /// The reduction belongs HERE, at the producer, and not in `undo_to`/`redo_to`:
    /// those aggregate ACROSS commands, where the shot count can differ between
    /// steps, so their per-step entries must stay intact.
    pub fn reversed_line_ids(&self) -> Vec<LineId> {
        match self {
            Command::ReverseLine { line_id, .. } => vec![*line_id],
            Command::Batch { commands, .. } => Self::net_reversed(
                commands
                    .iter()
                    .flat_map(Command::reversed_line_ids)
                    .collect(),
            ),
            _ => Vec::new(),
        }
    }

    /// A description of this command from its fields alone, for logs and as
    /// the fallback of the history label. It can name lines, stations, shots
    /// and closures by their internal handles (`line 3`, `1:0`, `#7`), so
    /// text the user reads goes through `history_names::describe` (with the
    /// names resolved against the project; `AppState::command_label` for a
    /// refusal) instead, which falls back here only for commands whose
    /// description holds no such handle.
    pub fn description(&self) -> String {
        match self {
            Command::CreateProject { name, .. } => format!("Create project '{name}'"),
            Command::OpenProject { path } => {
                format!("Open project '{}'", path.display())
            }
            Command::SaveProject { path } => match path {
                Some(p) => format!("Save project to '{}'", p.display()),
                None => "Save project".to_string(),
            },
            Command::CloseProject => "Close project".to_string(),
            Command::CreateLine { name, .. } => {
                format!("Create line \"{}\"", name.as_deref().unwrap_or("unnamed"))
            }
            Command::DeleteLine { line_id } => {
                format!("Delete line {line_id}")
            }
            Command::UpdateLineMetadata { line_id, .. } => {
                format!("Update line {line_id} metadata")
            }
            Command::ReverseLine { line_id, .. } => {
                format!("Reverse line {line_id}")
            }
            Command::CreateShot { line_id, .. } => {
                format!("Create shot in line {line_id}")
            }
            Command::UpdateShot {
                line_id, shot_id, ..
            } => format!(
                "Update shot {}:{}",
                line_id,
                shot_display_position(*shot_id, *line_id)
            ),
            Command::DeleteShot { line_id, shot_id } => format!(
                "Delete shot {}:{}",
                line_id,
                shot_display_position(*shot_id, *line_id)
            ),
            Command::SetShotKind {
                line_id,
                shot_id,
                kind,
            } => {
                let pos = shot_display_position(*shot_id, *line_id);
                match kind {
                    ShotKind::Normal => format!("Mark shot {line_id}:{pos} as permanent"),
                    ShotKind::Jump => format!("Mark shot {line_id}:{pos} as jump"),
                    ShotKind::Reference => format!("Mark shot {line_id}:{pos} as reference"),
                }
            }
            Command::EditShotCredit { targets, edit } => match targets {
                CreditTargets::Line { line_id } => {
                    format!("{} in line {line_id}", edit.label())
                }
                CreditTargets::Shots { shots } => {
                    let n = shots.len();
                    format!(
                        "{} ({n} shot{})",
                        edit.label(),
                        if n == 1 { "" } else { "s" }
                    )
                }
            },
            Command::MergeStations {
                station_a,
                station_b,
                ..
            } => format!("Merge stations {station_a} and {station_b}"),
            Command::UnmergeStations { station_ref, .. } => {
                format!("Detach line at {station_ref} from its station")
            }
            Command::UnmergeStationPair {
                station_a,
                station_b,
                ..
            } => {
                format!("Detach line at {station_b} from station {station_a}")
            }
            Command::CreateLoopClosure {
                station_a,
                station_b,
                ..
            } => format!("Create loop closure between {station_a} and {station_b}"),
            Command::RemoveLoopClosure { closure_id, .. } => {
                format!("Remove loop closure #{closure_id}")
            }
            Command::SetZeroDatum { station_ref, .. } => {
                format!("Set zero datum at {station_ref}")
            }
            Command::RemoveZeroDatum { station_ref } => {
                format!("Remove zero datum from {station_ref}")
            }
            Command::SetStationComment {
                station_ref,
                comment,
            } => {
                if comment.is_some() {
                    format!("Set comment on station {station_ref}")
                } else {
                    format!("Remove comment from station {station_ref}")
                }
            }
            Command::SetStationName { station_ref, name } => {
                format!("Rename station {station_ref} to \"{name}\"")
            }
            Command::MoveLine { line_id, .. } => {
                format!("Move line {line_id}")
            }
            Command::MoveSegment { line_id, .. } => {
                format!("Move segment (line {line_id})")
            }
            Command::MoveStation { station_ref, .. } => {
                format!("Move station {station_ref}")
            }
            Command::MoveComment {
                source,
                target,
                swap,
            } => {
                if *swap {
                    format!("Swap comments between {source} and {target}")
                } else {
                    format!("Move comment from {source} to {target}")
                }
            }
            Command::Batch { commands, label } => label
                .clone()
                .unwrap_or_else(|| format!("Batch of {} commands", commands.len())),
            Command::MergeProjects {
                source_paths,
                output_name,
                ..
            } => {
                format!(
                    "Merge {} projects into '{}'",
                    source_paths.len(),
                    output_name
                )
            }
            Command::AddProjectFile { file_name, .. } => {
                format!("Add '{file_name}' to project")
            }
            Command::UntrackImport { line_hashes, .. } => {
                format!("Forget {} imported lines", line_hashes.len())
            }
            // The entry-level label (`history_cave_section`) names the Section
            // from the undo record; these are what a bare command can say.
            Command::CreateCaveSection { name, .. } => {
                format!("Create section \"{}\"", name.trim())
            }
            Command::UpdateCaveSection { name, color, .. } => match (name, color) {
                (Some(name), _) => format!("Rename section to \"{}\"", name.trim()),
                (None, Some(_)) => "Change section colour".to_string(),
                (None, None) => "Update section".to_string(),
            },
            Command::DeleteCaveSection { .. } => "Delete section".to_string(),
            Command::MoveLinesToCaveSection {
                line_ids,
                section_id,
            } => {
                let lines = lines_label(line_ids.len());
                if section_id.is_some() {
                    format!("Move {lines} to a section")
                } else {
                    format!("Remove {lines} from their section")
                }
            }
            Command::ApplyCaveSectionColor { .. } => {
                "Apply section colour to its lines".to_string()
            }
            Command::RepairIntegrity => "Repair integrity".to_string(),
            Command::UpdateProjectSettings => "Update Local settings".to_string(),
            Command::SetSurfaceElevation => "Set entrance elevation".to_string(),
        }
    }
}

/// `1 line`, `3 lines`: the count in a Section command's label.
pub(crate) fn lines_label(count: usize) -> String {
    if count == 1 {
        "1 line".to_string()
    } else {
        format!("{count} lines")
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::models::{
        ClosureStrategy, Coordinates, GpsCoordinates, LineUpdates, ShotData, ShotUpdates,
        StationRef,
    };
    use chrono::NaiveDate;

    /// Pins the `Command` variant SET, so removing one cannot pass silently.
    ///
    /// `Command` is `#[serde(tag = "type")]` with no catch-all, so a persisted
    /// undo entry naming a deleted variant stops deserializing - and
    /// `UndoStack::load_from_persisted_with_timestamps` then drops the WHOLE
    /// history (a compact entry is relative to the one above it, so a history
    /// with a hole would undo onto the wrong project), showing the
    /// "could not be read" banner. A removal therefore costs every user's
    /// history on their next open; it must be deliberate, with a schema
    /// migration that drops the history explicitly, as v15 did for
    /// `ApplyCollabChanges` and v11->v12 and v12->v13 before it.
    ///
    /// Its sibling `legacy_set_shot_reference_undo_entries_still_deserialize`
    /// covers the other half of this hazard - a RENAMED tag, which can be kept
    /// loadable with `#[serde(alias = ...)]`. A removal cannot.
    ///
    /// If this fires because you removed a variant: either keep its tag
    /// deserializable, or bump `SCHEMA_VERSION` and drop the persisted history in
    /// the new migration step. If you added one, just update the count.
    #[test]
    fn command_variant_set_is_pinned_so_a_removal_cannot_pass_silently() {
        let manifest_dir = env!("CARGO_MANIFEST_DIR");
        let path = format!("{manifest_dir}/src/core/command.rs");
        let src =
            std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("Failed to read {path}: {e}"));

        let start = src
            .find("pub enum Command {")
            .expect("pub enum Command not found");
        let end = src[start..]
            .find("\n}\n")
            .expect("end of `enum Command` not found");

        // Variants sit at exactly four-space indent. Fields and attributes are
        // deeper, and doc comments start with `/`, so an uppercase first char at
        // that indent identifies a variant.
        let variants: Vec<&str> = src[start..start + end]
            .lines()
            .filter_map(|src_line| {
                let rest = src_line.strip_prefix("    ")?;
                if rest.starts_with(' ') || !rest.starts_with(char::is_uppercase) {
                    return None;
                }
                rest.split(|c: char| !c.is_alphanumeric()).next()
            })
            .filter(|v| !v.is_empty())
            .collect();

        assert_eq!(
            variants.len(),
            38,
            "Command's variant set changed. A removal leaves persisted undo \
             history unloadable at that entry and holed either side of it - keep \
             the tag deserializable, or bump SCHEMA_VERSION and call \
             drop_legacy_undo_history in the new migration step. Saw: {variants:?}"
        );
    }

    #[test]
    fn geometry_classification_enumerates_every_command_variant() {
        let station_a = StationRef::new(1, 0);
        let station_b = StationRef::new(1, 1);
        let geometry_update = ShotUpdates {
            length: Some(4.0),
            ..Default::default()
        };
        let cases = vec![
            (
                Command::CreateProject {
                    name: String::new(),
                    location: None,
                },
                false,
            ),
            (
                Command::OpenProject {
                    path: PathBuf::new(),
                },
                false,
            ),
            (Command::SaveProject { path: None }, false),
            (Command::CloseProject, false),
            (
                Command::CreateLine {
                    name: None,
                    surveyor: None,
                    date: None,
                    color: String::new(),
                    direction: None,
                    shots: Vec::new(),
                    cave_section_id: None,
                    placement: None,
                },
                true,
            ),
            (Command::DeleteLine { line_id: 1 }, true),
            (
                Command::UpdateLineMetadata {
                    line_id: 1,
                    updates: LineUpdates::default(),
                },
                false,
            ),
            (
                Command::ReverseLine {
                    line_id: 1,
                    swap_left_right: false,
                },
                true,
            ),
            (
                Command::CreateShot {
                    line_id: 1,
                    shot: ShotData::default(),
                    after_shot_id: None,
                    before_shot_id: None,
                },
                true,
            ),
            (
                Command::UpdateShot {
                    line_id: 1,
                    shot_id: 1,
                    updates: geometry_update,
                },
                true,
            ),
            (
                Command::DeleteShot {
                    line_id: 1,
                    shot_id: 1,
                },
                true,
            ),
            (
                Command::SetShotKind {
                    line_id: 1,
                    shot_id: 1,
                    kind: ShotKind::Jump,
                },
                false,
            ),
            (
                Command::MergeStations {
                    station_a,
                    station_b,
                    keep: None,
                    renames: None,
                },
                true,
            ),
            (
                Command::UnmergeStations {
                    station_ref: station_a,
                    renames: None,
                    rest_keep: None,
                },
                true,
            ),
            (
                Command::UnmergeStationPair {
                    station_a,
                    station_b,
                    renames: None,
                    rest_keep: None,
                },
                true,
            ),
            (
                Command::CreateLoopClosure {
                    station_a,
                    station_b,
                    closure_strategy: ClosureStrategy::ProportionalByLength,
                    keep: None,
                    renames: None,
                },
                true,
            ),
            (
                Command::RemoveLoopClosure {
                    closure_id: 1,
                    renames: None,
                },
                true,
            ),
            (
                Command::SetZeroDatum {
                    station_ref: station_a,
                    coordinates: GpsCoordinates::new(1.0, 2.0, 3.0).unwrap(),
                    accuracy_m: None,
                    entrance: None,
                },
                true,
            ),
            (
                Command::RemoveZeroDatum {
                    station_ref: station_a,
                },
                true,
            ),
            (
                Command::SetStationComment {
                    station_ref: station_a,
                    comment: None,
                },
                false,
            ),
            (
                Command::SetStationName {
                    station_ref: station_a,
                    name: "4a".to_string(),
                },
                false,
            ),
            (
                Command::MoveLine {
                    line_id: 1,
                    offset: Coordinates::default(),
                },
                true,
            ),
            (
                Command::MoveSegment {
                    line_id: 1,
                    offset: Coordinates::default(),
                },
                true,
            ),
            (
                Command::MoveStation {
                    station_ref: station_a,
                    offset: Coordinates::default(),
                },
                true,
            ),
            (
                Command::MoveComment {
                    source: CommentHolder::Station {
                        station_ref: station_a,
                    },
                    target: CommentHolder::Station {
                        station_ref: station_b,
                    },
                    swap: false,
                },
                false,
            ),
            (
                Command::Batch {
                    commands: vec![Command::CloseProject],
                    label: None,
                },
                false,
            ),
            (
                Command::MergeProjects {
                    source_paths: Vec::new(),
                    output_path: PathBuf::new(),
                    output_name: String::new(),
                    archive_originals: false,
                },
                true,
            ),
            (Command::RepairIntegrity, false),
            (Command::UpdateProjectSettings, false),
            (Command::SetSurfaceElevation, false),
            (
                Command::UntrackImport {
                    file_hashes: Vec::new(),
                    line_hashes: Vec::new(),
                },
                false,
            ),
            (
                Command::CreateCaveSection {
                    name: "S".to_string(),
                    color: "#123456".to_string(),
                    line_ids: vec![1],
                },
                false,
            ),
            (
                Command::UpdateCaveSection {
                    section_id: 0,
                    name: None,
                    color: None,
                },
                false,
            ),
            (Command::DeleteCaveSection { section_id: 0 }, false),
            (
                Command::MoveLinesToCaveSection {
                    line_ids: vec![1],
                    section_id: None,
                },
                false,
            ),
            (Command::ApplyCaveSectionColor { section_id: 0 }, false),
        ];

        assert_eq!(
            cases.len(),
            36,
            "add every new Command variant to this table"
        );
        for (command, expected) in cases {
            assert_eq!(command.affects_geometry(), expected, "{command:?}");
        }

        let metadata_update = Command::UpdateShot {
            line_id: 1,
            shot_id: 1,
            updates: ShotUpdates {
                comment: Some(Some("metadata".to_owned())),
                ..Default::default()
            },
        };
        assert!(!metadata_update.affects_geometry());
        assert!(Command::Batch {
            commands: vec![metadata_update, Command::DeleteLine { line_id: 1 }],
            label: None,
        }
        .affects_geometry());
    }

    #[test]
    fn legacy_set_shot_reference_undo_entries_still_deserialize() {
        // Pre-#27 persisted undo history is JSON-tagged `set_shot_reference`
        // with an `is_reference` bool. It must still load, otherwise upgrading
        // would silently throw away the user's undo stack. Read the way the
        // undo store reads it, through the on-disk vocabulary (`disk_names`).
        let from_disk =
            |json: &str| -> Command { crate::models::disk_names::from_disk_str(json).unwrap() };
        let legacy =
            r#"{"type":"set_shot_reference","section_id":1,"shot_id":2,"is_reference":true}"#;
        let parsed = from_disk(legacy);
        // q2: a legacy virtual shot reads as a Jump, and the ids survive.
        assert!(
            matches!(
                parsed,
                Command::SetShotKind {
                    line_id: 1,
                    shot_id: 2,
                    kind: ShotKind::Jump,
                }
            ),
            "legacy set_shot_reference must map onto SetShotKind: {parsed:?}"
        );

        // The false case, which is what an old inverse command carried.
        let legacy_false =
            r#"{"type":"set_shot_reference","section_id":1,"shot_id":2,"is_reference":false}"#;
        let parsed = from_disk(legacy_false);
        assert!(matches!(
            parsed,
            Command::SetShotKind {
                kind: ShotKind::Normal,
                ..
            }
        ));

        // And the even older `set_shot_virtual` tag.
        let ancient = r#"{"type":"set_shot_virtual","section_id":1,"shot_id":2,"is_virtual":true}"#;
        let parsed = from_disk(ancient);
        assert!(matches!(
            parsed,
            Command::SetShotKind {
                kind: ShotKind::Jump,
                ..
            }
        ));
    }
    use std::path::PathBuf;

    // Re-import CommentHolder so tests can use it without qualification
    use super::CommentHolder;

    #[test]
    fn command_result_builder_sets_fields() {
        let warning =
            ValidationWarning::plain("test", "warn".to_string(), WarningSeverity::Warning);

        let success = CommandResult::success();
        assert!(success.success);
        assert!(success.warnings.is_empty());
        assert!(success.error.is_none());
        assert!(success.line_id.is_none());
        assert!(success.line_ids.is_empty());
        assert!(success.shot_id.is_none());
        assert!(success.saved_path.is_none());
        assert!(success.unlinked_copy_path.is_none());

        let with_path = CommandResult::success().with_path("/tmp/test.stalx".to_string());
        assert!(with_path.success);
        assert_eq!(with_path.saved_path.as_deref(), Some("/tmp/test.stalx"));

        let with_copy =
            CommandResult::success().with_unlinked_copy_path("/tmp/copy.stalx".to_string());
        assert!(with_copy.success);
        assert_eq!(
            with_copy.unlinked_copy_path.as_deref(),
            Some("/tmp/copy.stalx")
        );
        assert!(
            with_copy.saved_path.is_none(),
            "a copy save must never also claim saved_path (the frontend re-points on it)"
        );

        let with_warnings = CommandResult::success().with_warnings(vec![warning.clone()]);
        assert!(with_warnings.success);
        assert_eq!(with_warnings.warnings.len(), 1);
        assert!(with_warnings.error.is_none());
        assert!(with_warnings.line_id.is_none());
        assert!(with_warnings.line_ids.is_empty());
        assert!(with_warnings.shot_id.is_none());

        let with_line = CommandResult::success().with_line_id(7);
        assert!(with_line.success);
        assert_eq!(with_line.line_id, Some(7));
        assert!(with_line.line_ids.is_empty());
        assert!(with_line.shot_id.is_none());

        let with_line_and_warnings = CommandResult::success()
            .with_line_id(8)
            .with_warnings(vec![warning.clone()]);
        assert!(with_line_and_warnings.success);
        assert_eq!(with_line_and_warnings.line_id, Some(8));
        assert_eq!(with_line_and_warnings.warnings.len(), 1);
        assert!(with_line_and_warnings.shot_id.is_none());

        let with_lines = CommandResult::success().with_line_ids(vec![1, 2, 3]);
        assert!(with_lines.success);
        assert!(with_lines.line_id.is_none());
        assert_eq!(with_lines.line_ids, vec![1, 2, 3]);
        assert!(with_lines.shot_id.is_none());

        let with_lines_and_warnings = CommandResult::success()
            .with_line_ids(vec![4, 5])
            .with_warnings(vec![warning.clone()]);
        assert!(with_lines_and_warnings.success);
        assert_eq!(with_lines_and_warnings.line_ids, vec![4, 5]);
        assert_eq!(with_lines_and_warnings.warnings.len(), 1);
        assert!(with_lines_and_warnings.shot_id.is_none());

        let with_shot = CommandResult::success().with_shot_id(42);
        assert!(with_shot.success);
        assert_eq!(with_shot.shot_id, Some(42));
        assert!(with_shot.line_id.is_none());
        assert!(with_shot.line_ids.is_empty());

        let with_shot_and_warnings = CommandResult::success()
            .with_shot_id(99)
            .with_warnings(vec![warning]);
        assert!(with_shot_and_warnings.success);
        assert_eq!(with_shot_and_warnings.shot_id, Some(99));
        assert_eq!(with_shot_and_warnings.warnings.len(), 1);

        let failure = CommandResult::failure("boom".to_string());
        assert!(!failure.success);
        assert!(failure.warnings.is_empty());
        assert_eq!(failure.error.as_deref(), Some("boom"));
        assert!(failure.line_id.is_none());
        assert!(failure.line_ids.is_empty());
        assert!(failure.shot_id.is_none());
    }

    /// #441: a field the TYPE says is always there must always be on the wire.
    ///
    /// ts-rs 7 can only emit `foo?:` for an `Option<T>` (`optional` is rejected on
    /// any other type), so `skip_serializing_if` on a `Vec` produces a REQUIRED
    /// `Array<_>` that the wire sometimes omits - and `tsc` cannot see a single
    /// bare `result.line_ids.length` after that. This test pins BOTH halves of
    /// the rule: the key is present iff the declaration lacks `?`.
    ///
    /// Turns red if `line_ids` regains `skip_serializing_if` (key vanishes from
    /// an empty result) or is retyped `Option<Vec<_>>` (declaration gains the `?`).
    #[test]
    fn omitted_fields_are_exactly_the_ones_declared_optional() {
        use ts_rs::TS;

        let empty = serde_json::to_value(CommandResult::success()).unwrap();
        let empty = empty.as_object().unwrap();

        assert_eq!(
            empty.get("line_ids"),
            Some(&serde_json::json!([])),
            "line_ids generates as a required Array<number>, so an empty result \
             must still carry the key (#441); got {empty:?}"
        );

        for absent in [
            "line_id",
            "shot_id",
            "saved_path",
            "session_closed",
            "unlinked_copy_path",
            "reversed_lines",
            "import_receipt",
            "no_change",
        ] {
            assert!(
                !empty.contains_key(absent),
                "`{absent}` is declared optional, so it must be ABSENT (not null) \
                 when unset; got {empty:?}"
            );
        }

        // The populated case must round-trip intact, not just be present: the
        // empty-case assertion above would still pass if the field serialized as
        // a constant `[]`.
        let populated = CommandResult::success().with_line_ids(vec![4, 7, 9]);
        let json = serde_json::to_string(&populated).unwrap();
        assert!(
            json.contains("\"line_ids\":[4,7,9]"),
            "created line ids must reach the wire verbatim: {json}"
        );
        let back: CommandResult = serde_json::from_str(&json).unwrap();
        assert_eq!(
            back.line_ids,
            vec![4, 7, 9],
            "line_ids must survive the round-trip"
        );

        let decl = CommandResult::decl();
        assert!(
            decl.contains("line_ids: Array<number>"),
            "line_ids must stay a required array to match the wire above: {decl}"
        );
        assert!(
            decl.contains("no_change?: boolean"),
            "no_change must generate as an optional boolean: {decl}"
        );
        let unchanged = CommandResult::success().with_no_change();
        let unchanged_json = serde_json::to_string(&unchanged).unwrap();
        assert!(
            unchanged_json.contains("\"no_change\":true"),
            "no_change: Some(true) must serialize on the wire: {unchanged_json}"
        );
        let back_unchanged: CommandResult = serde_json::from_str(&unchanged_json).unwrap();
        assert_eq!(back_unchanged.no_change, Some(true));
        assert_eq!(CommandResult::success().with_changed(true).no_change, None);
        assert_eq!(
            CommandResult::success().with_changed(false).no_change,
            Some(true)
        );
        assert!(
            decl.contains("reversed_lines?:"),
            "reversed_lines is omitted from the wire, so its declaration must \
             carry the `?`: {decl}"
        );
    }

    #[test]
    fn command_description_covers_all_variants() {
        let shot_data = ShotData {
            azimuth_in: 10.0,
            azimuth_out: 20.0,
            length: 3.0,
            depth_in: 1.0,
            depth_out: 2.0,
            ..Default::default()
        };
        let line_updates = LineUpdates {
            name: Some(Some("Updated".to_string())),
            ..Default::default()
        };
        let shot_updates = ShotUpdates {
            length: Some(4.0),
            ..Default::default()
        };
        let station_a = StationRef::new(1, 0);
        let station_b = StationRef::new(1, 1);
        let gps = GpsCoordinates::new(10.0, 20.0, 5.0).unwrap();

        let cases = vec![
            (
                Command::CreateProject {
                    name: "Alpha".to_string(),
                    location: None,
                },
                "Create project 'Alpha'",
            ),
            (
                Command::OpenProject {
                    path: PathBuf::from("alpha.stalx"),
                },
                "Open project 'alpha.stalx'",
            ),
            (Command::SaveProject { path: None }, "Save project"),
            (
                Command::SaveProject {
                    path: Some(PathBuf::from("alpha.stalx")),
                },
                "Save project to 'alpha.stalx'",
            ),
            (Command::CloseProject, "Close project"),
            (
                Command::CreateLine {
                    name: Some("Main".to_string()),
                    surveyor: None,
                    date: Some(NaiveDate::from_ymd_opt(2025, 1, 1).unwrap()),
                    color: "#fff".to_string(),
                    direction: Some(SurveyDirection::In),
                    shots: vec![shot_data.clone()],
                    cave_section_id: None,
                    placement: None,
                },
                "Create line \"Main\"",
            ),
            (Command::DeleteLine { line_id: 3 }, "Delete line 3"),
            (
                Command::UpdateLineMetadata {
                    line_id: 3,
                    updates: line_updates,
                },
                "Update line 3 metadata",
            ),
            (
                Command::CreateShot {
                    line_id: 4,
                    shot: shot_data,
                    after_shot_id: None,
                    before_shot_id: None,
                },
                "Create shot in line 4",
            ),
            (
                Command::UpdateShot {
                    line_id: 4,
                    shot_id: 2,
                    updates: shot_updates,
                },
                "Update shot 4:3",
            ),
            (
                Command::DeleteShot {
                    line_id: 4,
                    shot_id: 2,
                },
                "Delete shot 4:3",
            ),
            (
                Command::SetShotKind {
                    line_id: 4,
                    shot_id: 2,
                    kind: ShotKind::Reference,
                },
                "Mark shot 4:3 as reference",
            ),
            (
                Command::SetShotKind {
                    line_id: 4,
                    shot_id: 2,
                    kind: ShotKind::Jump,
                },
                "Mark shot 4:3 as jump",
            ),
            (
                Command::SetShotKind {
                    line_id: 4,
                    shot_id: 2,
                    kind: ShotKind::Normal,
                },
                "Mark shot 4:3 as permanent",
            ),
            (
                Command::MergeStations {
                    station_a,
                    station_b,
                    keep: None,
                    renames: None,
                },
                "Merge stations 1:0 and 1:1",
            ),
            (
                Command::CreateLoopClosure {
                    station_a,
                    station_b,
                    closure_strategy: ClosureStrategy::ProportionalByLength,
                    keep: None,
                    renames: None,
                },
                "Create loop closure between 1:0 and 1:1",
            ),
            (
                Command::UnmergeStations {
                    station_ref: station_a,
                    renames: None,
                    rest_keep: None,
                },
                "Detach line at 1:0 from its station",
            ),
            (
                Command::UnmergeStationPair {
                    station_a,
                    station_b,
                    renames: None,
                    rest_keep: None,
                },
                "Detach line at 1:1 from station 1:0",
            ),
            (
                Command::RemoveLoopClosure {
                    closure_id: 42,
                    renames: None,
                },
                "Remove loop closure #42",
            ),
            (
                Command::SetZeroDatum {
                    station_ref: station_b,
                    coordinates: gps,
                    accuracy_m: None,
                    entrance: None,
                },
                "Set zero datum at 1:1",
            ),
            (
                Command::RemoveZeroDatum {
                    station_ref: station_b,
                },
                "Remove zero datum from 1:1",
            ),
            (
                Command::MoveLine {
                    line_id: 2,
                    offset: Coordinates::new(1.0, 2.0, 3.0),
                },
                "Move line 2",
            ),
            (
                Command::MoveSegment {
                    line_id: 2,
                    offset: Coordinates::new(1.0, 2.0, 3.0),
                },
                "Move segment (line 2)",
            ),
            (
                Command::SetStationComment {
                    station_ref: station_a,
                    comment: Some("Test comment".to_string()),
                },
                "Set comment on station 1:0",
            ),
            (
                Command::SetStationComment {
                    station_ref: station_a,
                    comment: None,
                },
                "Remove comment from station 1:0",
            ),
            (
                Command::SetStationName {
                    station_ref: station_a,
                    name: "4a".to_string(),
                },
                "Rename station 1:0 to \"4a\"",
            ),
            (
                Command::MoveStation {
                    station_ref: station_a,
                    offset: Coordinates::new(1.0, 0.0, 0.0),
                },
                "Move station 1:0",
            ),
            (
                Command::MoveComment {
                    source: CommentHolder::Station {
                        station_ref: station_a,
                    },
                    target: CommentHolder::Shot {
                        line_id: 1,
                        shot_id: 0,
                    },
                    swap: false,
                },
                "Move comment from station 1:0 to shot 1:1",
            ),
            (
                Command::MoveComment {
                    source: CommentHolder::Station {
                        station_ref: station_a,
                    },
                    target: CommentHolder::Station {
                        station_ref: station_b,
                    },
                    swap: true,
                },
                "Swap comments between station 1:0 and station 1:1",
            ),
            (
                Command::Batch {
                    commands: vec![Command::CloseProject],
                    label: None,
                },
                "Batch of 1 commands",
            ),
            (
                Command::Batch {
                    commands: vec![Command::CloseProject],
                    label: Some("Split line \"Main\" at 5".to_string()),
                },
                "Split line \"Main\" at 5",
            ),
            (
                Command::MergeProjects {
                    source_paths: vec![PathBuf::from("a.stalx"), PathBuf::from("b.stalx")],
                    output_path: PathBuf::from("out.stalx"),
                    output_name: "Merged".to_string(),
                    archive_originals: false,
                },
                "Merge 2 projects into 'Merged'",
            ),
            (
                Command::CreateCaveSection {
                    name: " Upper level ".to_string(),
                    color: "#123456".to_string(),
                    line_ids: Vec::new(),
                },
                "Create section \"Upper level\"",
            ),
            (
                Command::UpdateCaveSection {
                    section_id: 3,
                    name: Some("Lower".to_string()),
                    color: None,
                },
                "Rename section to \"Lower\"",
            ),
            (
                Command::UpdateCaveSection {
                    section_id: 3,
                    name: None,
                    color: Some("#000000".to_string()),
                },
                "Change section colour",
            ),
            (
                Command::DeleteCaveSection { section_id: 3 },
                "Delete section",
            ),
            (
                Command::MoveLinesToCaveSection {
                    line_ids: vec![1, 2, 3],
                    section_id: Some(3),
                },
                "Move 3 lines to a section",
            ),
            (
                Command::MoveLinesToCaveSection {
                    line_ids: vec![1],
                    section_id: None,
                },
                "Remove 1 line from their section",
            ),
            (
                Command::ApplyCaveSectionColor { section_id: 3 },
                "Apply section colour to its lines",
            ),
            (Command::UpdateProjectSettings, "Update Local settings"),
        ];

        for (command, expected) in cases {
            assert_eq!(command.description(), expected);
        }
    }

    fn blank_receipt() -> ImportReceipt {
        ImportReceipt {
            source_format: String::new(),
            file_name: String::new(),
            lines_found: 0,
            lines_imported: 0,
            shot_count: 0,
            closures_requested: 0,
            closures_created: 0,
            unit_conversion: None,
            warnings: Vec::new(),
            info: Vec::new(),
            zero_datum_created: None,
            line_problems: None,
            gps_fixes_restored: None,
        }
    }

    /// `zero_datum_created` (F12c) traces to file content (an
    /// `ImportLineConfig::name`) exactly like `file_name` does, and renders
    /// verbatim in the receipt dialog - `decorate_receipt` must run it through
    /// the same `sanitize_display_text` guard: strip the bidi override so it
    /// cannot visually reorder the dialog line around it, and clamp to
    /// `MAX_FILE_NAME_LEN` so a hostile file can't inflate the IPC payload.
    #[test]
    fn decorate_receipt_sanitizes_and_clamps_zero_datum_created() {
        let poisoned = format!("A\u{202e}B{}", "x".repeat(10_000));
        let mut result = CommandResult::success().with_import_receipt(ImportReceipt {
            zero_datum_created: Some(poisoned),
            ..blank_receipt()
        });

        decorate_receipt(
            &mut result,
            "MNemo DMP",
            std::path::Path::new("/tmp/cave.dmp"),
            1,
            None,
            Vec::new(),
        );

        let receipt = result
            .import_receipt
            .expect("receipt must survive decoration");
        let name = receipt
            .zero_datum_created
            .expect("field must still be Some after sanitizing");
        assert!(
            !name.contains('\u{202e}'),
            "bidi override must be stripped: {name:?}"
        );
        assert_eq!(
            name.chars().count(),
            MAX_FILE_NAME_LEN,
            "must clamp to MAX_FILE_NAME_LEN chars, got {}",
            name.chars().count()
        );
    }

    /// A hostile/malformed import file can produce an unbounded number of
    /// warnings; `cap_warnings` must fold anything past the cap into one
    /// summary entry rather than shipping all of it back over IPC.
    #[test]
    fn cap_warnings_caps_a_huge_warning_count() {
        let mut receipt = blank_receipt();
        receipt.warnings = (0..10_000).map(|i| format!("warning {i}")).collect();
        receipt.cap_warnings();

        assert_eq!(receipt.warnings.len(), 51);
        for warning in &receipt.warnings[..50] {
            assert!(warning.chars().count() <= 300);
        }
        assert_eq!(receipt.warnings[50], "... and 9950 more warnings");
    }

    /// Each individual warning is clamped to 300 chars, truncating on a char
    /// boundary (never a raw byte slice) since a warning can embed arbitrary
    /// user-controlled text, including multi-byte characters.
    #[test]
    fn cap_warnings_clamps_an_overlong_warning_on_a_char_boundary() {
        let mut receipt = blank_receipt();
        // Multi-byte char (3 bytes each in UTF-8) so a byte-slice truncation
        // at 300 would panic; a char-boundary truncation must not.
        receipt.warnings = vec!["\u{2603}".repeat(500)];
        receipt.cap_warnings();

        assert_eq!(receipt.warnings.len(), 1);
        assert_eq!(receipt.warnings[0].chars().count(), 300);
    }

    /// #814: the per-line entries are bounded like the warnings - a hostile
    /// file can refuse one line per entry just as easily.
    #[test]
    fn cap_warnings_also_caps_line_problems() {
        let mut receipt = blank_receipt();
        receipt.line_problems = Some((0..60).map(|i| format!("line {i}")).collect());
        receipt.cap_warnings();
        let problems = receipt.line_problems.unwrap();
        assert_eq!(problems.len(), 51);
        assert_eq!(problems[50], "... and 10 more lines");
    }

    #[test]
    fn cap_warnings_is_a_no_op_under_the_cap() {
        let mut receipt = blank_receipt();
        receipt.warnings = vec!["short warning".to_string()];
        receipt.cap_warnings();

        assert_eq!(receipt.warnings, vec!["short warning".to_string()]);
    }

    #[test]
    fn cap_warnings_preserves_overflow_total_across_double_cap_and_sanitizes() {
        let mut receipt = blank_receipt();
        receipt.warnings = (0..100).map(|i| format!("exec warning {i}")).collect();
        // First cap (as `receipt_of` does): 50 entries + "... and 50 more warnings".
        receipt.cap_warnings();
        assert_eq!(receipt.warnings.len(), 51);
        assert_eq!(receipt.warnings[50], "... and 50 more warnings");

        // Second cap (as `decorate_receipt` does after prepending 2 converter
        // warnings, including bidi override / control characters).
        let mut result = CommandResult::success().with_import_receipt(receipt);
        decorate_receipt(
            &mut result,
            "Compass",
            std::path::Path::new("test.dat"),
            1,
            None,
            vec![
                "conv\u{202E}bidi\x00warn 0".to_string(),
                "conv warn 1".to_string(),
            ],
        );
        let final_receipt = result.import_receipt.unwrap();
        assert_eq!(final_receipt.warnings.len(), 51);
        assert_eq!(final_receipt.warnings[0], "convbidiwarn 0");
        assert_eq!(final_receipt.warnings[1], "conv warn 1");
        assert_eq!(
            final_receipt.warnings[50], "... and 52 more warnings",
            "second cap must accumulate the prior 50 omitted warnings plus the 2 newly truncated"
        );
    }
}
