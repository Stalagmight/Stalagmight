//! Salvage (plan 6.6): open a file that parses but breaks the model
//! invariants, and repair a copy as best it can. Every repair is counted, and
//! the first repairs are listed. Nothing here runs on a normal open.
//!
//! Repairs run in stages, earliest first, re-validating after each pass: ids,
//! then references, then chains / orphans / cycles, then anchors and
//! closures, then names and counters. A later stage only sees a model whose
//! earlier invariants hold, so repairs never fight each other.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt;

use crate::models::survey::{
    ClosureEnd, ClosureId, ClosureStrategy, CounterKind, LoopClosure, Placement, Project, Station,
    Violation, MAX_CLOSURE_ID,
};
use crate::models::{LineId, SectionId, StationId, MAX_LINE_ID, MAX_SECTION_ID, MAX_STATION_ID};

use super::decode::parse;
use super::error::DecodeError;
use super::types::{DecodeNote, DecodeOptions, Extras, Limit};
use super::EncodeError;

mod ids;

/// Bound repeated dependency changes across stages and the legacy upgrade.
/// Each round processes an entire class of damage, independent of its size.
const MAX_ROUNDS: usize = 32;

const MAX_REPAIRS: usize = 10_000;

fn display_name(name: &str) -> String {
    crate::models::sanitize_display_text(&name[..name.floor_char_boundary(128)], 128)
}

/// One repair salvage made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Repair {
    ClearedProjectId,
    ReplacedSectionColor {
        section: SectionId,
    },
    /// A second station record with the same id was dropped.
    DroppedDuplicateStation {
        id: StationId,
    },
    /// A station's id was out of range and got a fresh one.
    RenumberedStation {
        from: StationId,
        to: StationId,
    },
    /// A line with a repeated or out-of-range id got a fresh one.
    RenumberedLine {
        from: LineId,
        to: LineId,
    },
    /// A line had a repeated id and no fresh id was left.
    DroppedLine {
        id: LineId,
    },
    RenumberedClosure {
        from: ClosureId,
        to: ClosureId,
    },
    RenumberedSection {
        from: SectionId,
        to: SectionId,
    },
    /// An archived station (RS 3) whose id collides or is out of range was
    /// dropped: its name and comment are lost.
    DroppedArchived {
        station: StationId,
        archived: StationId,
    },
    /// A repeated reference to a line was removed from an archived station.
    UnnamedArchivedLine {
        station: StationId,
        archived: StationId,
        line: LineId,
    },
    /// An archived station whose last line a repair took (a stale line, or
    /// A3's) names no line any more: it is history (A5), so nothing brings
    /// its name and comment back (data review finding data-7).
    ArchivedBecameHistory {
        station: StationId,
        archived: StationId,
    },
    /// A6: an archived station whose owner (`into`) named no other archived
    /// station of its station, a history one, or one archived under it
    /// again: it is archived under the station's own identity now, so a
    /// Detach of its lines gives it back on its own (RS-FX4).
    ArchivedOwnerCleared {
        station: StationId,
        archived: StationId,
    },
    /// A4: a station with no native line took back the archived identity
    /// naming its lines (RS 4.3); its own became history.
    RestoredArchived {
        from: StationId,
        to: StationId,
    },
    /// C1 or C2: a loop closure no longer archives an end (RS 5.4).
    UnarchivedClosure {
        id: ClosureId,
    },
    DroppedIgnoredWarnings {
        count: usize,
    },
    ReMintedShotUuid {
        line: LineId,
        index: usize,
        uuid: String,
    },
    /// A line referenced a station with no record; one was created.
    CreatedStation {
        id: StationId,
    },
    /// A chain station was replaced by a fresh one (a repeated station, or a
    /// reference no record can be created for).
    ReplacedChainStation {
        line: LineId,
        index: usize,
        from: StationId,
        to: StationId,
    },
    DroppedDatum {
        station: StationId,
    },
    DroppedPlacement {
        station: StationId,
    },
    DroppedClosure {
        id: ClosureId,
    },
    /// Stale `via` hints cleared and hand moves dropped.
    ClearedAttachments {
        vias: usize,
        hand_moves: usize,
    },
    ClearedSection {
        line: LineId,
        section: SectionId,
    },
    /// A station on no line was dropped.
    DroppedStation {
        id: StationId,
    },
    /// A shot that closed a loop now ends at a new station, tied to the old
    /// one by a `Batch` closure.
    BrokeCycle {
        line: LineId,
        index: usize,
        station: StationId,
        new_station: StationId,
        closure: ClosureId,
    },
    /// A piece without an anchor got a placement at the origin (where the
    /// solver lays an unanchored piece out, so nothing moves).
    AddedPlacement {
        station: StationId,
    },
    RenamedStation {
        id: StationId,
        name: String,
    },
    /// A Section named like an earlier one got the first free `name (n)`.
    RenamedSection {
        id: SectionId,
        name: String,
    },
    RaisedCounter {
        counter: CounterKind,
        to: u64,
    },
    /// A counter past its id space was set to the bound (ids used up).
    LoweredCounter {
        counter: CounterKind,
        to: u64,
    },
}

impl fmt::Display for Repair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DroppedDuplicateStation { id } => write!(f, "dropped a second station {id}"),
            Self::RenumberedStation { from, to } => write!(f, "station {from} is now {to}"),
            Self::ClearedProjectId => f.write_str("cleared the invalid project id"),
            Self::ReplacedSectionColor { section } => {
                write!(f, "replaced the invalid color of Section {section}")
            }
            Self::RenumberedLine { from, to } => write!(f, "a line {from} is now line {to}"),
            Self::DroppedLine { id } => write!(f, "dropped a second line {id}"),
            Self::RenumberedClosure { from, to } => write!(f, "a closure {from} is now {to}"),
            Self::RenumberedSection { from, to } => write!(f, "Section {from} is now {to}"),
            Self::DroppedArchived { station, archived } => write!(
                f,
                "dropped archived station {archived} of station {station} (its name and comment \
                 are lost)"
            ),
            Self::UnnamedArchivedLine {
                station,
                archived,
                line,
            } => write!(
                f,
                "removed a repeated reference to line {line} from archived station {archived} of station {station}"
            ),
            Self::ArchivedBecameHistory { station, archived } => write!(
                f,
                "archived station {archived} of station {station} names no line any more (its \
                 name and comment can no longer be brought back)"
            ),
            Self::ArchivedOwnerCleared { station, archived } => write!(
                f,
                "archived station {archived} of station {station} is now archived under station \
                 {station} itself (the station it was archived under was missing, kept only for \
                 its Station ID, or archived under it in turn)"
            ),
            Self::RestoredArchived { from, to } => write!(
                f,
                "station {from} shows its archived station {to} again (its own is kept as history)"
            ),
            Self::UnarchivedClosure { id } => {
                write!(f, "closure {id} no longer shows one end as the other")
            }
            Self::DroppedIgnoredWarnings { count } => {
                let plural = if *count == 1 { "" } else { "s" };
                write!(f, "dropped {count} ignored warning{plural} for duplicate shot IDs")
            }
            Self::ReMintedShotUuid { line, index, uuid } => {
                write!(f, "shot {index} of line {line} has the new uuid {uuid}")
            }
            Self::CreatedStation { id } => write!(f, "created the missing station {id}"),
            Self::ReplacedChainStation {
                line,
                index,
                from,
                to,
            } => write!(
                f,
                "station {index} of line {line} is the new station {to} instead of {from}"
            ),
            Self::DroppedDatum { station } => write!(f, "dropped a datum at station {station}"),
            Self::DroppedPlacement { station } => {
                write!(f, "dropped a placement at station {station}")
            }
            Self::DroppedClosure { id } => write!(f, "dropped closure {id}"),
            Self::ClearedAttachments { vias, hand_moves } => write!(
                f,
                "cleared {vias} stale attachment(s) and {hand_moves} hand move(s)"
            ),
            Self::ClearedSection { line, section } => {
                write!(f, "line {line} left the missing Section {section}")
            }
            Self::DroppedStation { id } => write!(f, "dropped station {id}, which was on no line"),
            Self::BrokeCycle {
                line,
                index,
                station,
                new_station,
                closure,
            } => write!(
                f,
                "shot {index} of line {line} now ends at the new station {new_station}, tied to \
                 {station} by closure {closure} and shown as it"
            ),
            Self::AddedPlacement { station } => {
                write!(f, "placed the piece of station {station} at the origin")
            }
            Self::RenamedStation { id, name } => write!(f, "station {id} is now named {name:?}"),
            Self::RenamedSection { id, name } => write!(f, "Section {id} is now named {name:?}"),
            Self::RaisedCounter { counter, to } | Self::LoweredCounter { counter, to } => {
                write!(f, "the next {counter} id is now {to}")
            }
        }
    }
}

/// What salvage did.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SalvageReport {
    /// Why the file could not be read at all (no project then).
    pub error: Option<DecodeError>,
    /// The first repairs, with lost warning preferences given priority.
    pub repairs: Vec<Repair>,
    pub omitted_repairs: usize,
    /// A plan anchor may name a reused station, line or shot identity.
    pub recycled_ids: bool,
    /// Hidden Sections may refer to a different Section after renumbering.
    pub renumbered_sections: bool,
    #[cfg(test)]
    pub(super) passes: usize,
    /// Violations left when salvage gave up (no project then).
    pub remaining: Vec<Violation>,
    /// The file's extras, without obsolete undo history on a repaired copy.
    pub extras: Option<Extras>,
    pub notes: Vec<DecodeNote>,
    /// What the load-time upgrade did, for a file an earlier build of
    /// version 2 wrote (RS 8.2): the repaired project is the upgraded one.
    pub upgrade: Option<super::UpgradeReport>,
}

impl SalvageReport {
    pub fn repair_count(&self) -> usize {
        self.repairs.len() + self.omitted_repairs
    }

    pub(super) fn push(&mut self, repair: Repair) {
        // Keep lost warning preferences visible even when earlier repairs fill the dialog.
        let priority = matches!(repair, Repair::DroppedIgnoredWarnings { .. });
        if self.repairs.len() == MAX_REPAIRS {
            self.omitted_repairs += 1;
            if !priority {
                return;
            }
            self.repairs.pop();
        }
        if priority {
            self.repairs.insert(0, repair);
        } else {
            self.repairs.push(repair);
        }
    }
}

#[cfg(test)]
pub(super) fn run_with_cap(bytes: &[u8], byte_cap: usize) -> (Option<Project>, SalvageReport) {
    let options = DecodeOptions::default();
    run_parsed(
        parse(bytes, &options),
        &DecodeOptions {
            max_file_bytes: byte_cap as u64,
            ..options
        },
    )
}

pub(super) fn run_with_options(
    bytes: &[u8],
    options: &DecodeOptions,
) -> (Option<Project>, SalvageReport) {
    let parsed = options.in_time().and_then(|()| parse(bytes, options));
    run_parsed(parsed, options)
}

pub(super) fn run_parsed(
    parsed: Result<super::decode::RawDoc, DecodeError>,
    options: &DecodeOptions,
) -> (Option<Project>, SalvageReport) {
    let mut report = SalvageReport::default();
    let doc = match parsed.and_then(|doc| options.in_time().map(|()| doc)) {
        Ok(doc) => doc,
        Err(error) => {
            report.error = Some(error);
            return (None, report);
        }
    };
    // Newer-version / read-only files must never be mutated by salvage: a
    // newer required feature or tier-1 record field may explain any violation
    // and salvage would silently strip data this build does not understand
    // (ROBUST-08).
    if let Some(reason) = &doc.extras.read_only {
        report.error = Some(if !reason.unknown_features.is_empty() {
            DecodeError::NewerFeatures {
                features: reason.unknown_features.clone(),
                violations: Vec::new(),
            }
        } else {
            DecodeError::BadValue {
                at: "the file".to_string(),
                message: reason.to_string(),
            }
        });
        report.extras = Some(doc.extras);
        report.notes = doc.notes;
        return (None, report);
    }
    let ids = ids::AnchorIds::new(&doc);
    let earlier = doc.earlier;
    let (mut project, mut extras, notes) = match doc.assemble(Some(&mut report)) {
        Ok(parts) => parts,
        Err(error) => {
            report.error = Some(error);
            return (None, report);
        }
    };
    // Compare both saved and inferred counters against all references,
    // including the ones a repair will discard before the next edit.
    report.recycled_ids = ids.stations.would_reuse(project.counters.next_station_id)
        || ids.lines.would_reuse(project.counters.next_line_id);
    report.notes = notes;
    // The old undo entries describe the damaged graph and cannot be replayed.
    extras.history = super::History::default();
    let result = repair(
        &mut project,
        ids,
        earlier,
        &mut extras,
        &mut report,
        options,
    );
    report.extras = Some(extras);
    match result {
        Ok(true) => (Some(project), report),
        Ok(false) => (None, report),
        Err(error) => {
            report.error = Some(error);
            (None, report)
        }
    }
}

fn repair(
    project: &mut Project,
    mut ids: ids::AnchorIds,
    mut earlier: bool,
    extras: &mut Extras,
    report: &mut SalvageReport,
    options: &DecodeOptions,
) -> Result<bool, DecodeError> {
    for _ in 0..MAX_ROUNDS {
        let plan = Plan::of(project, earlier, options)?;
        if plan.stage == Stage::Done {
            if earlier {
                // Settle per-line names only after repairing the original graph.
                earlier = false;
                report.upgrade = Some(super::upgrade::run(project, &|| options.in_time())?);
                continue;
            }
            // Canonical spelling, generated records and upgrade metadata all
            // contribute to the output limits, even for a tiny input.
            let validated =
                super::ValidatedProject::validate_with_deadline(project, options.deadline)?;
            options.in_time()?;
            super::encode::check_salvage_output(validated, extras, options)
                .map_err(output_error)?;
            options.in_time()?;
            return Ok(true);
        }
        let before = report.repair_count();
        #[cfg(test)]
        {
            report.passes += 1;
        }
        plan.apply(project, &mut ids, extras, report, options)?;
        if report.repair_count() == before {
            break;
        }
    }
    report.remaining = project
        .validate_with_deadline(options.deadline, |_| true)
        .ok_or(DecodeError::DeadlinePassed)?;
    if report.remaining.is_empty() {
        return Err(DecodeError::BadValue {
            at: "salvage".into(),
            message: "repair budget exhausted".into(),
        });
    }
    Ok(false)
}

fn output_error(error: EncodeError) -> DecodeError {
    match error {
        EncodeError::Original(error) => error,
        EncodeError::TooComplex { limit, max } => DecodeError::TooComplex { limit, max },
        EncodeError::TooLarge { cap, .. } => DecodeError::RepairedTooLarge { max: cap as u64 },
        other => DecodeError::BadValue {
            at: "the repaired survey".into(),
            message: other.to_string(),
        },
    }
}

/// The first mention of a line owns it, even if the same record repeats it.
fn unname_repeats(
    p: &mut Project,
    station: StationId,
    repairs: &mut SalvageReport,
    options: &DecodeOptions,
) -> Result<(), DecodeError> {
    let poll = options.record_poll();
    let Some(s) = p.stations.get_mut(&station) else {
        return Ok(());
    };
    let mut named = HashSet::new();
    for record in &mut s.archived {
        poll()?;
        let archived = record.id;
        let before = record.lines.len();
        retain_checked(&mut record.lines, |&mut line| {
            poll()?;
            let first = named.insert(line);
            if !first {
                repairs.push(Repair::UnnamedArchivedLine {
                    station,
                    archived,
                    line,
                });
            }
            Ok(first)
        })?;
        if before > 0 && record.lines.is_empty() {
            repairs.push(Repair::ArchivedBecameHistory { station, archived });
        }
    }
    Ok(())
}

/// The repair stage a violation belongs to.
#[derive(Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
enum Stage {
    Ids,
    Uuids,
    Restore,
    References,
    Native,
    Repeats,
    Forest,
    Anchors,
    Metadata,
    #[default]
    Done,
}

fn stage(v: &Violation) -> Stage {
    match v {
        Violation::StationKeyMismatch { .. }
        | Violation::IdOutOfRange { .. }
        | Violation::ArchivedIdCollision { .. }
        | Violation::ArchivedIdOutOfRange { .. }
        | Violation::DuplicateLineId { .. }
        | Violation::DuplicateClosureId { .. }
        | Violation::DuplicateSectionId { .. } => Stage::Ids,
        Violation::InvalidShotUuid { .. } | Violation::DuplicateShotUuid { .. } => Stage::Uuids,
        Violation::DanglingLineStart { .. } | Violation::DanglingShotTarget { .. } => {
            Stage::Restore
        }
        Violation::DanglingDatumStation { .. }
        | Violation::DanglingPlacementStation { .. }
        | Violation::DanglingClosureEnd { .. }
        | Violation::StaleDatumVia { .. }
        | Violation::StaleClosureVia { .. }
        | Violation::StaleArchivedLine { .. }
        | Violation::LineNamedTwice { .. }
        | Violation::DanglingArchivedOwner { .. }
        | Violation::ArchivedUnderHistory { .. }
        | Violation::ArchivedOwnerCycle { .. }
        | Violation::ArchivedOwnerOutOfOrder { .. }
        | Violation::HandMoveOffLine { .. }
        | Violation::DanglingSection { .. } => Stage::References,
        Violation::NoNativeLine { .. } => Stage::Native,
        Violation::RepeatedStationInChain { .. } => Stage::Repeats,
        Violation::OrphanStation { .. } | Violation::Cycle { .. } => Stage::Forest,
        Violation::UnanchoredComponent { .. }
        | Violation::ExtraPlacement { .. }
        | Violation::PlacementInDatumComponent { .. }
        | Violation::ClosureSelfLoop { .. }
        | Violation::ClosureAcrossUnplacedPieces { .. }
        | Violation::StationArchivedTwice { .. }
        | Violation::ClosureArchiveCycle { .. } => Stage::Anchors,
        Violation::DuplicateStationName { .. }
        | Violation::DuplicateSectionName { .. }
        | Violation::CounterNotAbove { .. }
        | Violation::CounterOutOfRange { .. }
        | Violation::NonFinite { .. }
        | Violation::OutOfBounds { .. }
        | Violation::TooManyShots { .. }
        | Violation::ExpandedCreditLimit(_)
        | Violation::TooManyCreditPeople { .. }
        | Violation::OversizedCreditPerson { .. }
        | Violation::InvalidProjectId { .. }
        | Violation::InvalidSectionColor { .. } => Stage::Metadata,
    }
}

/// Keep only edits for the earliest pending stage. The diagnostic display
/// limit never truncates the set of records to repair.
#[derive(Default)]
struct Plan {
    stage: Stage,
    uuids: BTreeSet<(LineId, usize)>,
    slots: Vec<(LineId, usize, StationId)>,
    drop_stations: Vec<StationId>,
    drop_datums: HashSet<usize>,
    drop_placements: HashSet<usize>,
    drop_closures: HashSet<ClosureId>,
    place: Vec<StationId>,
    clear_section: HashMap<LineId, SectionId>,
    owners: BTreeMap<StationId, HashSet<StationId>>,
    named_twice: BTreeSet<StationId>,
    stale: bool,
    normalise: bool,
    letter: bool,
    sections: bool,
    clear_project_id: bool,
    counters: Vec<(CounterKind, bool)>,
}

impl Plan {
    fn of(p: &Project, earlier: bool, options: &DecodeOptions) -> Result<Self, DecodeError> {
        let mut plan = Self::default();
        let complete = p.visit_violations(options.deadline, |v| {
            if earlier && super::upgrade::settles(&v) {
                return true;
            }
            let next = stage(&v);
            if next < plan.stage {
                plan = Self {
                    stage: next,
                    ..Self::default()
                };
            }
            if next == plan.stage {
                plan.note(v);
            }
            // Id repair walks the physical records directly.
            plan.stage != Stage::Ids
        });
        complete.then_some(plan).ok_or(DecodeError::DeadlinePassed)
    }

    fn note(&mut self, v: Violation) {
        match v {
            Violation::InvalidShotUuid { line, index, .. }
            | Violation::DuplicateShotUuid {
                second: (line, index),
                ..
            } => {
                self.uuids.insert((line, index));
            }
            Violation::DanglingLineStart { line, station } => self.slots.push((line, 0, station)),
            Violation::DanglingShotTarget {
                line,
                index,
                station,
            }
            | Violation::Cycle {
                line,
                index,
                to: station,
                ..
            } => self.slots.push((line, index + 1, station)),
            Violation::RepeatedStationInChain {
                line,
                station,
                second,
                ..
            } => self.slots.push((line, second, station)),
            Violation::OrphanStation { station } => self.drop_stations.push(station),
            Violation::DanglingDatumStation { datum, .. } => {
                self.drop_datums.insert(datum);
            }
            Violation::DanglingPlacementStation { placement, .. }
            | Violation::ExtraPlacement { placement, .. }
            | Violation::PlacementInDatumComponent { placement, .. } => {
                self.drop_placements.insert(placement);
            }
            Violation::DanglingClosureEnd { closure, .. }
            | Violation::ClosureSelfLoop { closure, .. }
            | Violation::ClosureAcrossUnplacedPieces { closure, .. } => {
                self.drop_closures.insert(closure);
            }
            Violation::StationArchivedTwice { .. } | Violation::ClosureArchiveCycle { .. } => {
                self.normalise = true;
            }
            Violation::StaleDatumVia { .. }
            | Violation::StaleClosureVia { .. }
            | Violation::StaleArchivedLine { .. }
            | Violation::HandMoveOffLine { .. } => self.stale = true,
            Violation::LineNamedTwice { station, .. } => {
                self.named_twice.insert(station);
            }
            Violation::DanglingArchivedOwner {
                station, archived, ..
            }
            | Violation::ArchivedUnderHistory {
                station, archived, ..
            }
            | Violation::ArchivedOwnerCycle { station, archived }
            | Violation::ArchivedOwnerOutOfOrder {
                station, archived, ..
            } => {
                self.owners.entry(station).or_default().insert(archived);
            }
            Violation::DanglingSection { line, section } => {
                self.clear_section.insert(line, section);
            }
            Violation::UnanchoredComponent { lowest_station } => self.place.push(lowest_station),
            Violation::DuplicateStationName { .. } => self.letter = true,
            Violation::DuplicateSectionName { .. } | Violation::InvalidSectionColor { .. } => {
                self.sections = true;
            }
            Violation::CounterNotAbove { counter, .. } => self.counters.push((counter, true)),
            Violation::CounterOutOfRange { counter, .. } => self.counters.push((counter, false)),
            Violation::InvalidProjectId { .. } => self.clear_project_id = true,
            // Whole-stage repairs and violations for which no value can be inferred.
            _ => {}
        }
    }

    fn apply(
        self,
        p: &mut Project,
        ids: &mut ids::AnchorIds,
        extras: &mut Extras,
        repairs: &mut SalvageReport,
        options: &DecodeOptions,
    ) -> Result<(), DecodeError> {
        match self.stage {
            Stage::Ids => ids::repair(p, ids, repairs, options)?,
            Stage::Uuids => remint(p, &self.uuids, extras, repairs, options)?,
            Stage::Native => {
                for r in p.restore_archived_identities() {
                    repairs.push(Repair::RestoredArchived {
                        from: r.old,
                        to: r.new,
                    });
                }
            }
            Stage::Restore | Stage::Repeats | Stage::Forest => {
                for id in self.drop_stations {
                    p.stations.remove(&id);
                    repairs.push(Repair::DroppedStation { id });
                }
                repair_slots(
                    p,
                    self.stage,
                    self.slots,
                    &mut ids.stations,
                    repairs,
                    options,
                )?;
            }
            Stage::Metadata => {
                if self.letter {
                    p.visit_letter_collisions(
                        BTreeSet::new,
                        &|| options.in_time(),
                        |id, _, _, _, to| {
                            repairs.push(Repair::RenamedStation {
                                id,
                                name: display_name(to),
                            });
                        },
                    )?;
                }
                if self.sections {
                    fix_sections(p, repairs, options)?;
                }
                if self.clear_project_id {
                    p.id = None;
                    repairs.push(Repair::ClearedProjectId);
                }
                for (counter, raise) in self.counters {
                    repairs.recycled_ids |=
                        matches!(counter, CounterKind::Station | CounterKind::Line);
                    if raise {
                        raise_counter(p, counter, repairs);
                    } else {
                        lower_counter(p, counter, repairs);
                    }
                }
            }
            Stage::References | Stage::Anchors => self.attachments(p, repairs, options)?,
            Stage::Done => {}
        }
        Ok(())
    }

    fn attachments(
        self,
        p: &mut Project,
        repairs: &mut SalvageReport,
        options: &DecodeOptions,
    ) -> Result<(), DecodeError> {
        let poll = options.record_poll();
        for station in self.named_twice {
            poll()?;
            unname_repeats(p, station, repairs, options)?;
        }
        for (station, ids) in self.owners {
            poll()?;
            if let Some(s) = p.stations.get_mut(&station) {
                for record in &mut s.archived {
                    poll()?;
                    if ids.contains(&record.id) && record.into.take().is_some() {
                        repairs.push(Repair::ArchivedOwnerCleared {
                            station,
                            archived: record.id,
                        });
                    }
                }
            }
        }
        if !self.clear_section.is_empty() {
            for line in p.lines_mut() {
                poll()?;
                if let Some(&section) = self.clear_section.get(&line.id) {
                    line.section_id = None;
                    repairs.push(Repair::ClearedSection {
                        line: line.id,
                        section,
                    });
                }
            }
        }
        if self.stale {
            clear_stale(p, repairs, options)?;
        }
        retain_indexed(&mut p.datums, &self.drop_datums, options, |d| {
            repairs.push(Repair::DroppedDatum { station: d.station });
        })?;
        retain_indexed(&mut p.placements, &self.drop_placements, options, |a| {
            repairs.push(Repair::DroppedPlacement { station: a.station });
        })?;
        for station in self.place {
            poll()?;
            p.placements.push(Placement {
                station,
                x: 0.0,
                y: 0.0,
            });
            repairs.push(Repair::AddedPlacement { station });
        }
        retain_checked(&mut p.closures, |c| {
            poll()?;
            let removed = self.drop_closures.contains(&c.id);
            if removed {
                repairs.push(Repair::DroppedClosure { id: c.id });
            }
            Ok(!removed)
        })?;
        if self.normalise {
            for id in p.normalise_closure_archives() {
                poll()?;
                repairs.push(Repair::UnarchivedClosure { id });
            }
        }
        Ok(())
    }
}

/// Compact in input order without allocating another copy. A timeout
/// discards the entire repair, including any partially compacted records.
fn retain_checked<T>(
    values: &mut Vec<T>,
    mut keep: impl FnMut(&mut T) -> Result<bool, DecodeError>,
) -> Result<(), DecodeError> {
    let mut kept = 0;
    for i in 0..values.len() {
        if keep(&mut values[i])? {
            if kept != i {
                values.swap(kept, i);
            }
            kept += 1;
        }
    }
    values.truncate(kept);
    Ok(())
}

fn retain_indexed<T>(
    values: &mut Vec<T>,
    drop: &HashSet<usize>,
    options: &DecodeOptions,
    mut report: impl FnMut(&T),
) -> Result<(), DecodeError> {
    let poll = options.record_poll();
    if !drop.is_empty() {
        let mut index = 0;
        retain_checked(values, |v| {
            poll()?;
            let removed = drop.contains(&index);
            index += 1;
            if removed {
                report(v);
            }
            Ok(!removed)
        })?;
    }
    Ok(())
}

fn clear_stale(
    p: &mut Project,
    repairs: &mut SalvageReport,
    options: &DecodeOptions,
) -> Result<(), DecodeError> {
    let poll = options.record_poll();
    let dropped = p.drop_stale_attachments();
    repairs.push(Repair::ClearedAttachments {
        vias: dropped.datum_vias.len() + dropped.closure_vias.len() + dropped.archived_lines.len(),
        hand_moves: dropped.hand_moves.len(),
    });
    // A record that lost its last line is history now: say so per
    // record, as a dropped one is said. One walk of each station's
    // records, not one per record cleared.
    let mut cleared: BTreeMap<StationId, BTreeSet<StationId>> = BTreeMap::new();
    for &(station, record, _) in &dropped.archived_lines {
        poll()?;
        cleared.entry(station).or_default().insert(record);
    }
    for (station, records) in cleared {
        poll()?;
        let Some(s) = p.stations.get(&station) else {
            continue;
        };
        let mut emptied = BTreeSet::new();
        for r in &s.archived {
            poll()?;
            if r.lines.is_empty() && records.contains(&r.id) {
                emptied.insert(r.id);
            }
        }
        for archived in emptied {
            poll()?;
            repairs.push(Repair::ArchivedBecameHistory { station, archived });
        }
    }
    Ok(())
}

fn remint(
    p: &mut Project,
    targets: &BTreeSet<(LineId, usize)>,
    extras: &mut Extras,
    repairs: &mut SalvageReport,
    options: &DecodeOptions,
) -> Result<(), DecodeError> {
    let poll = options.record_poll();
    let mut used = HashSet::new();
    let mut duplicates = HashSet::new();
    for shot in p.lines().iter().flat_map(|line| &line.shots) {
        poll()?;
        if !used.insert(shot.uuid.clone()) {
            duplicates.insert(shot.uuid.as_str());
        }
    }
    // Neither a terminal pin nor an ignore tells us which occurrence it meant.
    if !duplicates.is_empty() {
        repairs.recycled_ids = true;
        let before = extras.ignored_warnings.len();
        retain_checked(&mut extras.ignored_warnings, |w| {
            poll()?;
            Ok(!duplicates.contains(w.shot.as_str()))
        })?;
        let count = before - extras.ignored_warnings.len();
        if count > 0 {
            repairs.notes.push(DecodeNote::IgnoresDropped { count });
            repairs.push(Repair::DroppedIgnoredWarnings { count });
        }
    }
    for line in p.lines_mut() {
        poll()?;
        for (index, shot) in line.shots.iter_mut().enumerate() {
            poll()?;
            if targets.contains(&(line.id, index)) {
                let uuid = loop {
                    let uuid = uuid::Uuid::new_v4().to_string();
                    if used.insert(uuid.clone()) {
                        break uuid;
                    }
                };
                shot.uuid.clone_from(&uuid);
                repairs.push(Repair::ReMintedShotUuid {
                    line: line.id,
                    index,
                    uuid,
                });
            }
        }
    }
    Ok(())
}

fn repair_slots(
    p: &mut Project,
    stage: Stage,
    slots: Vec<(LineId, usize, StationId)>,
    stations: &mut ids::FreeIds<StationId>,
    repairs: &mut SalvageReport,
    options: &DecodeOptions,
) -> Result<(), DecodeError> {
    if slots.is_empty() {
        return Ok(());
    }
    let limits = &options.limits;
    if stage == Stage::Forest && slots.len() + p.closures.len() > limits.closures {
        return Err(DecodeError::TooComplex {
            limit: Limit::Closures,
            max: limits.closures,
        });
    }
    options.in_time()?;
    let mut budget = super::encode::survey_budget(p, options).map_err(output_error)?;
    let mut charge = |id, name: &str| {
        super::encode::station_prefix(&mut budget, id, name)
            .and_then(|()| budget.extend_from_slice(b"],\n"))
            .map_err(output_error)
    };
    options.in_time()?;
    let archived: HashSet<_> = p
        .stations
        .values()
        .flat_map(|s| s.archived.iter().map(|r| r.id))
        .collect();
    let mut closures = ids::closure_ids(p);
    let shown = p.shown_index();
    let positions: HashMap<_, _> = p
        .lines()
        .iter()
        .enumerate()
        .map(|(i, l)| (l.id, i))
        .collect();
    for (line, index, from) in slots {
        options.in_time()?;
        if stage == Stage::Restore && p.stations.contains_key(&from) {
            continue;
        }
        if p.stations.len() >= limits.stations {
            return Err(DecodeError::TooComplex {
                limit: Limit::Stations,
                max: limits.stations,
            });
        }
        if stage == Stage::Restore && from < MAX_STATION_ID && !archived.contains(&from) {
            let name = from.to_string();
            charge(from, &name)?;
            p.stations.insert(from, Station::new(from, name));
            repairs.recycled_ids |= stations.damaged_counter;
            p.observe_station_id(from);
            repairs.push(Repair::CreatedStation { id: from });
            continue;
        }
        let Some(&position) = positions.get(&line) else {
            continue;
        };
        let closure = if stage == Stage::Forest {
            let Some(id) = closures.take() else {
                break;
            };
            Some(id)
        } else {
            None
        };
        let Some(to) = stations.take_for_anchor(repairs) else {
            break;
        };
        let name = p.stations.get(&shown.shown(from)).map_or_else(
            || std::borrow::Cow::Owned(from.to_string()),
            |s| std::borrow::Cow::Borrowed(s.name.as_str()),
        );
        charge(to, &name)?;
        p.stations.insert(to, Station::new(to, name.into_owned()));
        p.observe_station_id(to);
        let record = &mut p.lines_mut()[position];
        if index == 0 {
            record.start = to;
        } else {
            record.shots[index - 1].to = to;
        }
        if let Some(closure) = closure {
            p.counters.next_closure_id = p.counters.next_closure_id.max(closure + 1);
            p.closures.push(LoopClosure {
                id: closure,
                a: to,
                a_via: Some(line),
                b: from,
                b_via: None,
                strategy: ClosureStrategy::Batch,
                archived: Some(ClosureEnd::A),
            });
            repairs.push(Repair::BrokeCycle {
                line,
                index: index - 1,
                station: from,
                new_station: to,
                closure,
            });
        } else {
            // The original id still resolves at another slot on this line.
            repairs.recycled_ids |= stage == Stage::Repeats;
            repairs.push(Repair::ReplacedChainStation {
                line,
                index,
                from,
                to,
            });
        }
    }
    Ok(())
}

fn fix_sections(
    p: &mut Project,
    repairs: &mut SalvageReport,
    options: &DecodeOptions,
) -> Result<(), DecodeError> {
    let poll = options.record_poll();
    let mut taken = HashSet::new();
    for section in &p.sections {
        poll()?;
        taken.insert(section.name.clone());
    }
    let mut suffix = HashMap::new();
    for section in &mut p.sections {
        poll()?;
        if !crate::models::is_section_color(&section.color) {
            let palette = crate::models::SECTION_PALETTE;
            section.color = palette[section.id as usize % palette.len()].to_string();
            repairs.push(Repair::ReplacedSectionColor {
                section: section.id,
            });
        }
        let next = suffix.entry(section.name.clone()).or_insert(1usize);
        if *next > 1 {
            loop {
                poll()?;
                let name = format!("{} ({next})", section.name);
                if taken.insert(name.clone()) {
                    section.name.clone_from(&name);
                    repairs.push(Repair::RenamedSection {
                        id: section.id,
                        name: display_name(&name),
                    });
                    break;
                }
                *next += 1;
            }
        }
        *next += 1;
    }
    Ok(())
}

/// A station id above every id and alias in use (and the counter).
fn fresh_station_id(p: &Project) -> StationId {
    p.stations
        .values()
        .flat_map(|s| std::iter::once(s.id).chain(s.archived.iter().map(|r| r.id)))
        .filter(|&id| id < MAX_STATION_ID)
        .map(|id| id.saturating_add(1))
        .chain(std::iter::once(
            p.counters.next_station_id.min(MAX_STATION_ID),
        ))
        .max()
        .unwrap_or(0)
}

fn fresh_closure_id(p: &Project) -> ClosureId {
    p.closures
        .iter()
        .map(|c| c.id.saturating_add(1))
        .chain(std::iter::once(p.counters.next_closure_id))
        .max()
        .unwrap_or(1)
        .max(1)
}

fn lower_counter(p: &mut Project, counter: CounterKind, repairs: &mut SalvageReport) {
    let to = match counter {
        CounterKind::Station => {
            p.counters.next_station_id = MAX_STATION_ID;
            u64::from(MAX_STATION_ID)
        }
        CounterKind::Section => {
            p.counters.next_section_id = MAX_SECTION_ID;
            u64::from(MAX_SECTION_ID)
        }
        CounterKind::Closure => {
            if p.counters.next_closure_id == 0 {
                let next = fresh_closure_id(p);
                p.counters.next_closure_id = next;
                repairs.push(Repair::RaisedCounter { counter, to: next });
                return;
            }
            p.counters.next_closure_id = MAX_CLOSURE_ID;
            MAX_CLOSURE_ID
        }
        CounterKind::Line => {
            let bound = MAX_LINE_ID + 1;
            p.counters.next_line_id = bound;
            u64::from(bound)
        }
    };
    repairs.push(Repair::LoweredCounter { counter, to });
}

fn raise_counter(p: &mut Project, counter: CounterKind, repairs: &mut SalvageReport) {
    let to = match counter {
        CounterKind::Station => {
            let next = fresh_station_id(p);
            p.counters.next_station_id = next;
            u64::from(next)
        }
        CounterKind::Closure => {
            let next = fresh_closure_id(p);
            p.counters.next_closure_id = next;
            next
        }
        CounterKind::Section => {
            let next = p
                .sections
                .iter()
                .map(|s| s.id.saturating_add(1))
                .chain(std::iter::once(p.counters.next_section_id))
                .max()
                .unwrap_or(0);
            p.counters.next_section_id = next;
            u64::from(next)
        }
        CounterKind::Line => {
            let next = p
                .lines()
                .iter()
                .map(|l| l.id.saturating_add(1))
                .chain(std::iter::once(p.counters.next_line_id))
                .max()
                .unwrap_or(0);
            p.counters.next_line_id = next;
            u64::from(next)
        }
    };
    repairs.push(Repair::RaisedCounter { counter, to });
}
