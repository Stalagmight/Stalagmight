//! Solver v1, raw (measured) positions (plan 3.2-3.5).
//!
//! - **Frame**: the first resolvable datum in list order; local (x, y) is ENU
//!   on the tangent plane at its GPS ([`crate::gps_to_local`]).
//! - **Anchor** of each component: its first datum in list order (the
//!   placement datum) at `gps_to_local(gps, frame) + correction` (the frame
//!   datum at `(0, 0) + correction`), else its [`Placement`].
//! - **Traversal**: a BFS from the anchor station; each station's lines in
//!   line-id order (not display order, so reordering lines never changes a
//!   bit); a line is walked once, outwards from the station it was reached
//!   at, by today's shot vector ([`Shot::vector`]). Hand moves are applied
//!   per line: `chain = shown - hand`.
//! - **Depth**: absolute, never walked: the mean of the depth readings at the
//!   station over every line through it, plus those of every station tied to
//!   it transitively by `Tie` closures and aligned snaps, summed in sorted
//!   slot order (#469).
//!
//! Everything iterates in sorted or list order; no hash order reaches a
//! result. Total on invalid models (a component without an anchor is laid out
//! from its lowest station at the origin and reported).
//!
//! [`Placement`]: super::Placement
//! [`Shot::vector`]: super::Shot::vector

use std::collections::{HashMap, HashSet, VecDeque};

use crate::{gps_to_local, StationId, StationRef};

use super::topology::{find, lookup_dense};
use super::{ClosureStrategy, LoopClosure, Project, Topology};

/// A snap (`Move` closure) is rigid while its ends are closer than this,
/// horizontally (today's `MERGE_ALIGNMENT_INVARIANT_M`).
pub const ALIGNMENT_TOLERANCE_M: f64 = 0.01;

/// A datum correction smaller than this (metres, magnitude) is stored as
/// `None` (plan 4.3).
pub const CORRECTION_EPSILON_M: f64 = 1e-9;

/// What anchors one component.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Anchor {
    /// Its placement datum (the first datum of the component in list order).
    Datum {
        datum: usize,
        station: StationId,
        at: [f64; 2],
    },
    /// Its placement (a datum-less component).
    Placement {
        placement: usize,
        station: StationId,
        at: [f64; 2],
    },
    /// Neither (an invalid model): laid out from its lowest station at the
    /// origin.
    Unanchored { station: StationId },
}

impl Anchor {
    /// The station the component is laid out from.
    pub fn station(&self) -> StationId {
        match *self {
            Self::Datum { station, .. }
            | Self::Placement { station, .. }
            | Self::Unanchored { station } => station,
        }
    }

    /// Where that station sits.
    pub fn at(&self) -> [f64; 2] {
        match *self {
            Self::Datum { at, .. } | Self::Placement { at, .. } => at,
            Self::Unanchored { .. } => [0.0, 0.0],
        }
    }

    /// The datum index, for a datum-anchored component.
    pub fn datum(&self) -> Option<usize> {
        match *self {
            Self::Datum { datum, .. } => Some(datum),
            _ => None,
        }
    }
}

/// Something the solver had to work around (only on invalid models).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PositionIssue {
    /// A component with no datum and no placement.
    UnanchoredComponent { lowest_station: StationId },
}

/// One slot's wire position: XY of its station, Z of the station plus this
/// line's hand-move z.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SlotPosition {
    pub slot: StationRef,
    pub station: StationId,
    pub x: f64,
    pub y: f64,
    pub z: f64,
}

/// Raw positions of every station of one state of a project.
///
/// Only meaningful for the project state it was computed from: the per-slot
/// accessors read that project's hand moves.
#[derive(Debug, Clone, PartialEq)]
pub struct RawPositions {
    frame: Option<usize>,
    anchors: Vec<Anchor>,
    stations: Vec<StationId>,
    station_to_dense: Vec<u32>,
    xy: Vec<[f64; 2]>,
    z: Vec<f64>,
    issues: Vec<PositionIssue>,
}

impl RawPositions {
    /// The frame datum's index.
    pub fn frame(&self) -> Option<usize> {
        self.frame
    }

    /// The anchor of each component (indexed like [`Topology::components`]).
    pub fn anchors(&self) -> &[Anchor] {
        &self.anchors
    }

    /// What the solver had to work around.
    pub fn issues(&self) -> &[PositionIssue] {
        &self.issues
    }

    /// A station's horizontal position.
    pub fn xy(&self, station: StationId) -> Option<[f64; 2]> {
        self.index(station).map(|d| self.xy[d])
    }

    /// A station's depth (without any line's hand-move z).
    pub fn z(&self, station: StationId) -> Option<f64> {
        self.index(station).map(|d| self.z[d])
    }

    /// A station's `[x, y, z]` (without any line's hand-move z) in one lookup.
    pub fn xyz(&self, station: StationId) -> Option<[f64; 3]> {
        self.index(station).map(|d| {
            let [x, y] = self.xy[d];
            [x, y, self.z[d]]
        })
    }

    /// Shallowest and deepest absolute slot depth across `project` without
    /// allocating a slot vector (`(0.0, 0.0)` when no slot is positioned).
    pub fn depth_extrema(&self, project: &Project) -> (f64, f64) {
        if project.lines().is_empty() || self.z.is_empty() {
            return (0.0, 0.0);
        }
        // Fast path: when no line carries a hand-move z and the positioned
        // stations match the project's topology, every station in `self.z`
        // appears verbatim on at least one slot, so a single linear scan over
        // `self.z` needs zero allocations and zero binary searches.
        if project
            .lines()
            .iter()
            .all(|line| line.hand_moves.is_empty())
            && self.stations == project.topology().stations()
        {
            return self
                .z
                .iter()
                .copied()
                .fold((f64::MAX, f64::MIN), |(lo, hi), z| (lo.min(z), hi.max(z)));
        }
        let mut lo = f64::MAX;
        let mut hi = f64::MIN;
        let mut seen = false;
        for line in project.lines() {
            for station in line.stations() {
                let Some(z) = self.z(station) else {
                    continue;
                };
                let z = line.hand_moves.get(&station).map_or(z, |hand| z + hand[2]);
                lo = lo.min(z);
                hi = hi.max(z);
                seen = true;
            }
        }
        if seen {
            (lo, hi)
        } else {
            (0.0, 0.0)
        }
    }

    /// Every positioned station with its `[x, y, z]`, ascending by id.
    pub fn iter(&self) -> impl Iterator<Item = (StationId, [f64; 3])> + '_ {
        self.stations
            .iter()
            .zip(self.xy.iter().zip(&self.z))
            .map(|(&s, (xy, &z))| (s, [xy[0], xy[1], z]))
    }

    /// A slot's position: its station's XY, and its station's Z plus the
    /// line's hand-move z.
    pub fn slot(&self, project: &Project, slot: StationRef) -> Option<[f64; 3]> {
        let station = project.station_at(slot)?;
        let [x, y, z] = self.xyz(station)?;
        let hand_z = project
            .line(slot.line_id)
            .and_then(|line| line.hand_moves.get(&station))
            .map(|hand| hand[2]);
        Some([x, y, hand_z.map_or(z, |h| z + h)])
    }

    /// Every slot's position, in slot order (lines in list order, then chain
    /// index): the wire's per-slot list (plan 3.5).
    pub fn slots(&self, project: &Project) -> Vec<SlotPosition> {
        let capacity: usize = project
            .lines()
            .iter()
            .map(|line| line.shots.len() + 1)
            .sum();
        let mut out = Vec::with_capacity(capacity);
        for line in project.lines() {
            for (index, station) in line.stations().enumerate() {
                let Some([x, y, z]) = self.xyz(station) else {
                    continue;
                };
                let z = line.hand_moves.get(&station).map_or(z, |hand| z + hand[2]);
                out.push(SlotPosition {
                    slot: StationRef::new(line.id, index as u32),
                    station,
                    x,
                    y,
                    z,
                });
            }
        }
        out
    }

    #[inline]
    fn index(&self, station: StationId) -> Option<usize> {
        lookup_dense(&self.stations, &self.station_to_dense, station)
    }
}

/// Horizontal layout state shared by the traversal.
pub(super) struct Layout {
    pub(super) xy: Vec<[f64; 2]>,
    pub(super) placed: Vec<bool>,
    /// Per line list position: the chain index the line was walked from
    /// ([`NOT_WALKED`] until it is). In a valid model (a forest) that is the
    /// line's station nearest the anchor, and every other station of the
    /// line is placed by this walk.
    pub(super) entry: Vec<usize>,
}

/// [`Layout::entry`] of a line not walked yet.
pub(super) const NOT_WALKED: usize = usize::MAX;

impl Layout {
    pub(super) fn new(topology: &Topology, line_count: usize) -> Self {
        let n = topology.stations().len();
        Self {
            xy: vec![[0.0, 0.0]; n],
            placed: vec![false; n],
            entry: vec![NOT_WALKED; line_count],
        }
    }
}

impl Project {
    /// The frame datum: the first datum, in list order, whose station is on a
    /// line.
    pub fn frame_datum(&self) -> Option<usize> {
        let topology = self.topology();
        self.datums
            .iter()
            .position(|datum| topology.contains(datum.station))
    }

    /// The placement datum of each component (its first datum in list order),
    /// indexed like [`Topology::components`].
    pub fn placement_datums(&self) -> Vec<Option<usize>> {
        let topology = self.topology();
        let mut out = vec![None; topology.components().len()];
        for (index, datum) in self.datums.iter().enumerate() {
            if let Some(c) = topology.component_of(datum.station) {
                out[c].get_or_insert(index);
            }
        }
        out
    }

    /// Where placement datum `datum` puts its station: `gps_to_local(gps,
    /// frame) + correction`, the frame datum at `(0, 0) + correction`. `None`
    /// when there is no frame or no such datum.
    pub fn datum_anchor_position(&self, datum: usize) -> Option<[f64; 2]> {
        self.datum_anchor_position_in(datum, self.frame_datum()?)
    }

    /// [`Self::datum_anchor_position`] with the frame datum already known.
    fn datum_anchor_position_in(&self, datum: usize, frame: usize) -> Option<[f64; 2]> {
        let d = self.datums.get(datum)?;
        let base = if datum == frame {
            [0.0, 0.0]
        } else {
            let (x, y) = gps_to_local(&d.gps, &self.datums.get(frame)?.gps);
            [x, y]
        };
        Some(match d.correction {
            Some([cx, cy]) => [base[0] + cx, base[1] + cy],
            None => base,
        })
    }

    /// The anchor of every component (plan 3.3), indexed like
    /// [`Topology::components`].
    pub fn component_anchors(&self) -> Vec<Anchor> {
        let topology = self.topology();
        let placement_datums = self.placement_datums();
        let frame = self.frame_datum();
        let mut placements: Vec<Option<usize>> = vec![None; topology.components().len()];
        for (index, placement) in self.placements.iter().enumerate() {
            if let Some(c) = topology.component_of(placement.station) {
                placements[c].get_or_insert(index);
            }
        }
        topology
            .components()
            .iter()
            .enumerate()
            .map(|(c, component)| {
                if let Some(datum) = placement_datums[c] {
                    let station = self.datums[datum].station;
                    let at = frame
                        .and_then(|frame| self.datum_anchor_position_in(datum, frame))
                        .unwrap_or([0.0, 0.0]);
                    Anchor::Datum { datum, station, at }
                } else if let Some(placement) = placements[c] {
                    let p = self.placements[placement];
                    Anchor::Placement {
                        placement,
                        station: p.station,
                        at: [p.x, p.y],
                    }
                } else {
                    Anchor::Unanchored {
                        station: component.lowest_station().unwrap_or_default(),
                    }
                }
            })
            .collect()
    }

    /// Raw positions and depths of every station (plan 3.3-3.5).
    pub fn raw_positions(&self) -> RawPositions {
        #[cfg(any(test, feature = "test-support"))]
        super::perf_counters::bump_raw_positions();
        let topology = self.topology();
        let anchors = self.component_anchors();
        let mut layout = Layout::new(topology, self.lines.len());
        let mut issues = Vec::new();
        for anchor in &anchors {
            if let Anchor::Unanchored { station } = anchor {
                issues.push(PositionIssue::UnanchoredComponent {
                    lowest_station: *station,
                });
            }
            self.walk_component(topology, anchor.station(), anchor.at(), &mut layout);
        }
        let z = self.depths(topology, &layout.xy, &anchors);
        RawPositions {
            frame: self.frame_datum(),
            anchors,
            stations: topology.stations().to_vec(),
            station_to_dense: topology.station_to_dense().to_vec(),
            xy: layout.xy,
            z,
            issues,
        }
    }

    /// Whether a closure is a rigid tie in this state (plan 3.6): `Tie`
    /// always; `Move` while its ends are within [`ALIGNMENT_TOLERANCE_M`]
    /// horizontally and the tie would not join two datum-held components;
    /// anything else never.
    pub fn closure_is_aligned(&self, positions: &RawPositions, closure: &LoopClosure) -> bool {
        let topology = self.topology();
        is_aligned(topology, positions.anchors(), closure, |s| positions.xy(s))
    }

    /// Lay out the component holding `start` with `start` at `at`, walking
    /// every line once. Stations already placed are left alone.
    pub(super) fn walk_component(
        &self,
        topology: &Topology,
        start: StationId,
        at: [f64; 2],
        layout: &mut Layout,
    ) {
        let Some(d0) = topology.dense(start) else {
            return;
        };
        if layout.placed[d0] {
            return;
        }
        layout.xy[d0] = at;
        layout.placed[d0] = true;
        let mut queue = VecDeque::from([d0]);
        let mut sorted_slots: Vec<StationRef> = Vec::new();
        while let Some(d) = queue.pop_front() {
            let p = layout.xy[d];
            // Lines in id order, not display order: reordering the line list
            // must not change a single bit of a position.
            let raw_slots = topology.slots_of_dense(d);
            let slots: &[StationRef] = if raw_slots.len() <= 1 {
                raw_slots
            } else {
                sorted_slots.clear();
                sorted_slots.extend_from_slice(raw_slots);
                sorted_slots.sort_unstable();
                &sorted_slots
            };
            for &slot in slots {
                let Some(position) = topology.line_position(slot.line_id) else {
                    continue;
                };
                if layout.entry[position] != NOT_WALKED {
                    continue;
                }
                let index = slot.station_index as usize;
                layout.entry[position] = index;
                self.fold_line(topology, position, index, p, |station, shown| {
                    if let Some(d) = topology.dense(station) {
                        if !layout.placed[d] {
                            layout.xy[d] = shown;
                            layout.placed[d] = true;
                            queue.push_back(d);
                        }
                    }
                });
            }
        }
    }

    /// The line at list position `position` walked outwards from chain index
    /// `index`, whose station is shown at `p`: `visit` gets every other
    /// station of the chain with its shown position, forwards from `index`
    /// first, then backwards. The one arithmetic of the traversal (each
    /// position is the previous one plus today's shot vector, hand moves
    /// applied per line), shared by the full walk and the incremental one of
    /// a run of shot edits (`edit/shot_run.rs`), so the two agree to the bit.
    pub(super) fn fold_line(
        &self,
        topology: &Topology,
        position: usize,
        index: usize,
        p: [f64; 2],
        mut visit: impl FnMut(StationId, [f64; 2]),
    ) {
        let (Some(line), Some(chain)) = (self.lines.get(position), topology.chain_at(position))
        else {
            return;
        };
        let Some(&from) = chain.get(index) else {
            return;
        };
        let reference = self.azimuth_reference_for(line);
        let origin = match line.hand_moves.get(&from) {
            Some(hand) => [p[0] - hand[0], p[1] - hand[1]],
            None => p,
        };
        let mut place = |k: usize, chain_xy: [f64; 2]| {
            let station = chain[k];
            let shown = match line.hand_moves.get(&station) {
                Some(hand) => [chain_xy[0] + hand[0], chain_xy[1] + hand[1]],
                None => chain_xy,
            };
            visit(station, shown);
        };
        let mut c = origin;
        for k in index + 1..chain.len() {
            let v = line.shots[k - 1].vector(reference);
            c = [c[0] + v[0], c[1] + v[1]];
            place(k, c);
        }
        let mut c = origin;
        for k in (0..index).rev() {
            let v = line.shots[k].vector(reference);
            c = [c[0] - v[0], c[1] - v[1]];
            place(k, c);
        }
    }

    /// Depth of every station (plan 3.4), indexed like `topology.stations()`.
    fn depths(&self, topology: &Topology, xy: &[[f64; 2]], anchors: &[Anchor]) -> Vec<f64> {
        let n = topology.stations().len();
        let mut z = vec![0.0; n];
        if n == 0 {
            return z;
        }
        let position_of = |s: StationId| topology.dense(s).map(|d| xy[d]);
        let mut parent: Vec<usize> = Vec::new();
        for closure in &self.closures {
            if !is_aligned(topology, anchors, closure, position_of) {
                continue;
            }
            if let (Some(a), Some(b)) = (topology.dense(closure.a), topology.dense(closure.b)) {
                if a == b {
                    continue;
                }
                if parent.is_empty() {
                    parent = (0..n).collect();
                }
                let (ra, rb) = (find(&mut parent, a), find(&mut parent, b));
                if ra != rb {
                    parent[ra.max(rb)] = ra.min(rb);
                }
            }
        }

        let mut scratch_slots: Vec<StationRef> = Vec::new();
        if parent.is_empty() {
            for (d, out_z) in z.iter_mut().enumerate() {
                *out_z = self.singleton_depth(topology, d, &mut scratch_slots);
            }
            return z;
        }

        let mut root_of = vec![0usize; n];
        let mut group_size = vec![0u32; n];
        for (d, slot) in root_of.iter_mut().enumerate() {
            let root = find(&mut parent, d);
            *slot = root;
            group_size[root] += 1;
        }
        let mut multi_groups: HashMap<usize, Vec<usize>> = HashMap::new();
        for (d, &root) in root_of.iter().enumerate() {
            if group_size[root] == 1 {
                z[d] = self.singleton_depth(topology, d, &mut scratch_slots);
            } else {
                multi_groups.entry(root).or_default().push(d);
            }
        }
        for group in multi_groups.values() {
            scratch_slots.clear();
            for &d in group {
                scratch_slots.extend_from_slice(topology.slots_of_dense(d));
            }
            if scratch_slots.len() > 1 {
                scratch_slots.sort_unstable();
            }
            let depth = self.mean_depth_direct(topology, &scratch_slots);
            for &d in group {
                z[d] = depth;
            }
        }
        z
    }

    /// Mean depth of an untied station at dense index `dense`, avoiding per-station
    /// temporary vectors while preserving exact sorted-slot summation order.
    fn singleton_depth(
        &self,
        topology: &Topology,
        dense: usize,
        scratch_slots: &mut Vec<StationRef>,
    ) -> f64 {
        if let Some((slot, pos)) = topology.single_slot_with_pos(dense) {
            return self.single_slot_mean_depth(pos, slot.station_index as usize);
        }
        let raw_slots = topology.slots_of_dense(dense);
        if raw_slots.len() <= 1 {
            self.mean_depth_direct(topology, raw_slots)
        } else {
            scratch_slots.clear();
            scratch_slots.extend_from_slice(raw_slots);
            scratch_slots.sort_unstable();
            self.mean_depth_direct(topology, scratch_slots)
        }
    }

    /// Mean depth of a single slot at line list position `pos` and chain index `index`.
    #[inline]
    fn single_slot_mean_depth(&self, pos: usize, index: usize) -> f64 {
        let Some(line) = self.lines.get(pos) else {
            return 0.0;
        };
        let mut sum = -0.0_f64;
        let mut count = 0usize;
        if index > 0 {
            if let Some(shot) = line.shots.get(index - 1) {
                sum += shot.depth_out;
                count += 1;
            }
        }
        if let Some(shot) = line.shots.get(index) {
            sum += shot.depth_in;
            count += 1;
        }
        if count == 0 {
            0.0
        } else {
            sum / count as f64
        }
    }

    /// Allocation-free mean of depth readings at `slots`, summed left-to-right in
    /// the given slot order (bit-exact with [`Self::depth_readings_at`]).
    fn mean_depth_direct(&self, topology: &Topology, slots: &[StationRef]) -> f64 {
        let mut sum = -0.0_f64;
        let mut count = 0usize;
        for &slot in slots {
            let Some(line) = topology
                .line_position(slot.line_id)
                .and_then(|pos| self.lines.get(pos))
            else {
                continue;
            };
            let index = slot.station_index as usize;
            if index > 0 {
                if let Some(shot) = line.shots.get(index - 1) {
                    sum += shot.depth_out;
                    count += 1;
                }
            }
            if let Some(shot) = line.shots.get(index) {
                sum += shot.depth_in;
                count += 1;
            }
        }
        if count == 0 {
            0.0
        } else {
            sum / count as f64
        }
    }

    /// The depth readings at `slots`, in the given order: per slot, the
    /// incoming shot's `depth_out`, then the outgoing shot's `depth_in`.
    pub fn depth_readings_at(&self, slots: &[StationRef]) -> Vec<f64> {
        self.depth_readings_by_slot(slots)
            .into_iter()
            .map(|(_, depth)| depth)
            .collect()
    }

    /// [`Self::depth_readings_at`], each reading with the slot it is read at.
    pub fn depth_readings_by_slot(&self, slots: &[StationRef]) -> Vec<(StationRef, f64)> {
        let mut depths = Vec::new();
        for &slot in slots {
            let Some(line) = self.line(slot.line_id) else {
                continue;
            };
            let index = slot.station_index as usize;
            if index > 0 {
                if let Some(shot) = line.shots.get(index - 1) {
                    depths.push((slot, shot.depth_out));
                }
            }
            if let Some(shot) = line.shots.get(index) {
                depths.push((slot, shot.depth_in));
            }
        }
        depths
    }

    /// Every slot of the stations in `group`, in canonical sorted slot order
    /// (the order [`Self::depths`] sums their readings in).
    pub fn depth_group_slots(&self, group: &[StationId]) -> Vec<StationRef> {
        let topology = self.topology();
        let mut slots: Vec<StationRef> = group
            .iter()
            .flat_map(|&station| topology.slots_of(station).iter().copied())
            .collect();
        if slots.len() > 1 {
            slots.sort_unstable();
        }
        slots
    }

    /// Every depth reading that goes into `station`'s depth in `positions`
    /// (this state's [`Self::raw_positions`]), with its slot, in the order the
    /// mean sums them: the readings at the station and at every station tied
    /// to it transitively by rigid closures ([`Self::closure_is_aligned`]),
    /// in sorted slot order. Empty for an unknown station.
    pub fn depth_readings_of(
        &self,
        positions: &RawPositions,
        station: StationId,
    ) -> Vec<(StationRef, f64)> {
        let topology = self.topology();
        if topology.dense(station).is_none() {
            return Vec::new();
        }
        let anchors = positions.anchors();
        let mut adj: HashMap<StationId, Vec<StationId>> = HashMap::new();
        for closure in &self.closures {
            if is_aligned(topology, anchors, closure, |s| positions.xy(s)) {
                adj.entry(closure.a).or_default().push(closure.b);
                adj.entry(closure.b).or_default().push(closure.a);
            }
        }
        let mut group = vec![station];
        if !adj.is_empty() {
            let mut visited: HashSet<StationId> = HashSet::from([station]);
            let mut next = 0;
            while let Some(&at) = group.get(next) {
                next += 1;
                if let Some(neighbours) = adj.get(&at) {
                    for &other in neighbours {
                        if visited.insert(other) && topology.dense(other).is_some() {
                            group.push(other);
                        }
                    }
                }
            }
        }
        let slots = self.depth_group_slots(&group);
        self.depth_readings_by_slot(&slots)
    }
}

/// [`Project::closure_is_aligned`] over precomputed state: `anchors[c]` says
/// whether component `c` holds a datum, queried in O(1) without allocating a
/// per-closure flag vector.
pub(super) fn is_aligned(
    topology: &Topology,
    anchors: &[Anchor],
    closure: &LoopClosure,
    position_of: impl Fn(StationId) -> Option<[f64; 2]>,
) -> bool {
    match closure.strategy {
        ClosureStrategy::Tie => true,
        ClosureStrategy::Move => {
            let (Some([ax, ay]), Some([bx, by])) = (position_of(closure.a), position_of(closure.b))
            else {
                return false;
            };
            let gap = ((ax - bx).powi(2) + (ay - by).powi(2)).sqrt();
            // A non-finite gap is unmeasurable, and an unmeasurable snap is torn.
            if gap.is_nan() || gap >= ALIGNMENT_TOLERANCE_M {
                return false;
            }
            match (
                topology.component_of(closure.a),
                topology.component_of(closure.b),
            ) {
                (Some(ca), Some(cb)) if ca != cb => {
                    let both = anchors.get(ca).is_some_and(|a| a.datum().is_some())
                        && anchors.get(cb).is_some_and(|a| a.datum().is_some());
                    !both
                }
                (Some(_), Some(_)) => true,
                _ => false,
            }
        }
        ClosureStrategy::Batch
        | ClosureStrategy::LeastSquaresWeighted
        | ClosureStrategy::ProportionalByLength
        | ClosureStrategy::EqualDistribution => false,
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used, reason = "test module: known-valid literals")]
mod tests {
    use super::*;
    use crate::survey::{LineMeta, StartAt};
    use crate::ShotData;

    fn shot_with_depths(depth_in: f64, depth_out: f64) -> ShotData {
        ShotData {
            azimuth_in: 0.0,
            azimuth_out: 0.0,
            length: 10.0,
            depth_in,
            depth_out,
            ..ShotData::default()
        }
    }

    #[test]
    fn negative_zero_depth_averaging_matches_iterator_sum_identity() {
        let mut project = Project::new("neg-zero-depths", None);

        // Line 1: s0 (endpoint) -- s1 (junction) -- s2 (endpoint, tied to s3)
        let l1 = project
            .add_line(
                LineMeta {
                    name: Some("L1".into()),
                    ..LineMeta::default()
                },
                StartAt::New,
                vec![shot_with_depths(-0.0, -0.0), shot_with_depths(-0.0, -0.0)],
            )
            .unwrap();
        let c1 = project.topology().chain(l1).unwrap().to_vec();

        // Line 2 branches from junction s1 with all -0.0 readings.
        let l2 = project
            .add_line(
                LineMeta {
                    name: Some("L2".into()),
                    ..LineMeta::default()
                },
                StartAt::Station(c1[1]),
                vec![shot_with_depths(-0.0, -0.0)],
            )
            .unwrap();
        let c2 = project.topology().chain(l2).unwrap().to_vec();

        // Line 3 is a separate component whose start s3 is rigidly tied to s2,
        // and whose end s4 has mixed (-0.0, +0.0) readings.
        let l3 = project
            .add_line(
                LineMeta {
                    name: Some("L3".into()),
                    ..LineMeta::default()
                },
                StartAt::New,
                vec![shot_with_depths(-0.0, -0.0), shot_with_depths(0.0, 0.0)],
            )
            .unwrap();
        let c3 = project.topology().chain(l3).unwrap().to_vec();
        project.push_closure(c1[2], Some(l1), c3[0], Some(l3), ClosureStrategy::Tie);

        // Line 4 has zero shots (count == 0 -> explicit +0.0).
        let l4 = project
            .add_line(
                LineMeta {
                    name: Some("Empty".into()),
                    ..LineMeta::default()
                },
                StartAt::New,
                Vec::new(),
            )
            .unwrap();
        let empty_station = project.topology().chain(l4).unwrap()[0];

        let raw = project.raw_positions();
        let neg_zero = (-0.0_f64).to_bits();
        let pos_zero = 0.0_f64.to_bits();

        // Endpoint (single slot, 1 reading = -0.0)
        assert_eq!(raw.z(c1[0]).unwrap().to_bits(), neg_zero);
        assert_eq!(raw.z(c2[1]).unwrap().to_bits(), neg_zero);
        // Junction (multi-slot untied station, 3 readings all -0.0)
        assert_eq!(raw.z(c1[1]).unwrap().to_bits(), neg_zero);
        // Tied group (c1[2] and c3[0], all readings -0.0)
        assert_eq!(raw.z(c1[2]).unwrap().to_bits(), neg_zero);
        assert_eq!(raw.z(c3[0]).unwrap().to_bits(), neg_zero);
        // Middle station with (-0.0 + +0.0) / 2 -> +0.0 (matching Iterator::sum)
        assert_eq!(raw.z(c3[1]).unwrap().to_bits(), pos_zero);
        // Zero-shot station (count == 0) -> explicit +0.0
        assert_eq!(raw.z(empty_station).unwrap().to_bits(), pos_zero);

        // Cross-check every station against depth_readings_at().into_iter().sum().
        for &station in project.topology().stations() {
            let readings = project.depth_readings_of(&raw, station);
            let expected = if readings.is_empty() {
                0.0
            } else {
                readings.iter().map(|&(_, d)| d).sum::<f64>() / readings.len() as f64
            };
            assert_eq!(
                raw.z(station).unwrap().to_bits(),
                expected.to_bits(),
                "station {station} depth bits must match Iterator::sum"
            );
        }
    }
}
