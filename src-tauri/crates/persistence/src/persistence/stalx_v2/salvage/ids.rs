//! Allocate within each id space, preserving unambiguous references.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::Hash;
use std::ops::{Add, Range};

use crate::models::survey::{ClosureId, Project, MAX_CLOSURE_ID};
use crate::models::{LineId, StationId, MAX_LINE_ID, MAX_SECTION_ID, MAX_STATION_ID};

use super::super::decode::RawDoc;
use super::{retain_checked, DecodeError, DecodeOptions, Repair, SalvageReport};

/// A hole below the counter or a live id may still be named by a dive plan.
/// Each candidate is visited at most once.
pub(super) struct FreeIds<T> {
    used: HashSet<T>,
    fresh: Range<T>,
    holes: Range<T>,
    pub(super) damaged_counter: bool,
}

impl<T> FreeIds<T>
where
    T: Eq + Hash + Ord + Copy + From<u8> + Add<Output = T>,
    Range<T>: Iterator<Item = T>,
{
    fn new(used: HashSet<T>, first: T, saved: Option<T>, end: T) -> Self {
        let next = used
            .iter()
            .copied()
            .filter(|&id| id < end)
            .max()
            .map_or(first, |id| id + T::from(1));
        // Compare with every reference, even those outside the usable range.
        // Comparing directly also handles an id at the integer maximum.
        let damaged_counter = saved.is_none_or(|n| n > end || used.iter().any(|&id| id >= n));
        let high = saved.unwrap_or(first).max(next).min(end);
        Self {
            used,
            fresh: high..end,
            holes: first..high,
            damaged_counter,
        }
    }

    pub(super) fn would_reuse(&self, next: T) -> bool {
        self.used.iter().any(|&id| id >= next)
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

/// Keep both allocators alive across passes. Even a discarded record can
/// describe an identity still referenced by an external plan.
pub(super) struct AnchorIds {
    pub(super) stations: FreeIds<StationId>,
    pub(super) lines: FreeIds<LineId>,
}

impl AnchorIds {
    pub(super) fn new(doc: &RawDoc) -> Self {
        let mut stations = HashSet::new();
        let mut lines = HashSet::new();
        for station in &doc.stations {
            stations.insert(station.id);
            for record in &station.archived {
                stations.insert(record.id);
                stations.extend(record.into);
                lines.extend(&record.lines);
            }
        }
        for line in &doc.lines {
            lines.insert(line.id);
            stations.extend(line.stations());
            stations.extend(line.hand_moves.keys());
        }
        for datum in &doc.datums {
            stations.insert(datum.station);
            lines.extend(datum.via);
        }
        stations.extend(doc.placements.iter().map(|a| a.station));
        for closure in &doc.closures {
            stations.extend([closure.a, closure.b]);
            lines.extend(closure.a_via);
            lines.extend(closure.b_via);
        }
        // An impossible line counter is replaced during renumbering. Start
        // beyond the referenced lines so a low hole stays a last resort.
        let line_counter = doc.counters.line.filter(|&n| n <= MAX_LINE_ID + 1);
        Self {
            stations: FreeIds::new(stations, 0, doc.counters.station, MAX_STATION_ID),
            lines: FreeIds::new(lines, 0, line_counter, MAX_LINE_ID + 1),
        }
    }
}

pub(super) fn closure_ids(p: &Project) -> FreeIds<ClosureId> {
    FreeIds::new(
        p.closures.iter().map(|c| c.id).collect(),
        1,
        Some(p.counters.next_closure_id),
        MAX_CLOSURE_ID,
    )
}

pub(super) fn repair(
    p: &mut Project,
    ids: &mut AnchorIds,
    repairs: &mut SalvageReport,
    options: &DecodeOptions,
) -> Result<(), DecodeError> {
    let poll = options.record_poll();
    repair_lines(p, &mut ids.lines, repairs, options)?;
    repair_sections(p, repairs, options)?;
    let mut closures = closure_ids(p);
    let mut seen = HashSet::new();
    for closure in &mut p.closures {
        poll()?;
        let from = closure.id;
        if from >= MAX_CLOSURE_ID || !seen.insert(from) {
            if let Some(to) = closures.take() {
                closure.id = to;
                p.counters.next_closure_id = p.counters.next_closure_id.max(to + 1);
                repairs.push(Repair::RenumberedClosure { from, to });
            }
        }
    }

    let mut live = HashSet::with_capacity(p.stations.len());
    for &station in p.stations.keys() {
        poll()?;
        live.insert(station);
    }
    for (&station, s) in &mut p.stations {
        poll()?;
        if s.id != station {
            repairs.push(Repair::RenumberedStation {
                from: s.id,
                to: station,
            });
            s.id = station;
        }
        let mut removed = HashMap::new();
        retain_checked(&mut s.archived, |record| {
            poll()?;
            let archived = record.id;
            if archived < MAX_STATION_ID && live.insert(archived) {
                Ok(true)
            } else {
                // A pin may still name the alias instead of the surviving station.
                repairs.recycled_ids |= archived < MAX_STATION_ID;
                removed.insert(archived, record.into);
                repairs.push(Repair::DroppedArchived { station, archived });
                Ok(false)
            }
        })?;
        if !removed.is_empty() {
            // A surviving duplicate still owns its children. For dropped
            // owners, resolve and compress the chain to the first survivor.
            for record in &s.archived {
                poll()?;
                removed.remove(&record.id);
            }
            let mut path = Vec::new();
            for record in &mut s.archived {
                poll()?;
                let mut owner = record.into;
                while let Some(id) = owner {
                    poll()?;
                    let Some(next) = removed.get_mut(&id) else {
                        break;
                    };
                    path.push(id);
                    owner = next.take();
                }
                for id in path.drain(..) {
                    poll()?;
                    removed.insert(id, owner);
                }
                record.into = owner;
            }
        }
    }
    let mut remap = BTreeMap::new();
    for (&from, _) in p.stations.range(MAX_STATION_ID..) {
        poll()?;
        let Some(to) = ids.stations.take_for_anchor(repairs) else {
            break;
        };
        remap.insert(from, to);
        repairs.push(Repair::RenumberedStation { from, to });
    }
    if !remap.is_empty() {
        remap_stations(p, &remap, options)?;
    }
    Ok(())
}

fn repair_lines(
    p: &mut Project,
    ids: &mut FreeIds<LineId>,
    repairs: &mut SalvageReport,
    options: &DecodeOptions,
) -> Result<(), DecodeError> {
    let poll = options.record_poll();
    let mut counts = HashMap::new();
    for line in p.lines() {
        poll()?;
        *counts.entry(line.id).or_insert(0usize) += 1;
    }
    // A pin outside the file cannot distinguish physical lines with the
    // same id. Inside it, a station can identify a single incident line.
    repairs.recycled_ids |= counts.values().any(|&count| count > 1);
    let mut junctions = HashMap::new();
    let mut known = |station, id| match counts.get(&id) {
        None => false,
        Some(1) => true,
        Some(_) => {
            junctions.insert((id, station), None);
            true
        }
    };
    // Clear stale hints before an exhausted id space can force their reuse.
    let mut removed = 0;
    for (station, via) in p.datums.iter_mut().map(|d| (d.station, &mut d.via)).chain(
        p.closures
            .iter_mut()
            .flat_map(|c| [(c.a, &mut c.a_via), (c.b, &mut c.b_via)]),
    ) {
        poll()?;
        if via.is_some_and(|id| !known(station, id)) {
            *via = None;
            removed += 1;
        }
    }
    for (&station, s) in &mut p.stations {
        poll()?;
        let mut lost_owner = false;
        for record in &mut s.archived {
            poll()?;
            let before = record.lines.len();
            retain_checked(&mut record.lines, |&mut id| {
                poll()?;
                Ok(known(station, id))
            })?;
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
    // Only index pairs actually named by an attachment. Repeated visits
    // on one line count once. A shared junction keeps the original hint.
    let mut observe = |line: &crate::models::survey::Line, to| -> Result<(), DecodeError> {
        if !junctions.is_empty() && counts.get(&line.id) != Some(&1) {
            for station in line.stations() {
                poll()?;
                if let Some(owner) = junctions.get_mut(&(line.id, station)) {
                    *owner = Some(match *owner {
                        Some(previous) if previous != to => line.id,
                        _ => to,
                    });
                }
            }
        }
        Ok(())
    };
    let mut stale = 0..=MAX_LINE_ID;
    let mut next = p.counters.next_line_id;
    let mut seen = HashSet::new();
    let mut remap = HashMap::new();
    retain_checked(p.lines_mut(), |line| {
        poll()?;
        let from = line.id;
        if from <= MAX_LINE_ID && seen.insert(from) {
            observe(line, from)?;
            return Ok(true);
        }
        let Some(to) = ids.take_for_anchor(repairs).or_else(|| {
            // Prefer a cleared hint to losing a physical line when no other id remains.
            let id = stale.find(|id| ids.used.contains(id) && !counts.contains_key(id))?;
            repairs.recycled_ids = true;
            Some(id)
        }) else {
            repairs.push(Repair::DroppedLine { id: from });
            return Ok(false);
        };
        if counts.get(&from) == Some(&1) {
            remap.insert(from, to);
        } else {
            observe(line, to)?;
        }
        line.id = to;
        line.assign_session_shot_ids();
        if next > MAX_LINE_ID + 1 {
            next = ids.fresh.start;
            repairs.recycled_ids = true;
        }
        next = next.max(to + 1);
        repairs.push(Repair::RenumberedLine { from, to });
        Ok(true)
    })?;
    p.counters.next_line_id = next;
    if !remap.is_empty() || !junctions.is_empty() {
        let to = |station, id| {
            remap
                .get(&id)
                .copied()
                .or_else(|| junctions.get(&(id, station)).copied().flatten())
                .unwrap_or(id)
        };
        for d in &mut p.datums {
            poll()?;
            d.via = d.via.map(|id| to(d.station, id));
        }
        for c in &mut p.closures {
            poll()?;
            c.a_via = c.a_via.map(|id| to(c.a, id));
            c.b_via = c.b_via.map(|id| to(c.b, id));
        }
        for (&station, s) in &mut p.stations {
            poll()?;
            for r in &mut s.archived {
                poll()?;
                for line in &mut r.lines {
                    poll()?;
                    *line = to(station, *line);
                }
            }
        }
    }
    Ok(())
}

fn repair_sections(
    p: &mut Project,
    repairs: &mut SalvageReport,
    options: &DecodeOptions,
) -> Result<(), DecodeError> {
    let poll = options.record_poll();
    let mut used = HashSet::new();
    for section in &p.sections {
        poll()?;
        used.insert(section.id);
    }
    for line in p.lines() {
        poll()?;
        used.extend(line.section_id);
    }
    let mut ids = FreeIds::new(used, 0, Some(p.counters.next_section_id), MAX_SECTION_ID);
    let mut seen = HashSet::new();
    let mut remap = HashMap::new();
    for section in &mut p.sections {
        poll()?;
        let from = section.id;
        let first = seen.insert(from);
        if from >= MAX_SECTION_ID || !first {
            if let Some(to) = ids.take() {
                if first {
                    remap.insert(from, to);
                }
                section.id = to;
                p.counters.next_section_id = p.counters.next_section_id.max(to + 1);
                repairs.renumbered_sections = true;
                repairs.push(Repair::RenumberedSection { from, to });
            }
        }
    }
    if !remap.is_empty() {
        for line in p.lines_mut() {
            poll()?;
            if let Some(&to) = line.section_id.and_then(|id| remap.get(&id)) {
                line.section_id = Some(to);
            }
        }
    }
    Ok(())
}

/// Replace every station of `remap` by its new id, in one sweep.
fn remap_stations(
    p: &mut Project,
    remap: &BTreeMap<StationId, StationId>,
    options: &DecodeOptions,
) -> Result<(), DecodeError> {
    let poll = options.record_poll();
    let to = |s: StationId| remap.get(&s).copied().unwrap_or(s);
    for (&from, &new) in remap {
        poll()?;
        if let Some(mut station) = p.stations.remove(&from) {
            station.id = new;
            p.stations.insert(new, station);
        }
        p.observe_station_id(new);
    }
    for line in p.lines_mut() {
        poll()?;
        line.start = to(line.start);
        for shot in &mut line.shots {
            poll()?;
            shot.to = to(shot.to);
        }
        let hand = std::mem::take(&mut line.hand_moves);
        for (station, movement) in hand {
            poll()?;
            line.hand_moves.insert(to(station), movement);
        }
    }
    for datum in &mut p.datums {
        poll()?;
        datum.station = to(datum.station);
    }
    for placement in &mut p.placements {
        poll()?;
        placement.station = to(placement.station);
    }
    for closure in &mut p.closures {
        poll()?;
        closure.a = to(closure.a);
        closure.b = to(closure.b);
    }
    Ok(())
}
