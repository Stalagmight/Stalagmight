//! Where an edit's dry run leaves the stations: which move, by what vector,
//! and whose depth changes. The delete dialogs draw it and say it, so it is
//! read off the two layouts, never guessed from the row order: when the only
//! zero datum lies past a deleted shot, the stations *before* it move.
//!
//! Stations are matched by slot, not by id: an edit may give a station back
//! an archived identity or join two into one, and its id then names
//! nothing in the other state.

use std::collections::BTreeSet;
use std::ops::RangeInclusive;

use crate::{gps_to_local, LineId, StationDepthChange, StationMove, StationRef, StationRun};

use super::super::{Project, RawPositions};

/// Differences up to this (metres) are rounding, not a move: a tenth of the
/// smallest length a survey records.
const LAYOUT_EPSILON_M: f64 = 1e-4;

/// What an edit does to the raw (measured) layout, stations named by their
/// slots before it.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct LayoutChange {
    /// The stations that move, one entry per vector.
    pub moves: Vec<StationMove>,
    /// The stations whose depth changes, each once.
    pub depths: Vec<StationDepthChange>,
}

/// Where the slots of a line go when some of its stations leave it.
#[derive(Debug, Clone)]
pub(super) struct SlotShift {
    pub line: LineId,
    /// The chain indices that leave the line (may be empty).
    pub removed: RangeInclusive<usize>,
    /// The line the stations after them are on now, from its start on: a
    /// split's second half. `None` when they stay on `line`.
    pub tail_line: Option<LineId>,
}

impl SlotShift {
    /// `slot`'s place after the edit; `None` when it left its line.
    fn after(&self, slot: StationRef) -> Option<StationRef> {
        if slot.line_id != self.line {
            return Some(slot);
        }
        let index = slot.station_index as usize;
        if index < *self.removed.start() {
            return Some(slot);
        }
        if self.removed.contains(&index) {
            return None;
        }
        let (line, first) = match self.tail_line {
            Some(tail) => (tail, 0),
            None => (self.line, *self.removed.start()),
        };
        let past = index - self.removed.clone().count() - *self.removed.start();
        Some(StationRef::new(line, (first + past) as u32))
    }
}

/// Where the origin of `after`'s positions lies in `before`'s. Positions are
/// relative to the first zero datum, so when an edit removes it every number
/// changes while the stations may all stay where they are.
pub(super) fn frame_origin(before: &Project, after: &Project) -> [f64; 2] {
    let gps = |p: &Project| Some(p.datums.get(p.frame_datum()?)?.gps);
    match (gps(before), gps(after)) {
        (Some(old), Some(new)) => gps_to_local(&new, &old).into(),
        // Without a datum on either side the positions keep their origin.
        _ => [0.0, 0.0],
    }
}

impl Project {
    /// The difference between this state's layout `before` and that of
    /// `after`, the same survey once the delete `slots` describes has run,
    /// as it shows on the map.
    pub(super) fn layout_change(
        &self,
        before: &RawPositions,
        after: &Project,
        slots: &SlotShift,
    ) -> LayoutChange {
        let settled = after.raw_positions();
        let [east_0, north_0] = frame_origin(self, after);
        let mut change = LayoutChange::default();
        let mut seen = BTreeSet::new();
        // The edited line first: a junction's depth is then named on it.
        let (edited, others): (Vec<_>, Vec<_>) =
            self.lines().iter().partition(|l| l.id == slots.line);
        for line in edited.into_iter().chain(others) {
            for (index, station) in line.stations().enumerate() {
                let slot = StationRef::new(line.id, index as u32);
                let now = slots.after(slot).and_then(|s| after.station_at(s));
                let (Some([x, y, z]), Some([nx, ny, nz])) =
                    (before.xyz(station), now.and_then(|s| settled.xyz(s)))
                else {
                    continue;
                };
                let (east, north) = (nx + east_0 - x, ny + north_0 - y);
                if east.hypot(north) > LAYOUT_EPSILON_M {
                    change.push_move(slot, east, north);
                }
                if (nz - z).abs() > LAYOUT_EPSILON_M && seen.insert(station) {
                    change.depths.push(StationDepthChange {
                        station: slot,
                        from_m: z,
                        to_m: nz,
                    });
                }
            }
        }
        change
    }
}

impl LayoutChange {
    /// Add `slot` to the move by (`east`, `north`), extending its line's
    /// last run when it is the next station.
    fn push_move(&mut self, slot: StationRef, east: f64, north: f64) {
        // Pieces move rigidly, so an edit has a handful of vectors at most.
        let same = |m: &StationMove| (m.east_m - east).hypot(m.north_m - north) <= LAYOUT_EPSILON_M;
        let at = self.moves.iter().position(same).unwrap_or_else(|| {
            self.moves.push(StationMove {
                east_m: east,
                north_m: north,
                stations: Vec::new(),
            });
            self.moves.len() - 1
        });
        let runs = &mut self.moves[at].stations;
        match runs.last_mut() {
            Some(run) if run.line_id == slot.line_id && run.last + 1 == slot.station_index => {
                run.last = slot.station_index;
            }
            _ => runs.push(StationRun {
                line_id: slot.line_id,
                first: slot.station_index,
                last: slot.station_index,
            }),
        }
    }
}
