//! The undo/redo engine of the station-graph model: id-keyed changesets
//! (plan 8; guide in `docs/survey-model.md`, "Undo engine").
//!
//! A [`Changeset`] records what one history step changed, as before and
//! after images keyed by stable ids: stations by [`crate::StationId`], lines
//! by [`crate::LineId`], shots by uuid through per-line runs, closures,
//! datums, placements, Sections and the import hashes as list hunks, the
//! project's name, location and settings, the line order and the id
//! counters. It is captured generically ([`capture`]: no per-command code),
//! applied either way with preconditions ([`undo`], [`redo`]: a step refuses,
//! and changes nothing, unless the live project is exactly the recorded
//! state it starts from), and lands bit for bit on the recorded state.
//!
//! The persisted history entry ([`HistoryEntry`], [`encode_entry`],
//! [`decode_entry`]) wraps a changeset with its time, kind, record-time
//! label, references and preview rows; the forward `Command` is never
//! persisted. [`Digest`] reads what a history preview shows straight off the
//! changeset.

use std::fmt;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::{LineId, Section, StationId, SurveyCredit};

use super::{Counters, LoopClosure, Placement, Project, ProjectSettings, ZeroDatum};
use bits::Same;
use shots::{RunMode, Seg};

mod apply;
mod bits;
mod capture;
mod digest;
mod entry;
mod lines;
mod lists;
mod preview;
mod shape;
mod shots;
mod stations;
mod values;

#[cfg(any(test, feature = "test-support"))]
#[expect(
    clippy::panic,
    clippy::expect_used,
    clippy::missing_panics_doc,
    reason = "test support: a refused setup step is a broken test"
)]
pub mod testkit;

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and bit-exact float equality is what it checks"
)]
mod changeset_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod entry_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod preview_tests;
#[cfg(test)]
#[expect(
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod property_tests;

#[cfg(any(test, feature = "test-support"))]
pub use digest::{digest_call_count, reset_digest_call_count};
pub use digest::{
    AddedShot, Digest, LineField, LineFieldChange, LineSummary, ListDiff, ProjectField,
    ProjectFieldChange, ShotCellChange, StationField, StationFieldChange, MAX_LISTED_SHOTS,
};
pub use entry::{
    decode_entry, encode_entry, EntryError, EntryLimits, HistoryEntry, HistoryRefs, PreviewRow,
    RecordedPreview, HISTORY_FORMAT_VERSION, OLDEST_HISTORY_FORMAT_VERSION,
};
pub use preview::CreditChangeSummary;
pub use values::{ShotField, Val};

use lines::LineChange;
use lists::ListChange;
use stations::StationChanges;

/// Which way a step goes through a changeset.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// From the recorded AFTER state back to the BEFORE state.
    Undo,
    /// From the recorded BEFORE state to the AFTER state.
    Redo,
}

/// Why a step was refused. The project is left exactly as it was.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// The changeset breaks a structural rule (a damaged or hostile entry).
    Shape(String),
    /// A project field (name, location, creation time, settings) is not the
    /// recorded one.
    ProjectField(&'static str),
    /// A station is not the recorded one (or is there when it should not be).
    Station(StationId),
    /// The line order is not the recorded one.
    LineOrder,
    /// A line is not the recorded one: its content hash, length or a recorded
    /// field differs, or it is missing or unexpectedly present.
    Line(LineId),
    /// A copy run's anchor shot is not where the record has it.
    Anchor(LineId),
    /// A list (datums, placements, closures, Sections, import hashes) is not
    /// the recorded one.
    List(&'static str),
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let lead = "The project is not in the state this history step expects";
        match self {
            Self::Shape(why) => write!(f, "This history step is damaged: {why}"),
            Self::ProjectField(field) => write!(f, "{lead}: the project {field} differs"),
            Self::Station(id) => write!(f, "{lead}: station {id} differs"),
            Self::LineOrder => write!(f, "{lead}: the line order differs"),
            Self::Line(id) => write!(f, "{lead}: line {id} differs"),
            Self::Anchor(id) => write!(f, "{lead}: a shot of line {id} is not where expected"),
            Self::List(which) => write!(f, "{lead}: the {which} differ"),
        }
    }
}

impl std::error::Error for Refusal {}

/// One undo/redo step's changes (plan 8.1): images of the touched entities
/// only, keyed by stable ids. See the module docs.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Changeset {
    #[serde(default, skip_serializing_if = "ProjectChanges::is_empty")]
    pub(crate) project: ProjectChanges,
    #[serde(default, skip_serializing_if = "StationChanges::is_empty")]
    pub(crate) stations: StationChanges,
    /// The line list's order (ids), when lines were created, deleted or
    /// reordered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) order: Option<ListChange<LineId>>,
    /// Every line whose metadata or shots changed, ascending id.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) lines: Vec<LineChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) datums: Option<ListChange<ZeroDatum>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) placements: Option<ListChange<Placement>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) closures: Option<ListChange<LoopClosure>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) sections: Option<ListChange<Section>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) file_hashes: Option<ListChange<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) line_hashes: Option<ListChange<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) counters: Option<CounterChange>,
    /// The credits the shot rows and edits name, each once (plan 8.1).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) credits: Vec<Arc<SurveyCredit>>,
    /// In-memory only: whether this changeset was produced by [`capture`] in
    /// the current session and has not had its session state dropped.
    /// Deserialized (`decode_entry`) and `Default` changesets are `false` so
    /// untrusted inputs fail closed. Never persisted.
    #[serde(skip)]
    pub(crate) from_session: bool,
}

/// Which derived views a [`Changeset`] can invalidate, proved directly from
/// the recorded state delta rather than guessed from a command name.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DerivedImpact {
    /// Raw (measured) station layout (`Project::raw_positions`): topology,
    /// line order, datums, placements, closures, shot geometry, hand moves,
    /// and azimuth references.
    pub raw: bool,
    /// Closures Computed View (`Project::adjusted_positions_from`): everything
    /// in `raw`, plus per-line `quality` weights.
    pub adjusted: bool,
    /// Plan-mode gas reach field (`Project::gas_reach_field_wire_with`):
    /// everything in `raw`, plus `shot.kind`.
    pub gas: bool,
}

impl DerivedImpact {
    /// No derived geometry or reachability view is affected (pure descriptive,
    /// naming, comment, color, section, credit, validation-threshold, or
    /// surface-elevation changes).
    pub const NONE: Self = Self {
        raw: false,
        adjusted: false,
        gas: false,
    };

    /// Every derived geometry and reachability view is affected.
    pub const ALL: Self = Self {
        raw: true,
        adjusted: true,
        gas: true,
    };

    /// Fold another step's impact into this one.
    pub fn merge(&mut self, other: Self) {
        self.raw |= other.raw;
        self.adjusted |= other.adjusted;
        self.gas |= other.gas;
    }

    /// Whether any derived view is affected.
    pub fn any(self) -> bool {
        self.raw || self.adjusted || self.gas
    }
}

impl Changeset {
    /// Whether the step changed nothing (a capture of two equal states).
    pub fn is_empty(&self) -> bool {
        self.project.is_empty()
            && self.stations.is_empty()
            && self.order.is_none()
            && self.lines.is_empty()
            && self.datums.is_none()
            && self.placements.is_none()
            && self.closures.is_none()
            && self.sections.is_none()
            && self.file_hashes.is_none()
            && self.line_hashes.is_none()
            && self.counters.is_none()
    }

    /// Whether this changeset was captured from an in-session transition
    /// ([`capture`]) rather than decoded from persisted data (or stripped via
    /// [`Self::forget_session_ids`]).
    ///
    /// Unlike [`Self::has_session_ids`], this is `true` for every in-session
    /// edit, including edits that do not touch any line's shot list (station
    /// renames, comments, placements/moves, line metadata, project settings,
    /// datums, closures, Sections).
    pub fn is_from_session(&self) -> bool {
        self.from_session
    }

    /// Whether any line side in this changeset carries in-memory session shot
    /// ids (`ShotSide.hint`).
    ///
    /// Test-only: in-session edits that do not change any line's shot list
    /// have no shot sides and therefore return `false`. Production code must
    /// use [`Self::is_from_session`] (or `UndoEntry::origin`) to distinguish
    /// in-session entries from file-decoded ones.
    #[cfg(any(test, feature = "test-support"))]
    pub fn has_session_ids(&self) -> bool {
        self.lines.iter().any(|l| {
            l.before.as_ref().is_some_and(|s| s.hint.is_some())
                || l.after.as_ref().is_some_and(|s| s.hint.is_some())
        })
    }

    /// Drop in-memory session state (shot id hints and session origin), as a
    /// persisted round trip does.
    pub fn forget_session_ids(&mut self) {
        self.from_session = false;
        for line in &mut self.lines {
            for side in [&mut line.before, &mut line.after].into_iter().flatten() {
                side.hint = None;
            }
        }
    }

    /// Which derived views (`RawPositions`, `AdjustedPositions`, `GasReachField`)
    /// this changeset can affect, proved directly from the recorded state delta.
    ///
    /// Conservative on any structural, topological, ordering, closure, datum,
    /// placement, azimuth-reference, hand-move, or shot-measurement change.
    /// Purely descriptive edits (station names/comments/external/archived,
    /// line names/colors/directions/sections/legacy surveyor & date, cave
    /// sections, shot comments/walls/markers/temperature/credits, project
    /// name/location/validation thresholds/surface elevation, import hashes,
    /// and counters alone) return [`DerivedImpact::NONE`].
    pub fn derived_impact(&self) -> DerivedImpact {
        if self.order.is_some()
            || self.datums.is_some()
            || self.placements.is_some()
            || self.closures.is_some()
            || !self.stations.add.is_empty()
            || !self.stations.del.is_empty()
        {
            return DerivedImpact::ALL;
        }
        if let Some(settings) = &self.project.settings {
            if !settings
                .0
                .default_azimuth_reference
                .same(&settings.1.default_azimuth_reference)
            {
                return DerivedImpact::ALL;
            }
        }
        let mut impact = DerivedImpact::NONE;
        for line in &self.lines {
            if line.meta.az.is_some() || line.meta.start.is_some() || line.meta.hand.is_some() {
                return DerivedImpact::ALL;
            }
            if line.meta.q.is_some() {
                impact.adjusted = true;
            }
            if line.before.is_some() || line.after.is_some() {
                let (Some(before), Some(after)) = (&line.before, &line.after) else {
                    return DerivedImpact::ALL;
                };
                if before.line.is_some() || after.line.is_some() || before.n != after.n {
                    return DerivedImpact::ALL;
                }
                fn in_place_run(
                    side: &shots::ShotSide,
                    line_id: LineId,
                ) -> Option<&shots::CopyRun> {
                    if side.s.len() != 1 {
                        return None;
                    }
                    match side.s.first()? {
                        Seg::Copy(run)
                            if run.line == line_id
                                && run.mode == RunMode::Forward
                                && run.at == 0
                                && run.n == side.n =>
                        {
                            Some(run)
                        }
                        _ => None,
                    }
                }
                let (Some(before_run), Some(after_run)) =
                    (in_place_run(before, line.id), in_place_run(after, line.id))
                else {
                    return DerivedImpact::ALL;
                };
                for field in before_run.edits.fields().chain(after_run.edits.fields()) {
                    match field {
                        ShotField::To
                        | ShotField::Length
                        | ShotField::AzimuthIn
                        | ShotField::AzimuthOut
                        | ShotField::DepthIn
                        | ShotField::DepthOut
                        | ShotField::PitchIn
                        | ShotField::PitchOut => return DerivedImpact::ALL,
                        ShotField::Kind => impact.gas = true,
                        ShotField::Left
                        | ShotField::Right
                        | ShotField::Up
                        | ShotField::Down
                        | ShotField::Comment
                        | ShotField::Marker
                        | ShotField::Temperature
                        | ShotField::Credit => {}
                    }
                }
            }
        }
        impact
    }

    /// Every number finite (the encoder refuses a non-finite one; a valid
    /// model holds none).
    pub(crate) fn finite(&self) -> bool {
        let lists_ok = self.datums.as_ref().is_none_or(|l| {
            l.side(false).chain(l.side(true)).all(|d| {
                [d.gps.latitude, d.gps.longitude, d.gps.depth_reference]
                    .iter()
                    .all(|v| v.is_finite())
                    && d.accuracy_m.is_none_or(f64::is_finite)
                    && d.correction.is_none_or(|c| c.iter().all(|v| v.is_finite()))
            })
        }) && self.placements.as_ref().is_none_or(|l| {
            l.side(false)
                .chain(l.side(true))
                .all(|p| p.x.is_finite() && p.y.is_finite())
        });
        let lines_ok = self.lines.iter().all(|line| {
            line.meta.finite()
                && [&line.before, &line.after]
                    .into_iter()
                    .flatten()
                    .all(shape::side_finite)
        });
        lists_ok && lines_ok && self.project.finite()
    }
}

/// Capture the changes from `before` to `after`: diff after the command's
/// full epilogue, field-level images for the touched entities only. Generic:
/// no per-command code. Lines are compared by cheap bitwise equality first;
/// only the lines that differ are diffed shot by shot.
///
/// The returned changeset is marked as captured in the current session
/// (`is_from_session() == true`). Callers that record it into an undo stack
/// must validate both endpoints first (e.g. via `Project::validate()`), because
/// in-session undo/redo steps rely on that precondition rather than cloning
/// and re-validating the full survey on every step.
pub fn capture(before: &Project, after: &Project) -> Changeset {
    capture::capture(before, after)
}

/// Step `project` back through `changes`: the live project must be the
/// recorded AFTER state (on everything the changeset touches); otherwise the
/// step is refused and the project is left untouched. Counters are left at
/// `max(live, recorded)`, so an id once handed out is not handed out again.
pub fn undo(project: &mut Project, changes: &Changeset) -> Result<(), Refusal> {
    apply::apply(project, changes, Direction::Undo)
}

/// Step `project` forward through `changes`: the mirror of [`undo`] (the
/// live project must be the recorded BEFORE state).
pub fn redo(project: &mut Project, changes: &Changeset) -> Result<(), Refusal> {
    apply::apply(project, changes, Direction::Redo)
}

/// [`undo`] or [`redo`] by `direction`.
pub fn step(
    project: &mut Project,
    changes: &Changeset,
    direction: Direction,
) -> Result<(), Refusal> {
    apply::apply(project, changes, direction)
}

/// The project fields a step can change.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProjectChanges {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) location: Option<(Option<String>, Option<String>)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) created: Option<(DateTime<Utc>, DateTime<Utc>)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) settings: Option<Box<(ProjectSettings, ProjectSettings)>>,
}

impl ProjectChanges {
    pub(crate) fn is_empty(&self) -> bool {
        self.name.is_none()
            && self.location.is_none()
            && self.created.is_none()
            && self.settings.is_none()
    }

    fn finite(&self) -> bool {
        self.settings.as_ref().is_none_or(|pair| {
            [&pair.0, &pair.1].iter().all(|s| {
                let v = &s.validation;
                [
                    v.warn_shot_length_min,
                    v.warn_shot_length_max,
                    v.warn_depth_change_per_shot_max,
                    v.warn_azimuth_deviation_max,
                    v.azimuth_diff_threshold,
                    v.pitch_diff_threshold,
                    v.inclination_depth_diff_threshold,
                ]
                .iter()
                .all(|x| x.is_finite())
                    && s.surface_elevation.is_none_or(f64::is_finite)
                    && s.default_azimuth_reference
                        .is_none_or(|r| r.correction.is_finite())
            })
        })
    }
}

/// The id counters on both sides, `[[station, closure, section, line], ...]`.
/// Applied as `max(live, recorded)`: ids are never handed out twice.
/// Deserializes both legacy 3-element arrays (defaulting `line` to `0`) and
/// 4-element arrays so existing persisted history entries remain readable.
#[derive(Debug, Clone, Copy, Serialize)]
pub(crate) struct CounterChange(pub(crate) [u64; 4], pub(crate) [u64; 4]);

struct CounterValues([u64; 4]);

impl<'de> Deserialize<'de> for CounterValues {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        use serde::de::{Error, SeqAccess, Visitor};
        struct Values;
        impl<'de> Visitor<'de> for Values {
            type Value = CounterValues;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("three or four counter values")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut values = [0; 4];
                for (i, slot) in values[..3].iter_mut().enumerate() {
                    *slot = seq
                        .next_element()?
                        .ok_or_else(|| A::Error::invalid_length(i, &self))?;
                }
                if let Some(line) = seq.next_element()? {
                    values[3] = line;
                    if seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
                        return Err(A::Error::invalid_length(5, &self));
                    }
                }
                Ok(CounterValues(values))
            }
        }
        d.deserialize_seq(Values)
    }
}

impl<'de> Deserialize<'de> for CounterChange {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let (a, b): (CounterValues, CounterValues) = Deserialize::deserialize(d)?;
        Ok(Self(a.0, b.0))
    }
}

impl CounterChange {
    pub(crate) fn of(counters: &Counters) -> [u64; 4] {
        [
            u64::from(counters.next_station_id),
            counters.next_closure_id,
            u64::from(counters.next_section_id),
            u64::from(counters.next_line_id),
        ]
    }

    /// The counters a step in `direction` leaves: each the larger of the live
    /// value and the recorded target.
    pub(crate) fn stepped(&self, live: &Counters, direction: Direction) -> Counters {
        let target = match direction {
            Direction::Undo => self.0,
            Direction::Redo => self.1,
        };
        let station = u32::try_from(target[0]).unwrap_or(u32::MAX);
        let section = u32::try_from(target[2]).unwrap_or(u32::MAX);
        let line = u32::try_from(target[3]).unwrap_or(u32::MAX);
        Counters {
            next_station_id: live.next_station_id.max(station),
            next_line_id: live.next_line_id.max(line),
            next_closure_id: live.next_closure_id.max(target[1]),
            next_section_id: live.next_section_id.max(section),
        }
    }
}
