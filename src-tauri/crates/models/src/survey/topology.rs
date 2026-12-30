//! The derived topology of a survey (plan 3.1): line chains, slots, and
//! connected components.
//!
//! Built in one pass over the lines (`O(n log n)`, `n` = stations + shots) and
//! cached on the [`super::Project`] until the lines are next borrowed mutably.
//! Total on invalid models: a dangling `to`, a station twice on one chain or a
//! cycle are indexed as they are, and [`super::Project::validate`] reports them.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::{LineId, StationId, StationRef};

use super::Line;

/// [`Topology::lines_of`] checks a repeat by scanning the list up to this
/// many lines, by a set past it.
const LINES_OF_SCAN: usize = 16;

/// Sentinel in [`Topology::station_to_dense`] for a station id not on any chain.
const NO_DENSE: u32 = u32::MAX;

/// Minimum direct-table length for [`Topology::station_to_dense`] even on small
/// surveys, so normal station ids always hit O(1) lookup.
const DIRECT_LOOKUP_MIN_CAP: usize = 4096;

/// Maximum ratio of `max_station_id + 1` to `stations.len()` for building the
/// direct-mapped [`Topology::station_to_dense`] table; sparser ids fall back to
/// binary search.
const DIRECT_LOOKUP_MAX_FACTOR: usize = 4;

/// A connected component: stations joined by shots, junctions joined because
/// they are one station.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Component {
    /// Its stations, ascending.
    pub stations: Vec<StationId>,
    /// The lines whose chains lie in it, in list order.
    pub lines: Vec<LineId>,
}

impl Component {
    /// The lowest station id (components are ordered by it).
    pub fn lowest_station(&self) -> Option<StationId> {
        self.stations.first().copied()
    }

    /// Whether `station` is in this component.
    pub fn contains(&self, station: StationId) -> bool {
        self.stations.binary_search(&station).is_ok()
    }
}

/// Slots, chains and components of one state of the lines.
#[derive(Debug, Clone, Default)]
pub struct Topology {
    /// Line id -> list position (the first line with that id).
    line_positions: BTreeMap<LineId, usize>,
    /// Non-empty only when two lines share one `LineId` (an invalid model):
    /// maps `(dense_station, line_id)` to the first slot in list order in O(1)
    /// so a single duplicate line id never forces `slot_on` back to linear
    /// scan (SEC-02 / H8).
    dup_slots: Option<HashMap<(usize, LineId), StationRef>>,
    /// Per line, in list order: the chain `[start, shots[0].to, ...]`.
    chains: Vec<Vec<StationId>>,
    /// Every station on some chain, ascending (the dense index space).
    stations: Vec<StationId>,
    /// Direct-mapped `station_id -> dense_index` (`NO_DENSE` when absent) when
    /// station ids are dense enough to fit within `DIRECT_LOOKUP_MAX_FACTOR`;
    /// empty when sparse (falling back to binary search over `stations`).
    station_to_dense: Vec<u32>,
    /// CSR offsets into `slots`: station `stations[d]` owns
    /// `slots[slot_offsets[d]..slot_offsets[d + 1]]`.
    slot_offsets: Vec<usize>,
    /// Every slot, grouped by station; within a station sorted by (line list
    /// order, index).
    slots: Vec<StationRef>,
    /// Parallel to `slots`: list position of each slot's line, ascending within
    /// each station's slice so [`Self::slot_on`] binary-searches in O(log deg).
    slot_line_pos: Vec<u32>,
    /// Component of each dense station.
    component_of: Vec<usize>,
    /// Components, ordered by their lowest station id.
    components: Vec<Component>,
}

impl Topology {
    /// Index `lines` (in list order).
    pub fn build(lines: &[Line]) -> Self {
        #[cfg(any(test, feature = "test-support"))]
        super::perf_counters::bump_topology_build();
        let mut line_positions = BTreeMap::new();
        let mut has_duplicate_line_ids = false;
        let mut chains = Vec::with_capacity(lines.len());
        for (position, line) in lines.iter().enumerate() {
            if let std::collections::btree_map::Entry::Vacant(e) = line_positions.entry(line.id) {
                e.insert(position);
            } else {
                has_duplicate_line_ids = true;
            }
            chains.push(line.stations().collect::<Vec<_>>());
        }

        let mut stations: Vec<StationId> = chains.iter().flatten().copied().collect();
        stations.sort_unstable();
        stations.dedup();
        let station_to_dense = build_station_to_dense(&stations);
        let dense =
            |station: StationId| lookup_dense(&stations, &station_to_dense, station).unwrap_or(0);

        // Slots: (dense station, line position, StationRef), stably grouped by
        // station so each group keeps (line order, index).
        let mut keyed: Vec<(usize, u32, StationRef)> = Vec::with_capacity(stations.len());
        for (position, (line, chain)) in lines.iter().zip(&chains).enumerate() {
            let pos = u32::try_from(position).unwrap_or(u32::MAX);
            for (index, &station) in chain.iter().enumerate() {
                keyed.push((dense(station), pos, StationRef::new(line.id, index as u32)));
            }
        }
        keyed.sort_by_key(|(d, _, _)| *d);
        let mut slot_offsets = vec![0; stations.len() + 1];
        for (d, _, _) in &keyed {
            slot_offsets[d + 1] += 1;
        }
        for d in 0..stations.len() {
            slot_offsets[d + 1] += slot_offsets[d];
        }
        let mut slots = Vec::with_capacity(keyed.len());
        let mut slot_line_pos = Vec::with_capacity(keyed.len());
        for (_, pos, slot) in keyed {
            slots.push(slot);
            slot_line_pos.push(pos);
        }

        // Components: union-find over consecutive chain stations.
        let mut parent: Vec<usize> = (0..stations.len()).collect();
        for chain in &chains {
            for pair in chain.windows(2) {
                union(&mut parent, dense(pair[0]), dense(pair[1]));
            }
        }
        let mut root_component: BTreeMap<usize, usize> = BTreeMap::new();
        let mut component_of = Vec::with_capacity(stations.len());
        let mut components: Vec<Component> = Vec::new();
        for (d, &station) in stations.iter().enumerate() {
            let root = find(&mut parent, d);
            let index = *root_component.entry(root).or_insert_with(|| {
                components.push(Component {
                    stations: Vec::new(),
                    lines: Vec::new(),
                });
                components.len() - 1
            });
            components[index].stations.push(station);
            component_of.push(index);
        }
        for line in lines {
            let index = component_of[dense(line.start)];
            components[index].lines.push(line.id);
        }

        let dup_slots = has_duplicate_line_ids.then(|| {
            let mut map = HashMap::with_capacity(slots.len());
            for d in 0..stations.len() {
                for &slot in &slots[slot_offsets[d]..slot_offsets[d + 1]] {
                    map.entry((d, slot.line_id)).or_insert(slot);
                }
            }
            map
        });

        Self {
            line_positions,
            dup_slots,
            chains,
            stations,
            station_to_dense,
            slot_offsets,
            slots,
            slot_line_pos,
            component_of,
            components,
        }
    }

    /// The list position of line `id`.
    pub fn line_position(&self, id: LineId) -> Option<usize> {
        self.line_positions.get(&id).copied()
    }

    /// Line `id`'s chain.
    pub fn chain(&self, id: LineId) -> Option<&[StationId]> {
        self.line_position(id)
            .and_then(|position| self.chain_at(position))
    }

    /// The chain of the line at list position `position`.
    pub fn chain_at(&self, position: usize) -> Option<&[StationId]> {
        self.chains.get(position).map(Vec::as_slice)
    }

    /// The station at a slot, if the slot exists.
    pub fn station_at(&self, slot: StationRef) -> Option<StationId> {
        self.chain(slot.line_id)?
            .get(slot.station_index as usize)
            .copied()
    }

    /// Every station on some chain, ascending.
    pub fn stations(&self) -> &[StationId] {
        &self.stations
    }

    /// Whether `station` is on some chain.
    pub fn contains(&self, station: StationId) -> bool {
        self.dense(station).is_some()
    }

    /// The dense index of `station` (its position in [`Self::stations`]).
    #[inline]
    pub fn dense(&self, station: StationId) -> Option<usize> {
        lookup_dense(&self.stations, &self.station_to_dense, station)
    }

    /// The direct-mapped `station_id -> dense_index` table (empty if sparse),
    /// for derived views indexed parallel to [`Self::stations`].
    pub(super) fn station_to_dense(&self) -> &[u32] {
        &self.station_to_dense
    }

    /// The slots of the station at dense index `dense`, sorted by (line list
    /// order, index). Empty when `dense` is out of range.
    #[inline]
    pub fn slots_of_dense(&self, dense: usize) -> &[StationRef] {
        let Some(&start) = self.slot_offsets.get(dense) else {
            return &[];
        };
        let Some(&end) = dense
            .checked_add(1)
            .and_then(|next| self.slot_offsets.get(next))
        else {
            return &[];
        };
        &self.slots[start..end]
    }

    /// When station `dense` has exactly one slot and line ids are unique,
    /// returns `(slot, line_list_position)` in O(1) without a map lookup.
    #[inline]
    pub(super) fn single_slot_with_pos(&self, dense: usize) -> Option<(StationRef, usize)> {
        if self.dup_slots.is_some() {
            return None;
        }
        let start = *self.slot_offsets.get(dense)?;
        let end = *self.slot_offsets.get(dense.checked_add(1)?)?;
        if end - start == 1 {
            Some((self.slots[start], self.slot_line_pos[start] as usize))
        } else {
            None
        }
    }

    /// The slots of `station`, sorted by (line list order, index). Empty for a
    /// station on no chain.
    pub fn slots_of(&self, station: StationId) -> &[StationRef] {
        self.dense(station).map_or(&[], |d| self.slots_of_dense(d))
    }

    /// The lines `station` is on, in list order (once each, even if an invalid
    /// chain repeats it).
    pub fn lines_of(&self, station: StationId) -> Vec<LineId> {
        let mut lines: Vec<LineId> = Vec::new();
        // A hub can hold tens of thousands of lines: past a few, the repeat
        // check is a set instead of a scan of the list, so the call stays
        // linear in the station's slots (I-import-export-2).
        let mut seen: HashSet<LineId> = HashSet::new();
        for slot in self.slots_of(station) {
            if lines.last() == Some(&slot.line_id) {
                continue;
            }
            let fresh = if lines.len() < LINES_OF_SCAN {
                !lines.contains(&slot.line_id)
            } else {
                if seen.is_empty() {
                    seen.extend(lines.iter().copied());
                }
                seen.insert(slot.line_id)
            };
            if fresh {
                lines.push(slot.line_id);
            }
        }
        lines
    }

    /// Whether the station at dense index `dense` is on two or more lines.
    #[inline]
    pub fn is_junction_dense(&self, dense: usize) -> bool {
        let slots = self.slots_of_dense(dense);
        slots
            .first()
            .is_some_and(|first| slots.iter().any(|slot| slot.line_id != first.line_id))
    }

    /// Whether `station` is on two or more lines (no allocation, and it stops
    /// at the first slot of a second line).
    pub fn is_junction(&self, station: StationId) -> bool {
        self.dense(station)
            .is_some_and(|d| self.is_junction_dense(d))
    }

    /// The first slot of `station` (its address on the wire).
    pub fn first_slot(&self, station: StationId) -> Option<StationRef> {
        self.slots_of(station).first().copied()
    }

    /// Whether two lines in the model share a `LineId` (only on invalid models).
    pub(super) fn has_duplicate_line_ids(&self) -> bool {
        self.dup_slots.is_some()
    }

    /// The slot of `station` on line `line` (the first, if an invalid chain
    /// repeats it). Binary-searches by line list position in O(log deg) on
    /// hubs, preventing quadratic validation/lookup blowups.
    pub fn slot_on(&self, station: StationId, line: LineId) -> Option<StationRef> {
        let dense = self.dense(station)?;
        if let Some(dup_slots) = &self.dup_slots {
            return dup_slots.get(&(dense, line)).copied();
        }
        let start = self.slot_offsets[dense];
        let end = self.slot_offsets[dense + 1];
        let slots = &self.slots[start..end];
        if slots.len() <= LINES_OF_SCAN {
            return slots.iter().find(|slot| slot.line_id == line).copied();
        }
        let target = u32::try_from(self.line_position(line)?).ok()?;
        let positions = &self.slot_line_pos[start..end];
        let idx = positions.partition_point(|&pos| pos < target);
        slots.get(idx).copied().filter(|slot| slot.line_id == line)
    }

    /// The component index of `station`.
    pub fn component_of(&self, station: StationId) -> Option<usize> {
        self.dense(station).map(|d| self.component_of[d])
    }

    /// Every component, ordered by lowest station id.
    pub fn components(&self) -> &[Component] {
        &self.components
    }

    /// Component `index`.
    pub fn component(&self, index: usize) -> Option<&Component> {
        self.components.get(index)
    }

    /// Whether two stations are in one component (connected by shots and
    /// junctions; closures do not connect).
    pub fn connected(&self, a: StationId, b: StationId) -> bool {
        match (self.component_of(a), self.component_of(b)) {
            (Some(ca), Some(cb)) => ca == cb,
            _ => false,
        }
    }
}

/// Build a compact direct-mapped `station_id -> dense_index` table when
/// `stations` (sorted ascending) is dense enough; returns an empty vector when
/// sparse so lookups fall back to binary search.
pub(super) fn build_station_to_dense(stations: &[StationId]) -> Vec<u32> {
    let Some(&max_id) = stations.last() else {
        return Vec::new();
    };
    let Some(table_len) = usize::try_from(max_id).ok().and_then(|m| m.checked_add(1)) else {
        return Vec::new();
    };
    let cap = stations
        .len()
        .saturating_mul(DIRECT_LOOKUP_MAX_FACTOR)
        .max(DIRECT_LOOKUP_MIN_CAP);
    if stations.len() >= u32::MAX as usize || table_len > cap {
        return Vec::new();
    }
    let mut table = vec![NO_DENSE; table_len];
    for (d, &station) in stations.iter().enumerate() {
        table[station as usize] = d as u32;
    }
    table
}

/// Resolve `station` to its dense index in `stations`, using the direct table
/// when present and falling back to binary search when sparse.
#[inline]
pub(super) fn lookup_dense(
    stations: &[StationId],
    station_to_dense: &[u32],
    station: StationId,
) -> Option<usize> {
    if !station_to_dense.is_empty() {
        let idx = *station_to_dense.get(station as usize)?;
        return (idx != NO_DENSE).then_some(idx as usize);
    }
    stations.binary_search(&station).ok()
}

/// Union-find root of `x` with path halving: the one helper every
/// union-find over dense indices in this module uses.
pub(super) fn find(parent: &mut [usize], mut x: usize) -> usize {
    while parent[x] != x {
        parent[x] = parent[parent[x]];
        x = parent[x];
    }
    x
}

fn union(parent: &mut [usize], a: usize, b: usize) {
    let (ra, rb) = (find(parent, a), find(parent, b));
    if ra != rb {
        // Lower index wins, so roots do not depend on the edge order.
        let (keep, drop) = if ra < rb { (ra, rb) } else { (rb, ra) };
        parent[drop] = keep;
    }
}

/// Where a shot is: its line and index.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShotLocation {
    pub line: LineId,
    pub index: usize,
}

/// Shot uuid -> every place it occurs (one, in a valid model), in list order.
#[derive(Debug, Clone, Default)]
pub struct ShotUuidIndex {
    by_uuid: BTreeMap<String, Vec<ShotLocation>>,
}

impl ShotUuidIndex {
    /// Index every shot of `lines`.
    pub fn build(lines: &[Line]) -> Self {
        let mut by_uuid: BTreeMap<String, Vec<ShotLocation>> = BTreeMap::new();
        for line in lines {
            for (index, shot) in line.shots.iter().enumerate() {
                by_uuid
                    .entry(shot.uuid.clone())
                    .or_default()
                    .push(ShotLocation {
                        line: line.id,
                        index,
                    });
            }
        }
        Self { by_uuid }
    }

    /// The first occurrence of `uuid`.
    pub fn get(&self, uuid: &str) -> Option<ShotLocation> {
        self.by_uuid
            .get(uuid)
            .and_then(|locations| locations.first())
            .copied()
    }

    /// Whether some shot already has `uuid`.
    pub fn contains(&self, uuid: &str) -> bool {
        self.by_uuid.contains_key(uuid)
    }

    /// Every uuid held by more than one shot, with all its locations, in uuid
    /// order.
    pub fn duplicates(&self) -> impl Iterator<Item = (&str, &[ShotLocation])> {
        self.by_uuid
            .iter()
            .filter(|(_, locations)| locations.len() > 1)
            .map(|(uuid, locations)| (uuid.as_str(), locations.as_slice()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SurveyDirection;

    /// SEC-02 / H8 (DOS-04): `slot_on` stays exact and O(1)/O(log deg) even on
    /// hubs and even when a project contains a duplicate `LineId`.
    #[test]
    fn slot_on_handles_high_degree_hubs_and_duplicate_line_ids() {
        let make_line = |id: LineId, start: StationId| Line {
            id,
            name: None,
            color: String::new(),
            direction: SurveyDirection::In,
            quality: 1.0,
            azimuth_reference: None,
            section_id: None,
            legacy_surveyor: None,
            legacy_date: None,
            start,
            shots: Vec::new(),
            hand_moves: BTreeMap::new(),
            next_shot_id: 0,
        };
        let mut lines = Vec::new();
        for i in 1..=200u32 {
            lines.push(make_line(i, 1));
        }
        let topo = Topology::build(&lines);
        assert!(topo.dup_slots.is_none());
        assert_eq!(topo.slot_on(1, 150), Some(StationRef::new(150, 0)));
        assert_eq!(topo.slot_on(1, 999), None);

        lines.push(make_line(150, 1));
        let dup_topo = Topology::build(&lines);
        assert!(dup_topo.dup_slots.is_some());
        assert_eq!(dup_topo.slot_on(1, 150), Some(StationRef::new(150, 0)));
        assert_eq!(dup_topo.slot_on(1, 1), Some(StationRef::new(1, 0)));
        assert_eq!(dup_topo.slot_on(1, 999), None);
    }

    #[test]
    fn dense_lookup_uses_direct_table_when_compact_and_falls_back_when_sparse() {
        let make_line = |id: LineId, start: StationId| Line {
            id,
            name: None,
            color: String::new(),
            direction: SurveyDirection::In,
            quality: 1.0,
            azimuth_reference: None,
            section_id: None,
            legacy_surveyor: None,
            legacy_date: None,
            start,
            shots: Vec::new(),
            hand_moves: BTreeMap::new(),
            next_shot_id: 0,
        };

        // Compact station ids -> direct lookup table populated.
        let compact = Topology::build(&[make_line(1, 10), make_line(2, 25), make_line(3, 5)]);
        assert!(!compact.station_to_dense.is_empty());
        assert_eq!(compact.dense(5), Some(0));
        assert_eq!(compact.dense(10), Some(1));
        assert_eq!(compact.dense(25), Some(2));
        assert_eq!(compact.dense(7), None);
        assert_eq!(compact.dense(100_000), None);

        // Sparse station ids -> binary-search fallback without huge allocation.
        let sparse = Topology::build(&[make_line(1, 1), make_line(2, 10_000_000)]);
        assert!(sparse.station_to_dense.is_empty());
        assert_eq!(sparse.dense(1), Some(0));
        assert_eq!(sparse.dense(10_000_000), Some(1));
        assert_eq!(sparse.dense(42), None);
    }

    #[test]
    fn slots_of_dense_out_of_range_and_usize_max_return_empty() {
        let line = Line {
            id: 1,
            name: None,
            color: String::new(),
            direction: SurveyDirection::In,
            quality: 1.0,
            azimuth_reference: None,
            section_id: None,
            legacy_surveyor: None,
            legacy_date: None,
            start: 1,
            shots: Vec::new(),
            hand_moves: BTreeMap::new(),
            next_shot_id: 0,
        };
        let topo = Topology::build(&[line]);
        assert_eq!(topo.slots_of_dense(0), &[StationRef::new(1, 0)]);
        assert!(topo.slots_of_dense(1).is_empty());
        assert!(topo.slots_of_dense(usize::MAX).is_empty());
        assert_eq!(topo.single_slot_with_pos(usize::MAX), None);

        let empty = Topology::build(&[]);
        assert!(empty.slots_of_dense(0).is_empty());
        assert!(empty.slots_of_dense(usize::MAX).is_empty());
        assert_eq!(empty.single_slot_with_pos(usize::MAX), None);
    }
}
