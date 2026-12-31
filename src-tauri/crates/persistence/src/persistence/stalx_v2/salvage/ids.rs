//! Allocate within each id space, preserving unambiguous references.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::Hash;
use std::ops::{Add, Range};

use crate::models::survey::{ClosureId, Line, Project, MAX_CLOSURE_ID};
use crate::models::{StationId, MAX_LINE_ID, MAX_SECTION_ID, MAX_STATION_ID};

use super::{Repair, SalvageReport};

/// A hole below the counter or a live id may still be named by a dive plan.
/// Each candidate is visited at most once.
pub(super) struct FreeIds<T> {
    used: HashSet<T>,
    fresh: Range<T>,
    holes: Range<T>,
    damaged_counter: bool,
}

impl<T> FreeIds<T>
where
    T: Eq + Hash + Ord + Copy + From<u8> + Add<Output = T>,
    Range<T>: Iterator<Item = T>,
{
    fn new(used: HashSet<T>, first: T, counter: T, end: T) -> Self {
        let next = used
            .iter()
            .copied()
            .filter(|&id| id < end)
            .max()
            .map_or(first, |id| id + T::from(1));
        let high = counter.max(next).clamp(first, end);
        Self {
            used,
            fresh: high..end,
            holes: first..high,
            damaged_counter: counter < next,
        }
    }

    pub(super) fn take(&mut self) -> Option<T> {
        let free = |id: &T| !self.used.contains(id);
        self.fresh.find(free).or_else(|| self.holes.find(free))
    }

    // Only stations and lines appear in plan anchors. With a damaged counter
    // the id above the last live one may still be named by a pin.
    pub(super) fn take_for_anchor(&mut self, report: &mut SalvageReport) -> Option<T> {
        let id = self.take()?;
        report.recycled_ids |= self.damaged_counter || id < self.holes.end;
        Some(id)
    }
}

pub(super) fn station_ids(p: &Project) -> FreeIds<StationId> {
    // Reserve missing chain stations too. They can still be restored by id.
    let used = p
        .stations
        .values()
        .flat_map(|s| std::iter::once(s.id).chain(s.archived.iter().map(|r| r.id)))
        .chain(p.lines().iter().flat_map(Line::stations))
        .chain(
            p.lines()
                .iter()
                .flat_map(|line| line.hand_moves.keys().copied()),
        )
        .chain(p.datums.iter().map(|d| d.station))
        .chain(p.placements.iter().map(|a| a.station))
        .chain(p.closures.iter().flat_map(|c| [c.a, c.b]))
        .collect();
    FreeIds::new(used, 0, p.counters.next_station_id, MAX_STATION_ID)
}

pub(super) fn closure_ids(p: &Project) -> FreeIds<ClosureId> {
    FreeIds::new(
        p.closures.iter().map(|c| c.id).collect(),
        1,
        p.counters.next_closure_id,
        MAX_CLOSURE_ID,
    )
}

pub(super) fn repair(p: &mut Project, repairs: &mut SalvageReport) {
    repair_lines(p, repairs);
    repair_sections(p, repairs);
    let mut ids = closure_ids(p);
    let mut seen = HashSet::new();
    for closure in &mut p.closures {
        let from = closure.id;
        if from >= MAX_CLOSURE_ID || !seen.insert(from) {
            if let Some(to) = ids.take() {
                closure.id = to;
                p.counters.next_closure_id = p.counters.next_closure_id.max(to + 1);
                repairs.push(Repair::RenumberedClosure { from, to });
            }
        }
    }

    let mut live: HashSet<_> = p.stations.keys().copied().collect();
    for (&station, s) in &mut p.stations {
        if s.id != station {
            repairs.push(Repair::RenumberedStation {
                from: s.id,
                to: station,
            });
            s.id = station;
        }
        let mut removed = HashMap::new();
        s.archived.retain(|record| {
            let archived = record.id;
            if archived < MAX_STATION_ID && live.insert(archived) {
                true
            } else {
                removed.insert(archived, record.into);
                repairs.push(Repair::DroppedArchived { station, archived });
                false
            }
        });
        if !removed.is_empty() {
            // A surviving duplicate still owns its children. For dropped
            // owners, resolve and compress the chain to the first survivor.
            for record in &s.archived {
                removed.remove(&record.id);
            }
            let mut path = Vec::new();
            for record in &mut s.archived {
                let mut owner = record.into;
                while let Some(id) = owner {
                    let Some(next) = removed.get_mut(&id) else {
                        break;
                    };
                    path.push(id);
                    owner = next.take();
                }
                for id in path.drain(..) {
                    removed.insert(id, owner);
                }
                record.into = owner;
            }
        }
    }
    let mut ids = station_ids(p);
    let mut remap = BTreeMap::new();
    for (&from, _) in p.stations.range(MAX_STATION_ID..) {
        let Some(to) = ids.take_for_anchor(repairs) else {
            break;
        };
        remap.insert(from, to);
        repairs.push(Repair::RenumberedStation { from, to });
    }
    if !remap.is_empty() {
        remap_stations(p, &remap);
    }
}

fn repair_lines(p: &mut Project, repairs: &mut SalvageReport) {
    let before = repairs.repair_count();
    let mut counts = HashMap::new();
    for line in p.lines() {
        *counts.entry(line.id).or_insert(0usize) += 1;
    }
    // Only physical lines can own attachments. A stale hint must neither
    // reserve the last free id nor attach itself to its new owner.
    let mut removed = 0;
    for via in p.datums.iter_mut().map(|d| &mut d.via).chain(
        p.closures
            .iter_mut()
            .flat_map(|c| [&mut c.a_via, &mut c.b_via]),
    ) {
        if via.is_some_and(|id| !counts.contains_key(&id)) {
            *via = None;
            removed += 1;
        }
    }
    for (&station, s) in &mut p.stations {
        let mut lost_owner = false;
        for record in &mut s.archived {
            let before = record.lines.len();
            record.lines.retain(|id| counts.contains_key(id));
            removed += before - record.lines.len();
            if before != 0 && record.lines.is_empty() {
                lost_owner = true;
                repairs.push(Repair::ArchivedBecameHistory {
                    station,
                    archived: record.id,
                });
            }
        }
        if lost_owner {
            s.settle_record_owners();
        }
    }
    if removed > 0 {
        repairs.push(Repair::ClearedAttachments {
            vias: removed,
            hand_moves: 0,
        });
    }
    let used = counts.keys().copied().collect();
    // An impossible counter gives no starting point. Prefer ids past the
    // physical lines, but treat every allocation as a possible reuse.
    let saved = p.counters.next_line_id;
    let counter = if saved > MAX_LINE_ID + 1 { 0 } else { saved };
    let mut ids = FreeIds::new(used, 0, counter, MAX_LINE_ID + 1);
    let mut next = ids.fresh.start;
    let mut seen = HashSet::new();
    let mut remap = HashMap::new();
    p.lines_mut().retain_mut(|line| {
        let from = line.id;
        if from <= MAX_LINE_ID && seen.insert(from) {
            return true;
        }
        let Some(to) = ids.take_for_anchor(repairs) else {
            repairs.push(Repair::DroppedLine { id: from });
            return false;
        };
        if counts.get(&from) == Some(&1) {
            remap.insert(from, to);
        }
        line.id = to;
        line.assign_session_shot_ids();
        next = next.max(to + 1);
        repairs.recycled_ids |= to < saved;
        repairs.push(Repair::RenumberedLine { from, to });
        true
    });
    if repairs.repair_count() > before {
        p.counters.next_line_id = next;
    }
    if !remap.is_empty() {
        let to = |id| remap.get(&id).copied().unwrap_or(id);
        for d in &mut p.datums {
            d.via = d.via.map(to);
        }
        for c in &mut p.closures {
            c.a_via = c.a_via.map(to);
            c.b_via = c.b_via.map(to);
        }
        for s in p.stations.values_mut() {
            for r in &mut s.archived {
                for line in &mut r.lines {
                    *line = to(*line);
                }
            }
        }
    }
}

fn repair_sections(p: &mut Project, repairs: &mut SalvageReport) {
    let used = p
        .sections
        .iter()
        .map(|s| s.id)
        .chain(p.lines().iter().filter_map(|line| line.section_id))
        .collect();
    let mut ids = FreeIds::new(used, 0, p.counters.next_section_id, MAX_SECTION_ID);
    let mut seen = HashSet::new();
    let mut remap = HashMap::new();
    for section in &mut p.sections {
        let from = section.id;
        let first = seen.insert(from);
        if from >= MAX_SECTION_ID || !first {
            if let Some(to) = ids.take() {
                if first {
                    remap.insert(from, to);
                }
                section.id = to;
                p.counters.next_section_id = p.counters.next_section_id.max(to + 1);
                repairs.push(Repair::RenumberedSection { from, to });
            }
        }
    }
    if !remap.is_empty() {
        for line in p.lines_mut() {
            if let Some(&to) = line.section_id.and_then(|id| remap.get(&id)) {
                line.section_id = Some(to);
            }
        }
    }
}

/// Replace every station of `remap` by its new id, in one sweep.
fn remap_stations(p: &mut Project, remap: &BTreeMap<StationId, StationId>) {
    let to = |s: StationId| remap.get(&s).copied().unwrap_or(s);
    for (&from, &new) in remap {
        if let Some(mut station) = p.stations.remove(&from) {
            station.id = new;
            p.stations.insert(new, station);
        }
        p.observe_station_id(new);
    }
    for line in p.lines_mut() {
        line.start = to(line.start);
        for shot in &mut line.shots {
            shot.to = to(shot.to);
        }
        let hand = std::mem::take(&mut line.hand_moves);
        line.hand_moves = hand.into_iter().map(|(s, h)| (to(s), h)).collect();
    }
    for datum in &mut p.datums {
        datum.station = to(datum.station);
    }
    for placement in &mut p.placements {
        placement.station = to(placement.station);
    }
    for closure in &mut p.closures {
        closure.a = to(closure.a);
        closure.b = to(closure.b);
    }
}
