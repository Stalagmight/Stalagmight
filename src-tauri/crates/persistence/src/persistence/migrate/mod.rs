//! Migration of old SQLite `.stalx` files into the station-graph model
//! (plan `docs/plans/2026-11-20_station-graph-model.md`, section 7).
//!
//! The legacy file is opened by the frozen 0.6.0 reader
//! ([`stalagmight_legacy`]): exactly what the 0.6.0 app did on open, load
//! heal included. [`migrate`] converts that settled state:
//!
//! 1. **Stations** (7.2.1; kept stations, plan 2026-11-23 RS 8.3): a
//!    union-find over the legacy merges, taken in the order the old load
//!    cascade aligned them, then list order. Each group is one station.
//!    Self-merges and repeats are dropped; same-line merges and merges that
//!    would close a cycle become `Tie` closures at the FRONT of the closure
//!    list. Every member keeps its own identity (Station ID, the name 0.6.0
//!    showed, its own comment): the station shows the member on the longest
//!    line (rule K over own lines, ties to the lowest Station ID), the others
//!    are archived in it as records naming their lines, which Detach Line
//!    from Station brings back. No comment is joined.
//! 2. **Lines** (7.2.2): shots in order with their uuids (missing, overlong
//!    or repeated ones minted deterministically from line id and index),
//!    chains through the stations; ids, metadata and measurements as loaded.
//! 3. **Hand moves** (7.2.3): every legacy station offset, on its own line.
//! 4. **Closures** (7.2.4): ids, ends and strategies kept; a legacy aligned
//!    non-`Move` closure becomes a `Tie`. Every closure end and datum gets
//!    the `via` hint of the legacy member that held it. Each closure, the
//!    demoted merges included, shows one end as the other: the end rule K
//!    keeps, in list order, when C1 and C2 allow it, else neither (RS 8.3).
//!    Then names are made unique on every line by rule L (a station shown on
//!    more lines is never lettered for one shown on fewer).
//! 5. **Anchors** (7.2.5): a component holding a datum is placed by its first
//!    one, with a correction holding its station at its legacy position;
//!    any other component gets a `Placement` at its legacy gauge station
//!    (held gauge, else default gauge) at its legacy position.
//! 6. **Entrances** (7.2.6): an explicit override wherever the new default
//!    would differ from what 0.6.0 derived.
//! 7. **Verification** (7.2.7): raw positions and the Closures Computed View
//!    (with the least-squares config the legacy open used), see [`verify`].
//! 8. **History** (7.2.8): never migrated; [`Migrated::had_history`] says
//!    whether the file held any (the app shows its "history discarded"
//!    banner).
//! 9. **Per-file state** (7.2.9): [`MigratedExtras`].
//!
//! Every rule that fires is counted in the [`MigrationReport`]. The result
//! is held in memory. [`migrate_path`] and the app's link check recover
//! journals on private copies, leaving the original untouched.

mod assemble;
pub(crate) use assemble::legacy_project_id;
mod convert;
mod ignores;
mod load_changes;
mod merges;
mod report;
mod slots;
mod stations;
pub mod verify;

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod migrate_tests;

#[cfg(test)]
#[expect(
    clippy::print_stderr,
    reason = "test module: a failing seed prints its replay line, a sweep its coverage counts"
)]
mod migrate_property_tests;

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    clippy::print_stderr,
    reason = "test module: panics on a failed assumption are the point; the runners print counts only"
)]
mod migrate_fixture_tests;

#[cfg(test)]
#[expect(
    clippy::panic,
    clippy::print_stderr,
    reason = "fuzz test: a failing seed prints its replay line, a sweep its coverage counts"
)]
mod migrate_fuzz_tests;

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod migrate_v2_roundtrip_tests;

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test helpers: a refused legacy build is a broken test setup"
)]
mod test_support;

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::print_stderr,
    reason = "test module: panics on a failed assumption are the point; the sweep prints class counts only"
)]
mod wire_equivalence_tests;

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use stalagmight_legacy::{LegacySurvey, OpenOptions};

/// The frozen reader's refusal (re-exported so the app can say why).
pub use stalagmight_legacy::{GapPieceRange, LegacyError};

use crate::models::config::ClosureAdjustmentConfig;
use crate::models::survey::{Project, Violation};
use crate::models::{LineId, SpeleoLink};

use super::stalx_v2::IgnoredWarning;

pub use super::kept::{ClosureKeepsBoth, CommentHidden, IdentityChanges, NameChange};
pub use load_changes::{LoadChanges, MovedLine, OpenedMerge, StationShown};
pub use report::{
    AdjustedCheck, AdjustedVerification, Axis, ClassStats, ExpectedClass, MigrationReport,
    Mismatch, Verification,
};

/// A migrated legacy project.
#[derive(Debug, Clone)]
pub struct Migrated {
    pub project: Project,
    pub extras: MigratedExtras,
    pub report: MigrationReport,
    /// Whether the legacy file held undo or redo history (dropped).
    pub had_history: bool,
}

/// The per-file state a legacy `.stalx` carries outside the survey model,
/// converted for the new file's `speleodb`, `local` and `ignored_warnings`
/// members. Import hashes, validation thresholds, surface elevation, the
/// default azimuth reference and Sections are on [`Project`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MigratedExtras {
    /// The SpeleoDB link (shared identity, dirty bit, undo mode).
    pub speleo_link: Option<SpeleoLink>,
    /// The Unwind chain position (#303).
    pub speleo_undo_chain: Option<String>,
    /// The inherited-history watermark (#303).
    pub speleo_undo_watermark: Option<String>,
    /// Display settings (per-machine view state), key -> value, verbatim.
    pub display_settings: BTreeMap<String, String>,
    /// Ignored warnings, keyed by the migrated shot uuids.
    pub ignored_warnings: Vec<IgnoredWarning>,
    /// Shots whose stored kind 0.6.0 could not read (#27, loaded as
    /// `Reference`), with the migrated survey's shot ids, for the app's
    /// "unreadable shot kind" notice.
    pub unrecognised_shot_kinds: Vec<crate::models::UnrecognisedShotKind>,
    /// Whether the file stored its own validation thresholds. When it did
    /// not, `project.settings.validation` is the 0.6.0 default and the app
    /// should seed the user's global thresholds instead (as 0.6.0 did).
    pub validation_stored: bool,
    /// What lines show differently than 0.6.0 showed (plan 2026-11-23 RS
    /// 8.3), grouped by line: slots now shown under another station's name (a
    /// junction's kept member, a closure's kept end), letters, comments now
    /// hidden, closures left showing both ends. Survey content for the
    /// conversion notice only, never logged (review findings
    /// D-migration-upgrade-8, UX-3, UX-1, U-P1-2).
    pub changes: IdentityChanges,
    /// What the 0.6.0 load itself changed in the survey: merges it opened
    /// into loop closures, closures it merged, lines it moved. The
    /// verification cannot see these, since it compares with the project that
    /// load settled. For the conversion notice only, never logged.
    pub load_changes: LoadChanges,
    /// Record-orientation parity the legacy model kept for `.plnx` dive-plan
    /// pins (a single-neighbour pin reads which end of its shot it sits on).
    /// The station-graph model has no such field; carried so the dive-plan
    /// resolver can still read old pins.
    pub legacy_parity: LegacyParity,
}

/// See [`MigratedExtras::legacy_parity`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LegacyParity {
    /// Lines whose `reverse_parity` was set (reversed an odd number of times).
    pub reversed_lines: BTreeSet<LineId>,
    /// Shots (by migrated uuid) whose record parity runs against their line's.
    pub counter_parity_shots: BTreeSet<String>,
    /// Shot uuids renamed during legacy load or migration, keyed by `(line_id, old_uuid)`.
    pub renamed_shot_uuids: BTreeMap<(LineId, String), String>,
    /// Surviving shot runs for each gap-repaired original line id.
    pub rebased_lines: BTreeMap<LineId, Vec<GapPieceRange>>,
}

/// Why a legacy project could not be migrated.
#[derive(Debug, thiserror::Error)]
pub enum MigrateError {
    /// The legacy reader refused the file.
    #[error(transparent)]
    Legacy(#[from] LegacyError),
    /// A line id above the model's id space.
    #[error("line id {0} is out of range")]
    LineIdOutOfRange(LineId),
    /// Two lines share an id.
    #[error("line id {0} is used twice")]
    DuplicateLineId(LineId),
    /// No Station ID left to give a station without one.
    #[error("no station id is left")]
    StationIdsExhausted,
    /// The migrated model breaks an invariant (a migration bug).
    #[error("the migrated project is invalid: {}", .0.first().map(ToString::to_string).unwrap_or_default())]
    Invalid(Vec<Violation>),
}

impl MigrateError {
    /// Whether this build refuses to CONVERT a file that is not damaged: the
    /// frozen 0.6.0 open accepted it (or it is only over that open's size
    /// cap), and the conversion cannot represent it. Such a file is reported
    /// as one this version cannot convert, never as corrupt, and no repair
    /// is run on it (review findings D-migration-upgrade-9,
    /// J-docs-tests-truth-6). The legacy reader's other refusals (not
    /// SQLite, a failed integrity or foreign-key check, a newer or hostile
    /// schema, an I/O error) are about the file itself.
    pub fn is_conversion_refusal(&self) -> bool {
        matches!(
            self,
            Self::Legacy(LegacyError::TooLarge { .. })
                | Self::LineIdOutOfRange(_)
                | Self::DuplicateLineId(_)
                | Self::StationIdsExhausted
                | Self::Invalid(_)
        )
    }

    /// A stable name for the error's class, safe to print for a private file
    /// (never the error text, which can quote the file).
    pub fn class(&self) -> &'static str {
        match self {
            Self::Legacy(LegacyError::NotSqlite) => "legacy-not-sqlite",
            Self::Legacy(LegacyError::NewerSchema { .. }) => "legacy-newer-schema",
            Self::Legacy(LegacyError::TooLarge { .. }) => "legacy-too-large",
            Self::Legacy(LegacyError::RefusedSchema(_)) => "legacy-refused-schema",
            Self::Legacy(LegacyError::Corrupt(_)) => "legacy-corrupt",
            Self::Legacy(LegacyError::Io(_)) => "legacy-io",
            Self::LineIdOutOfRange(_) => "line-id-out-of-range",
            Self::DuplicateLineId(_) => "duplicate-line-id",
            Self::StationIdsExhausted => "station-ids-exhausted",
            Self::Invalid(_) => "invalid",
        }
    }
}

/// Open a legacy `.stalx` at `path` (and any journal beside it, never
/// written) and migrate it. The project's `file_path` is `path`.
pub fn migrate_path(path: &Path) -> Result<Migrated, MigrateError> {
    migrate_path_with(path, &OpenOptions::default())
}

/// [`migrate_path`] with the legacy reader's options.
pub fn migrate_path_with(path: &Path, options: &OpenOptions) -> Result<Migrated, MigrateError> {
    let legacy = stalagmight_legacy::open_path(path, options)?;
    let mut migrated = migrate(
        &legacy,
        &convert::closure_adjustment(&options.closure_adjustment),
    )?;
    migrated.project.file_path = Some(path.to_path_buf());
    Ok(migrated)
}

/// [`migrate_path`] with the app's least-squares config: what the app's
/// open calls (the verification then compares the Computed View like for
/// like, G2).
pub fn migrate_path_for_app(
    path: &Path,
    adjustment: &ClosureAdjustmentConfig,
) -> Result<Migrated, MigrateError> {
    let options = OpenOptions {
        closure_adjustment: convert::legacy_closure_adjustment(adjustment),
        ..OpenOptions::default()
    };
    migrate_path_with(path, &options)
}

/// The caps an untrusted legacy file is read under (a SpeleoDB download, which
/// any collaborator who can upload controls): the largest input, and value
/// SQLite may produce, and how long the load's SQLite statements may run. 0.6.0
/// validated a download under the same pair (`open_existing_untrusted`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UntrustedCaps {
    pub max_file_bytes: u64,
    pub sqlite_deadline: std::time::Duration,
}

/// [`migrate_path_for_app`] for an untrusted file, under `caps` instead of the
/// local open's generous defaults (1 GiB, one hour; review G-speleodb-4).
pub fn migrate_untrusted_path_for_app(
    path: &Path,
    adjustment: &ClosureAdjustmentConfig,
    caps: UntrustedCaps,
) -> Result<Migrated, MigrateError> {
    let options = OpenOptions {
        closure_adjustment: convert::legacy_closure_adjustment(adjustment),
        max_file_bytes: caps.max_file_bytes,
        sqlite_deadline: caps.sqlite_deadline,
        ..OpenOptions::default()
    };
    migrate_path_with(path, &options)
}

/// Migrate a legacy `.stalx` held in memory.
pub fn migrate_bytes(bytes: &[u8]) -> Result<Migrated, MigrateError> {
    migrate_bytes_with(bytes, &OpenOptions::default())
}

/// [`migrate_bytes`] with the legacy reader's options.
pub fn migrate_bytes_with(bytes: &[u8], options: &OpenOptions) -> Result<Migrated, MigrateError> {
    let legacy = stalagmight_legacy::open_bytes(bytes, options)?;
    migrate(
        &legacy,
        &convert::closure_adjustment(&options.closure_adjustment),
    )
}

/// Convert a legacy project, opened by the frozen reader, into the
/// station-graph model, and verify it against the legacy positions.
/// `adjustment` is the least-squares config the legacy open solved the
/// Closures Computed View with (`OpenOptions::closure_adjustment`), so the
/// two views are compared like for like.
///
/// Deterministic: the same legacy survey always gives the same project and
/// report. Fails only on states the model cannot hold (ids out of range, a
/// repeated line id) or on a migration bug (the result does not validate);
/// position differences are reported, not refused.
pub fn migrate(
    legacy: &LegacySurvey,
    adjustment: &ClosureAdjustmentConfig,
) -> Result<Migrated, MigrateError> {
    let mut report = MigrationReport {
        schema_version: legacy.schema_version,
        history_rows_dropped: legacy.history.undo_rows + legacy.history.redo_rows,
        legacy_derived_shot_uuids: legacy.load.derived_shot_uuids.len(),
        legacy_renamed_shot_uuids: legacy.load.renamed_shot_uuids.len(),
        legacy_healed_offsets: legacy.load.healed_offsets,
        legacy_merges_created: legacy.load.merges_created,
        legacy_merges_opened: legacy.load.demoted_merges.len(),
        legacy_lines_moved: legacy.load.moved_lines.len(),
        legacy_integrity_findings: legacy.load.integrity.len(),
        ..MigrationReport::default()
    };
    let built = assemble::build(legacy, &mut report)?;
    let violations = built.project.validate();
    if !violations.is_empty() {
        tracing::error!(
            violations = violations.len(),
            "migration produced an invalid project"
        );
        return Err(MigrateError::Invalid(violations));
    }
    report.stations = built.project.stations.len();
    report.verification = verify::verify(&built, legacy, adjustment);

    let ignored_warnings = ignores::rekey(legacy, &built.final_uuid, &mut report);
    let lp = &legacy.project;
    let mut renamed_shot_uuids = BTreeMap::new();
    for (line_id, old, load_new) in &legacy.load.renamed_shot_uuids {
        let final_id = built
            .final_uuid
            .get(&(*line_id, load_new.clone()))
            .cloned()
            .unwrap_or_else(|| load_new.clone());
        renamed_shot_uuids.insert((*line_id, old.clone()), final_id);
    }
    for ((line_id, old), final_id) in &built.final_uuid {
        if old != final_id {
            renamed_shot_uuids
                .entry((*line_id, old.clone()))
                .or_insert_with(|| final_id.clone());
        }
    }
    // Shots moved to a new split piece and renamed there still carry the
    // pre-split line id in saved `.plnx` anchors. Map `(orig_line, old)` unless
    // the pre-split line itself kept or renamed its own shot with `old`.
    let split_aliases: Vec<_> = renamed_shot_uuids
        .iter()
        .filter_map(|((line_id, old), final_id)| {
            let &orig_line = legacy.load.split_line_parents.get(line_id)?;
            let key = (orig_line, old.clone());
            (!renamed_shot_uuids.contains_key(&key) && !built.final_uuid.contains_key(&key))
                .then(|| (key, final_id.clone()))
        })
        .collect();
    for (key, final_id) in split_aliases {
        renamed_shot_uuids.entry(key).or_insert(final_id);
    }
    let extras = MigratedExtras {
        speleo_link: legacy.extras.speleo_link.as_ref().map(convert::speleo_link),
        speleo_undo_chain: legacy.extras.speleo_undo_chain.clone(),
        speleo_undo_watermark: legacy.extras.speleo_undo_watermark.clone(),
        display_settings: legacy.extras.display_settings.clone(),
        ignored_warnings,
        unrecognised_shot_kinds: unrecognised_shot_kinds(legacy, &built.project),
        validation_stored: legacy.load.validation_stored,
        changes: built.changes.clone(),
        load_changes: built.load_changes.clone(),
        legacy_parity: LegacyParity {
            reversed_lines: lp
                .lines
                .iter()
                .filter(|l| l.reverse_parity)
                .map(|l| l.id)
                .collect(),
            counter_parity_shots: lp
                .lines
                .iter()
                .flat_map(|l| l.shots.iter().map(move |s| (l.id, s)))
                .filter_map(|(line, shot)| {
                    let uuid = shot.uuid.as_ref()?;
                    lp.counter_parity_shots
                        .contains(uuid)
                        .then(|| built.final_uuid.get(&(line, uuid.clone())).cloned())
                        .flatten()
                })
                .collect(),
            renamed_shot_uuids,
            rebased_lines: legacy.load.rebased_lines.clone(),
        },
    };

    let v = &report.verification;
    if v.is_clean() {
        tracing::info!(
            stations = report.stations,
            merges_collapsed = report.merges_collapsed,
            ties = report.merges_demoted_cycle + report.merges_demoted_same_line,
            max_xy_m = v.max_xy_m,
            load_merges_opened = report.legacy_merges_opened,
            load_closures_merged = report.legacy_merges_created,
            load_lines_moved = report.legacy_lines_moved,
            "migrated a legacy .stalx"
        );
    } else {
        tracing::warn!(
            mismatches = v.mismatches.len(),
            max_xy_m = v.max_xy_m,
            max_z_m = v.max_z_m,
            "migrated a legacy .stalx with unexplained position differences"
        );
    }
    Ok(Migrated {
        project: built.project,
        extras,
        report,
        had_history: legacy.history.any(),
    })
}

/// The legacy load's unreadable shot kinds on the migrated survey: the same
/// line (line ids are kept) and shot position, the migrated session shot id.
fn unrecognised_shot_kinds(
    legacy: &LegacySurvey,
    project: &Project,
) -> Vec<crate::models::UnrecognisedShotKind> {
    if legacy.load.unrecognised_shot_kinds.is_empty() {
        return Vec::new();
    }
    let indices: BTreeMap<_, _> = legacy
        .project
        .lines
        .iter()
        .flat_map(|line| {
            line.shots
                .iter()
                .enumerate()
                .map(move |(i, shot)| ((line.id, shot.id), i))
        })
        .collect();
    legacy
        .load
        .unrecognised_shot_kinds
        .iter()
        .filter_map(|found| {
            let line = project.line(found.line_id)?;
            let &index = indices.get(&(found.line_id, found.shot_id))?;
            Some(crate::models::UnrecognisedShotKind {
                line_id: found.line_id,
                shot_id: line.shots.get(index)?.id,
                shot_number: u32::try_from(index + 1).ok()?,
                line_name: line.name.clone(),
                raw_value: found.raw_value.clone(),
            })
        })
        .collect()
}

/// Default per-value SQLite cap when reading a legacy header for Recents.
pub const DEFAULT_LEGACY_HEADER_MAX_VALUE_BYTES: i32 = 16 * 1024 * 1024;

/// Default time budget for reading a legacy SQLite header for Recents.
pub const DEFAULT_LEGACY_HEADER_DEADLINE: std::time::Duration = std::time::Duration::from_secs(5);

/// Default cap on scanned `zero_datums` rows when reading a legacy header for
/// Recents (bounds memory and sort work on the listing hot path).
pub const DEFAULT_LEGACY_HEADER_MAX_DATUMS: usize = 100_000;

/// Resource caps for [`legacy_header_with`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LegacyHeaderOptions {
    /// Combined byte cap on the `.stalx` file and any `-wal`/`-journal`
    /// sidecars before SQLite opens it.
    pub max_file_bytes: u64,
    /// Caps any single string or blob value SQLite produces (`SQLITE_LIMIT_LENGTH`).
    pub max_value_bytes: i32,
    /// Interrupts SQLite queries if the header read exceeds this budget.
    pub sqlite_deadline: std::time::Duration,
    /// Caps how many `zero_datums` rows (valid or invalid) the listing scans.
    pub max_datums: usize,
}

impl Default for LegacyHeaderOptions {
    fn default() -> Self {
        Self {
            max_file_bytes: stalagmight_legacy::DEFAULT_MAX_FILE_BYTES,
            max_value_bytes: DEFAULT_LEGACY_HEADER_MAX_VALUE_BYTES,
            sqlite_deadline: DEFAULT_LEGACY_HEADER_DEADLINE,
            max_datums: DEFAULT_LEGACY_HEADER_MAX_DATUMS,
        }
    }
}

/// The cheap header of a legacy (SQLite) `.stalx` at `path`, in the shape
/// [`super::stalx_v2::probe_path`] gives a version 2 file (plan 6.1, F13):
/// the `project` member, a `summary` and the SpeleoDB link identity, so
/// Recents and the other header readers treat both formats alike.
///
/// Read-only and bounded: one hardened read-only connection (defensive mode,
/// `trusted_schema` off, no mmap, cell-size checks, file-backed temp store,
/// per-value cap, and a SQLite deadline), the frozen reader's schema guard (a
/// file whose schema would run its own SQL is refused, as every legacy open
/// refuses it), then aggregate queries only. No migration, no integrity check,
/// no project load: a newer schema still lists (the full open refuses it), and
/// a file with a hot journal fails the read-only open (its first read would
/// have to roll the journal back).
///
/// `summary.stations` counts slots (shots plus one start per line), as 0.6.0
/// listed a file; once the file is converted it counts station entities (a
/// junction once). `summary.length` leaves Reference shots out (#689) and is
/// an upper bound for a file not yet opened since the shot-kind backfill.
/// `version` is the SQLite `user_version` stamp.
pub fn legacy_header(path: &Path) -> Result<super::stalx_v2::Header, LegacyError> {
    legacy_header_with(path, &LegacyHeaderOptions::default())
}

/// [`legacy_header`] with explicit file-size, SQLite-value, and deadline bounds.
pub fn legacy_header_with(
    path: &Path,
    opts: &LegacyHeaderOptions,
) -> Result<super::stalx_v2::Header, LegacyError> {
    use std::io::Read as _;
    use std::time::Instant;

    use rusqlite::OptionalExtension as _;

    use super::stalx_v2::{Format, Header, ProjectInfo, SpeleoDbLink, Summary, SQLITE_MAGIC};
    use crate::models::{GpsCoordinates, UndoMode};

    let mut file = std::fs::File::open(path)?;
    let mut total_bytes = file.metadata()?.len();
    let mut wal_exists = false;
    for suffix in ["-wal", "-journal"] {
        let sidecar = sidecar_path(path, suffix);
        if suffix == "-wal" && std::fs::symlink_metadata(&sidecar).is_ok() {
            wal_exists = true;
        }
        if let Ok(meta) = std::fs::metadata(&sidecar) {
            if meta.is_file() {
                total_bytes = total_bytes.saturating_add(meta.len());
            }
        }
    }
    if total_bytes > opts.max_file_bytes {
        return Err(LegacyError::TooLarge {
            max: opts.max_file_bytes,
        });
    }
    let mut db_header = [0u8; 20];
    let mut read_len = 0usize;
    while read_len < db_header.len() {
        match file.read(&mut db_header[read_len..])? {
            0 => break,
            n => read_len += n,
        }
    }
    if read_len < SQLITE_MAGIC.len() || &db_header[..SQLITE_MAGIC.len()] != SQLITE_MAGIC {
        return Err(LegacyError::NotSqlite);
    }
    let is_wal_mode = read_len >= 20 && (db_header[18] == 2 || db_header[19] == 2);

    let expires = Instant::now().checked_add(opts.sqlite_deadline);
    let check_deadline = || -> Result<(), LegacyError> {
        if expires.is_some_and(|deadline| Instant::now() >= deadline) {
            return Err(LegacyError::Corrupt(
                "interrupted: SQLite deadline exceeded".to_string(),
            ));
        }
        Ok(())
    };
    check_deadline()?;
    let sql = legacy_header_sql_error;

    // Declare before `conn` so the SQLite connection closes before the temp
    // directory is removed. Copying WAL-mode databases avoids SQLite creating
    // empty `-wal`/`-shm` sidecars in the user's directory during a probe.
    let _private_copy;
    let open_path = if is_wal_mode || wal_exists {
        let copy = super::legacy_copy::PrivateCopy::of_survey_bounded(path, opts.max_file_bytes)
            .map_err(|msg| {
                if msg.contains("file limit") || msg.contains("is larger than") {
                    LegacyError::TooLarge {
                        max: opts.max_file_bytes,
                    }
                } else {
                    LegacyError::Corrupt(msg)
                }
            })?;
        let copy_path = copy.path();
        _private_copy = Some(copy);
        copy_path
    } else {
        _private_copy = None;
        path.to_path_buf()
    };

    let conn = open_legacy_header_connection(&open_path, opts, expires)?;
    if let Some(refused) =
        stalagmight_legacy::persistence::refused_schema_object(&conn).map_err(sql)?
    {
        return Err(LegacyError::RefusedSchema(refused));
    }
    check_deadline()?;

    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(sql)?;
    let (name, location, created, modified): (String, Option<String>, String, String) = conn
        .query_row(
            "SELECT name, location, created_at, modified_at FROM project LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .map_err(sql)?;
    let time = |text: &str| {
        chrono::DateTime::parse_from_rfc3339(text)
            .ok()
            .map(|t| t.with_timezone(&chrono::Utc))
    };
    let count = |table: &str| -> Result<u64, LegacyError> {
        match conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get::<_, i64>(0)
        }) {
            Ok(n) => Ok(u64::try_from(n).unwrap_or(0)),
            Err(e) if is_missing_schema_error(&e) => Ok(0),
            Err(e) => Err(sql(e)),
        }
    };
    let lines = count("sections")?;
    let shots = count("shots")?;
    // The 0.6.0 listing's rule (#689): only an INTEGER-stored Normal (0) or
    // Jump (1) counts; a file without the column predates the shot kinds.
    let length_sql = match conn.prepare("SELECT kind FROM shots LIMIT 0") {
        Ok(_) => {
            "SELECT COALESCE(SUM(length), 0.0) FROM shots \
             WHERE typeof(kind) = 'integer' AND kind IN (0, 1)"
        }
        Err(e) if is_missing_schema_error(&e) => "SELECT COALESCE(SUM(length), 0.0) FROM shots",
        Err(e) => return Err(sql(e)),
    };
    let length: f64 = match conn.query_row(length_sql, [], |row| row.get(0)) {
        Ok(total) => total,
        Err(e) if is_missing_schema_error(&e) => 0.0,
        Err(e) => return Err(sql(e)),
    };
    // The datums' GPS only, for the summary's center and bounds (list order:
    // the first valid row is the center, as 0.6.0 listed it). Count every
    // scanned row (valid or invalid) and check the deadline inside the loop so
    // a crafted table of NULL rows cannot stall or bypass the cap.
    let mut center: Option<[f64; 2]> = None;
    let mut south = f64::INFINITY;
    let mut north = f64::NEG_INFINITY;
    let mut longitudes: Vec<f64> = Vec::new();
    let mut scanned_rows = 0usize;
    for (table, query) in [
        (
            "zero_datums",
            "SELECT 0, latitude, longitude, depth_reference FROM zero_datums LIMIT ?1",
        ),
        (
            "zero_datum_extras",
            "SELECT position, latitude, longitude, depth_reference FROM zero_datum_extras
             WHERE in_zero_datums = 0 LIMIT ?1",
        ),
    ] {
        let mut stmt = match conn.prepare(query) {
            Ok(stmt) => stmt,
            Err(e) if is_missing_schema_error(&e) => continue,
            Err(e) => return Err(sql(e)),
        };
        let limit = opts
            .max_datums
            .saturating_sub(scanned_rows)
            .saturating_add(1);
        let mut rows = stmt
            .query([i64::try_from(limit).unwrap_or(i64::MAX)])
            .map_err(sql)?;
        let mut fixes = Vec::new();
        while let Some(row) = rows.next().map_err(sql)? {
            scanned_rows = scanned_rows.saturating_add(1);
            if scanned_rows > opts.max_datums {
                return Err(LegacyError::Corrupt(format!(
                    "{table} exceeds the {}-row listing cap",
                    opts.max_datums
                )));
            }
            if scanned_rows.is_multiple_of(256) {
                check_deadline()?;
            }
            let position: i64 = row.get(0).map_err(sql)?;
            let (Ok(latitude), Ok(longitude), Ok(depth)) = (row.get(1), row.get(2), row.get(3))
            else {
                continue;
            };
            if let Ok(gps) = GpsCoordinates::new(latitude, longitude, depth) {
                fixes.push((position, gps));
            }
        }
        // An unindexed position must never make SQLite sort an unbounded table.
        fixes.sort_by_key(|(position, _)| *position);
        for (_, gps) in fixes {
            center.get_or_insert([gps.longitude, gps.latitude]);
            south = south.min(gps.latitude);
            north = north.max(gps.latitude);
            longitudes.push(gps.longitude);
        }
    }
    // A pre-v9 file has no link table: no link. Pre-v16 (v9-v15) files have
    // `speleo_link` without the `undo_mode` column (MECI-04).
    let has_undo_mode = conn
        .prepare("PRAGMA table_info('speleo_link')")
        .and_then(|mut stmt| {
            let cols = stmt
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(cols.iter().any(|c| c == "undo_mode"))
        })
        .unwrap_or(false);
    let link_sql = if has_undo_mode {
        "SELECT endpoint, project_id, project_name, undo_mode FROM speleo_link WHERE id = 1"
    } else {
        "SELECT endpoint, project_id, project_name, NULL FROM speleo_link WHERE id = 1"
    };
    let speleodb = match conn
        .query_row(link_sql, [], |row| {
            Ok(SpeleoDbLink {
                undo_mode_raw: None,
                endpoint: row.get(0)?,
                project_id: row.get(1)?,
                project_name: row.get(2)?,
                undo_mode: row
                    .get::<_, Option<String>>(3)?
                    .map(|mode| UndoMode::from_db_str(&mode)),
            })
        })
        .optional()
    {
        Ok(link) => link,
        Err(e) if is_missing_schema_error(&e) => None,
        Err(e) => return Err(sql(e)),
    };
    let bounds = (!longitudes.is_empty()).then(|| {
        let (west, east) = super::stalx_v2::longitude_bounds(&longitudes);
        [west, south, east, north]
    });
    check_deadline()?;
    let summary = Summary {
        name: name.clone(),
        lines,
        stations: shots.saturating_add(lines),
        shots,
        length: length.is_finite().then_some(length),
        center,
        bounds,
        speleodb: speleodb.as_ref().map(|link| link.project_id.clone()),
    };
    Ok(Header {
        format: Format::Legacy,
        version: u64::try_from(version).ok().filter(|v| *v > 0),
        requires: Vec::new(),
        generator: None,
        summary: Some(summary),
        project: Some(ProjectInfo {
            id: None,
            name,
            location,
            created: time(&created),
            modified: time(&modified),
        }),
        speleodb,
        local: None,
        complete: true,
    })
}

fn sidecar_path(path: &Path, suffix: &str) -> std::path::PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    std::path::PathBuf::from(name)
}

fn legacy_header_sql_error(e: rusqlite::Error) -> LegacyError {
    match e.sqlite_error_code() {
        Some(rusqlite::ErrorCode::NotADatabase) => LegacyError::NotSqlite,
        _ => LegacyError::Corrupt(e.to_string()),
    }
}

fn is_missing_schema_error(e: &rusqlite::Error) -> bool {
    match e {
        rusqlite::Error::SqliteFailure(err, Some(msg))
            if err.code == rusqlite::ErrorCode::Unknown =>
        {
            msg.contains("no such table") || msg.contains("no such column")
        }
        rusqlite::Error::SqlInputError { error, msg, .. }
            if error.code == rusqlite::ErrorCode::Unknown =>
        {
            msg.contains("no such table") || msg.contains("no such column")
        }
        _ => false,
    }
}

fn open_legacy_header_connection(
    path: &Path,
    opts: &LegacyHeaderOptions,
    expires: Option<std::time::Instant>,
) -> Result<rusqlite::Connection, LegacyError> {
    use rusqlite::config::DbConfig;
    use rusqlite::limits::Limit;
    use rusqlite::{Connection, OpenFlags};

    if expires.is_some_and(|deadline| std::time::Instant::now() >= deadline) {
        return Err(LegacyError::Corrupt(
            "interrupted: SQLite deadline exceeded".to_string(),
        ));
    }
    let sql = legacy_header_sql_error;
    let mut conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(sql)?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)
        .map_err(sql)?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)
        .map_err(sql)?;
    let max_value_bytes = opts
        .max_value_bytes
        .min(i32::try_from(opts.max_file_bytes).unwrap_or(i32::MAX))
        .max(0);
    conn.set_limit(Limit::SQLITE_LIMIT_LENGTH, max_value_bytes)
        .map_err(sql)?;
    if let Some(deadline) = expires {
        conn.progress_handler(1_000, Some(move || std::time::Instant::now() >= deadline))
            .map_err(sql)?;
    }
    conn.execute_batch(
        "PRAGMA mmap_size = 0; PRAGMA cell_size_check = ON; PRAGMA temp_store = FILE;",
    )
    .map_err(sql)?;
    Ok(conn)
}
