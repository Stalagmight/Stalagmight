//! The station-graph survey model (`docs/plans/2026-11-20_station-graph-model.md`,
//! sections 1-5; module guide in `docs/survey-model.md`).
//!
//! Stations are entities with stable ids ([`StationId`], the user-visible
//! Station ID). A line is a simple chain of stations: `start`, then the `to` of
//! each shot. A station on two or more lines is a junction, which is what a
//! merge used to be. The model stores observations and user decisions only;
//! positions, depths, closure alignment and datum roles are derived
//! ([`Project::raw_positions`]).
//!
//! Layout:
//! - `types` - the entities ([`Station`], [`Line`], [`Shot`], [`ZeroDatum`],
//!   [`Placement`], [`LoopClosure`], ...).
//! - `topology` - the derived slot / chain / component index ([`Topology`]),
//!   cached on the project and dropped by every `&mut` access to the lines.
//! - `build` - the low-level construction API (not command-level).
//! - `validate` - the section 2 invariants ([`Violation`]).
//! - `positions` - solver v1 raw positions and depths ([`RawPositions`]).
//! - `anchors` - the post-edit anchor algorithm and the frame-change routine
//!   ([`AnchorSnapshot`], [`EditContext`]).
//! - `naming` - station-name uniqueness and shot-uuid checks.
//!
//! Commands (each one protocol: snapshot, mutate, settle, sweep, validate,
//! roll back on refusal):
//! - `edit` - line and shot operations, Combine Lines ([`EditError`],
//!   [`Edited`]).
//! - `ops`, `ops_*` - merge, detach, closures, datums, move tools
//!   ([`OpError`], [`OpOutcome`]); `sweep` - the orphan-closure sweep;
//!   `append` - Add .stalx.
//!
//! Derived views:
//! - `closures` - alignment, the across-one-shot skip set, tie groups;
//!   `metrics` - closure metrics; `adjust`, `lsq` - the Closures Computed
//!   View ([`AdjustedPositions`], [`SolveHold`]); `roles` - datum roles,
//!   entrances, GPS gaps; `rigid` - rigid groups, anchored lines, immovable
//!   stations, merge pairs; `frozen`; `stats`; `graph` - distances and the
//!   ruler; `gas` - the Plan-mode gas engine ([`GasReach`]).
//!
//! Old SQLite files are read by the frozen 0.6.0 model
//! (`stalagmight-legacy`) and migrated into this one.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::{LineId, Section, SectionId, StationId, SurveyCredit};

// The model (plan 1-4).
mod anchors;
mod archive;
mod build;
mod naming;
mod positions;
mod records;
mod slot_text;
mod topology;
mod types;
mod validate;

// Undo and redo (plan 8).
pub mod changeset;

// Commands (plan 4-5).
mod append;
mod edit;
mod ops;
mod ops_closures;
mod ops_datums;
mod ops_detach;
mod ops_merge;
mod ops_merge_placed;
mod ops_move;
mod sweep;

// Derived views (plan 3).
mod adjust;
mod closures;
mod frozen;
mod gas;
mod graph;
mod lsq;
mod metrics;
mod rigid;
mod roles;
mod stats;

// The wire projection (plan 9.2).
pub mod wire;

#[cfg(any(test, feature = "test-support"))]
pub mod perf_counters;

#[cfg(test)]
#[expect(
    clippy::panic,
    reason = "test helpers: a refused build is a broken test setup"
)]
mod test_helpers;

#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::print_stdout,
    reason = "test module: a failed setup step is a failed run, and the table is the output"
)]
mod adjust_bench_tests;
#[cfg(test)]
#[expect(
    clippy::panic,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod adjust_floor_tests;
#[cfg(test)]
#[expect(
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod adjust_precision_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod adjust_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod anchors_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod build_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod derived_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod gama_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod graph_tests;
#[cfg(test)]
#[expect(
    clippy::panic,
    reason = "test support: a refused conversion is a broken test setup"
)]
mod legacy_convert;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod legacy_crosscheck_tests;
#[cfg(test)]
#[expect(
    clippy::float_cmp,
    reason = "test module: an exact zero correction is what it checks"
)]
mod lsq_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod p3_invariants_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::print_stdout,
    reason = "benchmark test module: prints timing table"
)]
mod p5_bench_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod p5_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod positions_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod ruler_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod validate_tests;

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod append_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod archive_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod closure_archive_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod dotted_names_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod index_equivalence_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod kept_report_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod ops_closures_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod ops_datums_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod ops_detach_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod ops_merge_placed_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod ops_merge_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod ops_move_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod ops_property_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod ops_scenario_tests;
#[cfg(test)]
#[expect(
    clippy::panic,
    reason = "test helpers: a refused setup step is a broken test"
)]
mod ops_test_helpers;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod records_tests;
#[cfg(test)]
#[expect(
    clippy::panic,
    clippy::print_stdout,
    clippy::unwrap_used,
    reason = "a seeded fuzzer: its per-seed failure lines ARE its output, and a panic is how a \
              gate test fails"
)]
mod rs_property_tests;

pub use adjust::{AdjustError, AdjustedPositions, AdjustmentFailure, ShotSigmas, SolveHold};
pub use anchors::{AnchorReport, AnchorSnapshot, EditContext, GpsEdit, MergeSides};
pub use archive::{
    rule_k_pair, HiddenComment, IdentityReport, RecordIndex, RestoredIdentity, ShownIndex,
    SlotOwner,
};
pub use build::{BuildError, StaleAttachments, StartAt};
pub use closures::{ClosureAcrossOneShot, ShotKey, TieGroups};
pub use gas::{GasProfilePoint, GasReach};
pub use graph::{AlongLine, RulerPoint, StationDistances, StationPositions};
pub use naming::{LetteredStation, NameCollision, NameConflict, NativeSlots};
pub use positions::{
    Anchor, PositionIssue, RawPositions, SlotPosition, ALIGNMENT_TOLERANCE_M, CORRECTION_EPSILON_M,
};
pub use records::OwnerFault;
pub use rigid::RigidGroups;
pub use roles::{FarFix, GpsGapWarning};
pub use slot_text::SlotTexts;
pub use stats::SurveyStats;
pub use topology::{Component, ShotLocation, ShotUuidIndex, Topology};
pub use types::{
    ArchivedStation, ClosureId, ClosureStrategy, Counters, Line, LineMeta, LoopClosure, Placement,
    ProjectSettings, Shot, Station, ZeroDatum, MAX_CLOSURE_ID, MAX_SHOTS_PER_LINE,
    MAX_SHOT_UUID_CHARS,
};
pub use validate::{
    ClosureEnd, CounterKind, NumberField, Violation, MAX_COORDINATE_M, MAX_MEASUREMENT_M,
};

pub use append::{AppendSummary, ShotUuidRename};
pub use changeset::{Changeset, DerivedImpact, HistoryEntry, Refusal};
pub use edit::{
    CombineCandidate, CombineJoin, CombineReport, JoinOffsetHeld, JoinedMove, RemovedClosure,
    ReplacedClosure, TornTie, TornTieKind, TornTieReason,
};
pub use edit::{
    CreatedShot, DeleteRangePreview, DeleteShotPreview, DeleteSplitPreview, DeletedLine,
    DeletedRange, DeletedShot, EditError, EditReport, Edited, LayoutChange, RangeDeleteMode,
    ShotEditRun, ShotPlace, SplitLinePreview, SplitOptions, SplitShot,
};
pub use ops::{OpError, OpOutcome};
pub use ops_closures::{ClosureCreated, ClosureKeepChoices, ClosureNaming};
pub use ops_datums::{DatumChange, DatumSet};
pub use ops_detach::{DetachLineOutcome, DetachNaming, DetachReport, NameAnswers, ShownElsewhere};
pub use ops_merge::{
    MergeCandidate, MergeCheck, MergeCollision, MergeDatumShift, MergeMove, MergeReport, NameRepeat,
};
pub use ops_move::{SegmentMoved, StationMoved};
pub use sweep::{Promotion, SweepReport};

/// A survey project in the station-graph model (plan 1.2).
///
/// Every field is a stored observation or user decision. `lines` is the one
/// private field: the derived [`Topology`] (slots, chains, components) and the
/// shot-uuid index are built from it, so it is reached through
/// [`Self::lines`] / [`Self::line`] and mutated only through
/// [`Self::lines_mut`] / [`Self::line_mut`] (or the construction API), which
/// drop those caches. Everything else is a plain public field; none of it
/// feeds a cache.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
pub struct Project {
    pub name: String,
    pub location: Option<String>,
    /// Creation instant. The nanoseconds must round-trip (`.plnx` ownership).
    pub created_at: DateTime<Utc>,
    pub modified_at: DateTime<Utc>,
    /// Every station, by id. A station is on at least one line (invariant 4).
    pub stations: BTreeMap<StationId, Station>,
    /// Lines in display order (list order is semantic: slot order, traversal
    /// tie-breaks, the per-component line lists).
    lines: Vec<Line>,
    /// Zero datums. List order is semantic: the first resolvable one is the
    /// frame, and the first one of each component places it.
    pub datums: Vec<ZeroDatum>,
    /// Where each datum-less component sits: exactly one per such component.
    pub placements: Vec<Placement>,
    /// Loop closures, in list order (sweeps and the across-one-shot skip set
    /// read it in that order).
    pub closures: Vec<LoopClosure>,
    /// Cave Sections (#327), in panel order.
    pub sections: Vec<Section>,
    pub settings: ProjectSettings,
    pub imported_file_hashes: Vec<String>,
    pub imported_line_hashes: Vec<String>,
    /// Id allocators. `next_line_id` is not stored: it is derived
    /// ([`Self::next_line_id`]).
    pub counters: Counters,
    /// Session only: where the project was opened from or saved to.
    #[serde(skip)]
    pub file_path: Option<PathBuf>,
    /// Session only: derived indexes, rebuilt on demand.
    #[serde(skip)]
    caches: Caches,
    /// Session only: active outer transaction (when `AppState::run_recorded_from`
    /// already owns the rollback snapshot and final validation). Never
    /// persisted, never cloned into probes/snapshots, never part of equality.
    #[serde(skip)]
    tx: TxSlot,
}

impl Clone for Project {
    fn clone(&self) -> Self {
        #[cfg(any(test, feature = "test-support"))]
        perf_counters::bump_project_clone();
        Self {
            name: self.name.clone(),
            location: self.location.clone(),
            created_at: self.created_at,
            modified_at: self.modified_at,
            stations: self.stations.clone(),
            lines: self.lines.clone(),
            datums: self.datums.clone(),
            placements: self.placements.clone(),
            closures: self.closures.clone(),
            sections: self.sections.clone(),
            settings: self.settings.clone(),
            imported_file_hashes: self.imported_file_hashes.clone(),
            imported_line_hashes: self.imported_line_hashes.clone(),
            counters: self.counters,
            file_path: self.file_path.clone(),
            caches: self.caches.clone(),
            tx: TxSlot::default(),
        }
    }
}

/// Active outer transaction state on a [`Project`]: the caller (`run_recorded_from`)
/// holds the rollback snapshot and will run [`Project::validate`] once at commit,
/// so nested model operations mutate in place without taking a second rollback
/// clone or running a redundant validation.
#[derive(Debug)]
struct OuterTx {
    before: Arc<Project>,
    raw: Option<Arc<RawPositions>>,
    steps: usize,
}

#[derive(Debug, Default)]
struct TxSlot(Option<Box<OuterTx>>);

impl PartialEq for TxSlot {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

/// The derived indexes, built lazily from `lines` and dropped whenever the
/// lines are borrowed mutably. Never persisted, never part of equality.
#[derive(Debug, Clone, Default)]
struct Caches {
    topology: OnceLock<Arc<Topology>>,
    shot_uuids: OnceLock<Arc<ShotUuidIndex>>,
}

impl PartialEq for Caches {
    /// Caches are a pure function of the lines, which `Project`'s equality
    /// already compares.
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

impl Project {
    /// The lines, in list order.
    pub fn lines(&self) -> &[Line] {
        &self.lines
    }

    /// Mutable access to the line list. Drops the derived caches; they are
    /// rebuilt on the next read.
    pub fn lines_mut(&mut self) -> &mut Vec<Line> {
        self.drop_caches();
        &mut self.lines
    }

    /// The line with id `id`, if any (the first one when an invalid model
    /// repeats an id).
    pub fn line(&self, id: LineId) -> Option<&Line> {
        match self.caches.topology.get() {
            Some(topology) => topology.line_position(id).and_then(|i| self.lines.get(i)),
            None => self.lines.iter().find(|line| line.id == id),
        }
    }

    /// Mutable access to one line. Drops the derived caches.
    pub fn line_mut(&mut self, id: LineId) -> Option<&mut Line> {
        let position = self.line_position(id)?;
        self.drop_caches();
        self.lines.get_mut(position)
    }

    /// The list position of line `id`.
    pub fn line_position(&self, id: LineId) -> Option<usize> {
        match self.caches.topology.get() {
            Some(topology) => topology.line_position(id),
            None => self.lines.iter().position(|line| line.id == id),
        }
    }

    /// The derived topology (slots, chains, components), built on first use
    /// after any change to the lines.
    pub fn topology(&self) -> &Topology {
        self.caches
            .topology
            .get_or_init(|| Arc::new(Topology::build(&self.lines)))
    }

    /// The topology behind an `Arc`, for code that must hold it while it
    /// mutates the project.
    pub fn topology_arc(&self) -> Arc<Topology> {
        self.topology();
        self.caches
            .topology
            .get()
            .map_or_else(|| Arc::new(Topology::build(&self.lines)), Arc::clone)
    }

    /// The shot-uuid index, built on first use after any change to the lines.
    pub fn shot_uuids(&self) -> &ShotUuidIndex {
        self.caches
            .shot_uuids
            .get_or_init(|| Arc::new(ShotUuidIndex::build(&self.lines)))
    }

    /// Run `f` while marking `self` as participating in an outer transaction
    /// whose owner holds the rollback snapshot `before` and will call
    /// [`Self::validate`] once on commit (for example `AppState::run_recorded_from`).
    ///
    /// Nested model operations (`apply_edit`, `run_op`, `combine_lines`,
    /// `run_plain`) reuse `before` (and the optional pre-edit `raw` layout)
    /// and skip redundant inner rollback clones and inner validations. Any
    /// [`Project::clone`] taken inside `f` clears the transaction slot so dry
    /// runs and probes stay fully standalone. An RAII guard always restores the
    /// previous slot even on panic or early error return.
    pub fn with_outer_tx<R>(
        &mut self,
        before: Arc<Project>,
        raw: Option<Arc<RawPositions>>,
        f: impl FnOnce(&mut Self) -> R,
    ) -> R {
        struct Guard<'a> {
            project: &'a mut Project,
            previous: Option<Box<OuterTx>>,
        }
        impl Drop for Guard<'_> {
            fn drop(&mut self) {
                self.project.tx.0 = self.previous.take();
            }
        }
        let previous = self.tx.0.replace(Box::new(OuterTx {
            before,
            raw,
            steps: 0,
        }));
        let guard = Guard {
            project: self,
            previous,
        };
        f(guard.project)
    }

    /// Raw positions of `self`, reusing the outer transaction's memoised
    /// `RawPositions` when no mutating step has run yet in the transaction.
    pub fn raw_positions_cached(&self) -> Arc<RawPositions> {
        if let Some(tx) = self.tx.0.as_deref() {
            if tx.steps == 0 {
                if let Some(raw) = &tx.raw {
                    return Arc::clone(raw);
                }
            }
        }
        Arc::new(self.raw_positions())
    }

    pub(super) fn has_outer_tx(&self) -> bool {
        self.tx.0.is_some()
    }

    /// The outer transaction's pre-edit snapshot, when no earlier mutating
    /// step has modified `self` yet (`steps == 0`).
    pub(super) fn outer_tx_before(&self) -> Option<Arc<Project>> {
        let tx = self.tx.0.as_deref()?;
        (tx.steps == 0).then(|| Arc::clone(&tx.before))
    }

    /// The closures skipped as across one shot before the active outer
    /// transaction began, so a later step in a batch sees what was already
    /// skipped before step 0.
    pub(super) fn outer_tx_skipped_before(&self) -> Option<Vec<ClosureId>> {
        let tx = self.tx.0.as_deref()?;
        if tx.before.closures.is_empty() {
            return Some(Vec::new());
        }
        if tx.steps == 0 {
            if let Some(raw) = tx.raw.as_deref() {
                return Some(tx.before.skipped_closure_ids(raw));
            }
        }
        let raw = tx.before.raw_positions();
        Some(tx.before.skipped_closure_ids(&raw))
    }

    /// Clear the pre-edit cached `RawPositions` on the active outer
    /// transaction before mutating `self`, so any post-mutation internal call
    /// (such as `sweep_orphan_closures` taking its own `anchor_snapshot`)
    /// computes fresh positions for the mutated state.
    pub(super) fn clear_outer_tx_raw(&mut self) {
        if let Some(tx) = self.tx.0.as_deref_mut() {
            tx.raw = None;
        }
    }

    /// Record that one mutating step has finished inside the outer transaction,
    /// invalidating the pre-transaction `before`/`raw` reuse for any later step
    /// of the same transaction (e.g. step 2+ of a `Batch`).
    pub fn note_outer_tx_step(&mut self) {
        if let Some(tx) = self.tx.0.as_deref_mut() {
            tx.steps += 1;
            tx.raw = None;
        }
    }

    /// Edit the comment of shot `index` on `line` without dropping `Topology`
    /// or `ShotUuidIndex`. Returns `false` if the line or shot does not exist.
    pub fn edit_shot_comment(
        &mut self,
        line: LineId,
        index: usize,
        comment: Option<String>,
    ) -> bool {
        let Some(pos) = self.line_position(line) else {
            return false;
        };
        let Some(shot) = self.lines.get_mut(pos).and_then(|l| l.shots.get_mut(index)) else {
            return false;
        };
        shot.comment = comment;
        true
    }

    /// Edit the credit of shot `index` on the line at list position `position`
    /// without dropping `Topology` or `ShotUuidIndex`.
    pub fn edit_shot_credit_at(
        &mut self,
        position: usize,
        index: usize,
        credit: Option<Arc<SurveyCredit>>,
    ) -> bool {
        let Some(shot) = self
            .lines
            .get_mut(position)
            .and_then(|l| l.shots.get_mut(index))
        else {
            return false;
        };
        shot.credit = credit;
        true
    }

    /// Assign every line in `line_ids` to `section` (`None`: ungroup) without
    /// dropping `Topology` or `ShotUuidIndex`.
    pub fn set_lines_section(&mut self, line_ids: &[LineId], section: Option<SectionId>) {
        if line_ids.is_empty() {
            return;
        }
        let moving: std::collections::HashSet<LineId> = line_ids.iter().copied().collect();
        for line in &mut self.lines {
            if moving.contains(&line.id) {
                line.section_id = section;
            }
        }
    }

    /// Recolour every line belonging to `section` to `color` without dropping
    /// `Topology` or `ShotUuidIndex`. Returns `true` if any line changed.
    pub fn set_section_lines_color(&mut self, section: SectionId, color: &str) -> bool {
        let mut changed = false;
        for line in &mut self.lines {
            if line.section_id == Some(section) && line.color != color {
                line.color.clear();
                line.color.push_str(color);
                changed = true;
            }
        }
        changed
    }

    /// Remove a line's hand move for `station` without dropping `Topology` or
    /// `ShotUuidIndex` (`hand_moves` does not feed either index). Clears any
    /// cached outer-transaction `RawPositions` when a hand move is removed.
    pub(super) fn remove_line_hand_move(&mut self, line: LineId, station: StationId) -> bool {
        let Some(pos) = self.line_position(line) else {
            return false;
        };
        let removed = self
            .lines
            .get_mut(pos)
            .is_some_and(|l| l.hand_moves.remove(&station).is_some());
        if removed {
            self.clear_outer_tx_raw();
        }
        removed
    }

    /// Edit metadata on the line at list position `position` without dropping
    /// `Topology` or `ShotUuidIndex`. Callers must not alter the line's id,
    /// `start`, or shot chain `(to, id, uuid)` (verified with `debug_assert!`
    /// in debug builds; id/start/shot-length changes drop caches defensively).
    /// Clears any cached outer-transaction `RawPositions` when
    /// `azimuth_reference` or `hand_moves` change.
    pub(super) fn edit_line_at_preserving_caches(
        &mut self,
        position: usize,
        edit: impl FnOnce(&mut Line),
    ) -> bool {
        let Some(line) = self.lines.get_mut(position) else {
            return false;
        };
        let id = line.id;
        let start = line.start;
        let shot_len = line.shots.len();
        let az_ref = line.azimuth_reference;
        let hand_moves_before = line.hand_moves.clone();
        #[cfg(debug_assertions)]
        let shot_chain_hash = {
            use std::hash::{Hash, Hasher};
            let mut h = std::collections::hash_map::DefaultHasher::new();
            for s in &line.shots {
                s.to.hash(&mut h);
                s.id.hash(&mut h);
                s.uuid.hash(&mut h);
            }
            h.finish()
        };
        edit(line);
        let geom_meta_changed =
            line.azimuth_reference != az_ref || line.hand_moves != hand_moves_before;
        let structural_changed =
            line.id != id || line.start != start || line.shots.len() != shot_len;
        #[cfg(debug_assertions)]
        {
            use std::hash::{Hash, Hasher};
            let mut h = std::collections::hash_map::DefaultHasher::new();
            for s in &line.shots {
                s.to.hash(&mut h);
                s.id.hash(&mut h);
                s.uuid.hash(&mut h);
            }
            debug_assert!(
                structural_changed || h.finish() == shot_chain_hash,
                "edit_line_at_preserving_caches mutated shot (to, id, uuid) without changing length"
            );
        }
        if structural_changed {
            self.drop_caches();
        } else if geom_meta_changed {
            self.clear_outer_tx_raw();
        }
        true
    }

    /// Replace the line at list position `position`, dropping `Topology` and
    /// `ShotUuidIndex` only if `(id, start, shot len, shot.to, shot.id, shot.uuid)`
    /// changed. Always clears any cached outer-transaction `RawPositions`.
    pub(super) fn replace_line_at_preserving_caches(&mut self, position: usize, replacement: Line) {
        let Some(existing) = self.lines.get_mut(position) else {
            return;
        };
        let topology_same = existing.id == replacement.id
            && existing.start == replacement.start
            && existing.shots.len() == replacement.shots.len()
            && existing
                .shots
                .iter()
                .zip(&replacement.shots)
                .all(|(a, b)| a.to == b.to && a.id == b.id && a.uuid == b.uuid);
        *existing = replacement;
        if topology_same {
            self.clear_outer_tx_raw();
        } else {
            self.drop_caches();
        }
    }

    /// Edit the values of shot `index` of the line at list position
    /// `position` (measurements and annotations) without dropping the
    /// derived caches: the topology and the shot-uuid index read only a
    /// shot's `to` and `uuid`. Should `edit` change either (or the session
    /// id), the caches are dropped after all. `false` when there is no such
    /// shot.
    pub(super) fn edit_shot_values(
        &mut self,
        position: usize,
        index: usize,
        edit: impl FnOnce(&mut Shot),
    ) -> bool {
        let Some(shot) = self
            .lines
            .get_mut(position)
            .and_then(|line| line.shots.get_mut(index))
        else {
            return false;
        };
        let (to, id, uuid) = (shot.to, shot.id, shot.uuid.clone());
        edit(shot);
        if shot.to != to || shot.id != id || shot.uuid != uuid {
            self.drop_caches();
        } else {
            self.clear_outer_tx_raw();
        }
        true
    }

    fn drop_caches(&mut self) {
        self.caches = Caches::default();
        self.clear_outer_tx_raw();
    }
}
