//! What the frozen reader's load heal changed in the survey, for the
//! conversion notice.
//!
//! The migration compares its result with the legacy project AFTER that heal,
//! so nothing the heal did shows up in the verification. The reader says what
//! it changed (`stalagmight_legacy::LoadReport`); this names it the way the
//! file did. Survey content: shown to the user, never logged.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use stalagmight_legacy::{LegacySurvey, Slot};

use crate::models::survey::Project;
use crate::models::{sanitize_display_text, LineId, StationId};

use super::super::kept::Before;
use super::slots::Slots;

/// The longest name kept: the notice cuts its names there anyway. A hostile
/// file can name one huge line in every entry, so each name is cleaned and cut
/// once, where it is first met, and shared from then on.
const MAX_SHOWN_CHARS: usize = 120;

/// A station as the old file showed it on one line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StationShown {
    pub line_id: LineId,
    pub line: Arc<str>,
    pub name: Arc<str>,
    pub identity: StationId,
}

/// A merge the file held torn between two pieces, each placed by its own zero
/// datum: a loop closure now. Nothing moved.
#[derive(Debug, Clone, PartialEq)]
pub struct OpenedMerge {
    pub a: StationShown,
    pub b: StationShown,
    /// How far apart the two stations are, metres: the closure's misclosure.
    pub apart_m: f64,
}

/// A line the load moved from where the file stored it.
#[derive(Debug, Clone, PartialEq)]
pub struct MovedLine {
    pub line_id: LineId,
    pub line: Arc<str>,
    pub moved_m: f64,
}

/// See the module docs.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LoadChanges {
    pub split_lines: usize,
    pub trimmed_lines: usize,
    pub dropped_station_rows: usize,
    /// Merges that are loop closures now.
    pub merges_opened: Vec<OpenedMerge>,
    /// Loop closures that were the only connection between their two stations
    /// and are merges now.
    pub closures_merged: Vec<(StationShown, StationShown)>,
    /// Lines moved so that the stations they are merged with meet again.
    pub lines_moved: Vec<MovedLine>,
}

impl LoadChanges {
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// How many changes there are, of every kind.
    pub fn len(&self) -> usize {
        self.split_lines
            + self.trimmed_lines
            + self.dropped_station_rows
            + self.merges_opened.len()
            + self.closures_merged.len()
            + self.lines_moved.len()
    }

    /// The largest distance between the two stations of an opened merge.
    pub fn max_apart_m(&self) -> f64 {
        self.merges_opened
            .iter()
            .map(|m| m.apart_m)
            .fold(0.0, f64::max)
    }

    /// The farthest a line moved.
    pub fn max_moved_m(&self) -> f64 {
        self.lines_moved
            .iter()
            .map(|l| l.moved_m)
            .fold(0.0, f64::max)
    }

    /// Name what `legacy`'s load changed, as `before` (each slot's name in the
    /// file) and the finished `project` have it. A change the conversion did
    /// not carry over (a closure it had to drop) is left out: the notice only
    /// says what the converted survey shows.
    pub(super) fn of(
        legacy: &LegacySurvey,
        slots: &Slots,
        of_slot: &[StationId],
        before: &Before,
        project: &Project,
    ) -> Self {
        let load = &legacy.load;
        let mut labels: HashMap<LineId, Arc<str>> = HashMap::new();
        let mut label = |line: LineId| -> Arc<str> {
            Arc::clone(
                labels
                    .entry(line)
                    .or_insert_with(|| bounded(&project.line_label_of(line))),
            )
        };
        let mut names: HashMap<StationId, Arc<str>> = HashMap::new();
        let node = |slot: Slot| slots.dense(slot).map(|dense| of_slot[dense]);
        let mut shown = |slot: Slot| -> Option<StationShown> {
            let position = slots.line_position(slot.line_id)?;
            let was = before.at(position, slot.station_index as usize)?;
            Some(StationShown {
                line_id: slot.line_id,
                line: label(slot.line_id),
                name: Arc::clone(
                    names
                        .entry(was.identity)
                        .or_insert_with(|| bounded(&was.name)),
                ),
                identity: was.identity,
            })
        };
        let closures: HashSet<(StationId, StationId)> = project
            .closures
            .iter()
            .flat_map(|c| [(c.a, c.b), (c.b, c.a)])
            .collect();
        let merges_opened = load
            .demoted_merges
            .iter()
            .filter(|&&(a, b)| {
                node(a)
                    .zip(node(b))
                    .is_some_and(|pair| closures.contains(&pair))
            })
            .filter_map(|&(a, b)| {
                Some(OpenedMerge {
                    a: shown(a)?,
                    b: shown(b)?,
                    apart_m: apart(legacy, a, b),
                })
            })
            .collect();
        let closures_merged = load
            .promoted_closures
            .iter()
            .filter(|&&(a, b)| node(a).is_some() && node(a) == node(b))
            .filter_map(|&(a, b)| Some((shown(a)?, shown(b)?)))
            .collect();
        let lines_moved = load
            .moved_lines
            .iter()
            .map(|&(line_id, moved_m)| MovedLine {
                line_id,
                line: label(line_id),
                moved_m,
            })
            .collect();
        Self {
            split_lines: load.split_lines,
            trimmed_lines: load.trimmed_lines,
            dropped_station_rows: load.dropped_station_rows,
            merges_opened,
            closures_merged,
            lines_moved,
        }
    }
}

fn bounded(name: &str) -> Arc<str> {
    Arc::from(sanitize_display_text(name, MAX_SHOWN_CHARS))
}

/// The distance between two slots where the load showed them; in plan only
/// when a corrupt depth makes it no number.
fn apart(legacy: &LegacySurvey, a: Slot, b: Slot) -> f64 {
    match (legacy.raw_positions.get(&a), legacy.raw_positions.get(&b)) {
        (Some(p), Some(q)) => {
            let plan = (p[0] - q[0]).hypot(p[1] - q[1]);
            let distance = plan.hypot(p[2] - q[2]);
            if distance.is_finite() {
                distance
            } else {
                plan
            }
        }
        _ => 0.0,
    }
}
