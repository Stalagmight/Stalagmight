//! Station names (RS, plan 2026-11-23) and shot-uuid identity.
//!
//! Every line shows a node by its **shown identity** ([`Project::shown`]):
//! the node's own identity, or, for a loop end a closure archives, the kept
//! end's. A merged junction shows its kept station on every line; the
//! stations a merge did not keep are records, shown nowhere, whose names
//! count toward no uniqueness. Invariant N8 (RS-FX5, "dotted slots don't
//! collide"): on each line, the **native slots** ([`NativeSlots`]: a slot
//! that shows its own node's identity on one of the node's native lines)
//! that show different identities have different names. A foreign slot (a
//! record names its line: it shows the kept station with the kept station's
//! home-line dot) and a loop end (a closure archives its node: it shows the
//! kept end with the loop mark) show another station's identity and count
//! toward no uniqueness, against native slots or each other: on Branch, the
//! junction's foreign "12" (Main / 12) and Branch's own "12" are both
//! shown.
//!
//! A rename addresses the shown identity, so it is checked on every line
//! that identity is native on ([`Project::conflicts_with_name`]). Repeats an
//! operation makes are settled by **rule L** ([`Project::letter_collisions`],
//! RS 2): the colliding identity shown on fewer lines takes the existing
//! letter suffix ([`crate::station_naming::name_with_free_letter`]: `5` ->
//! `5a`, `Junction` -> `Junction-a`); on a tie the one new on the line does;
//! an identity shown on more lines than the one it collides with is never
//! lettered, and chain order never decides. A letter is free among the
//! native slots of every line the lettered identity is native on.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use crate::station_naming::{letter_candidate, name_with_free_letter};
use crate::{LineId, StationId, StationRef};

use super::{Project, ShotLocation, ShownIndex, Topology};

/// Letters a search tries from its cursors before it takes the first letter
/// free on every line instead ([`Lettering::free_letter`]).
const LETTER_PROBES: u64 = 64;

/// Another station holding the same name on a shared line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NameConflict {
    /// A line both stations are shown on.
    pub line: LineId,
    /// The other station (the identity it shows).
    pub other: StationId,
}

/// An N8 collision: on `line`, `name` is shown by several identities.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NameCollision {
    pub line: LineId,
    pub name: String,
    /// The identities (their Station IDs) shown by `name` on the line, in
    /// chain order of their first slot.
    pub identities: Vec<StationId>,
}

// All identities in a group have the same name at the start of the pass.
// Keeping just ids avoids copying a junction name for every incident line.
struct Collision {
    line: LineId,
    identities: Vec<StationId>,
}

/// A station rule L gave a letter suffix (RS 2), for the op's notice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LetteredStation {
    /// The identity renamed (its Station ID).
    pub station: StationId,
    /// The line it collided on.
    pub line: LineId,
    /// The identity it collided with, which kept the name.
    pub other: StationId,
    pub from: String,
    pub to: String,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum NameKey<'a> {
    Short(&'a str),
    Long(StationId),
}

impl Project {
    /// The name `node` is shown by on every line through it: its shown
    /// identity's name. `None` when the station does not exist.
    pub fn shown_name(&self, node: StationId) -> Option<&str> {
        self.shown_station(node).map(|s| s.name.as_str())
    }

    /// The name the slot shows ([`Self::shown_name`] of its node); `None`
    /// for a slot that does not exist.
    pub fn slot_name(&self, slot: StationRef) -> Option<&str> {
        let station = self
            .line(slot.line_id)?
            .station(slot.station_index as usize)?;
        self.shown_name(station)
    }

    /// Rename the identity `node` shows (every line it is shown on shows
    /// the new name). No checks.
    pub fn set_shown_name(&mut self, node: StationId, name: String) {
        let identity = self.shown(node);
        if let Some(s) = self.stations.get_mut(&identity) {
            s.name = name;
            self.note_outer_tx_step();
        }
    }

    /// The comment `node` is shown with: its shown identity's (RS 5.1).
    pub fn shown_comment(&self, node: StationId) -> Option<&str> {
        self.shown_station(node)?.comment.as_deref()
    }

    /// Set the comment of the identity `node` shows (a loop end's edit goes
    /// to the kept end's identity, RS 5.4); an empty one is none. No checks.
    pub fn set_shown_comment(&mut self, node: StationId, comment: Option<String>) {
        let identity = self.shown(node);
        if let Some(s) = self.stations.get_mut(&identity) {
            s.comment = comment.filter(|text| !text.is_empty());
            self.note_outer_tx_step();
        }
    }

    /// Every `(identity, line)` pair of a native slot of this state
    /// ([`NativeSlots`]), for rule L's "new on the line": an identity a line
    /// showed only through a foreign slot or a loop end was not there by its
    /// own name.
    pub(super) fn native_pairs(&self) -> BTreeSet<(StationId, LineId)> {
        let topology = self.topology();
        let native = NativeSlots::of(self);
        let mut out = BTreeSet::new();
        for (position, line) in self.lines.iter().enumerate() {
            for &node in topology.chain_at(position).unwrap_or(&[]) {
                if native.is_native(node, line.id) {
                    out.insert((node, line.id));
                }
            }
        }
        out
    }

    /// Whether `slot` is a native slot ([`NativeSlots`]): it shows its own
    /// node's identity on a native line of the node, so its name counts for
    /// N8. `false` for a foreign slot, a loop end and a slot that does not
    /// exist.
    pub fn is_native_slot(&self, slot: StationRef) -> bool {
        self.station_at(slot)
            .is_some_and(|node| self.is_native_slot_of(node, slot.line_id))
    }

    /// [`Self::is_native_slot`] for `node`'s slot on `line`: `line` passes
    /// the node, no record of it names `line` and no closure archives it.
    pub fn is_native_slot_of(&self, node: StationId, line: LineId) -> bool {
        self.is_native(node, line) && !self.is_closure_archived(node)
    }

    /// The lines `identity` is native on (RS-FX5): the native lines of the
    /// node holding it, none when a closure archives that node. N8 checks a
    /// rename of the identity there only; its foreign slots and loop ends on
    /// other lines are exempt.
    pub fn native_lines_of_identity(&self, identity: StationId) -> Vec<LineId> {
        if self.is_closure_archived(identity) {
            return Vec::new();
        }
        self.native_lines(identity)
    }

    /// The identities other than `identity` that native slots of `lines`
    /// show by `name`.
    fn conflicts_on_lines(
        &self,
        identity: StationId,
        lines: &[LineId],
        name: &str,
    ) -> Vec<NameConflict> {
        let topology = self.topology();
        let native = NativeSlots::of(self);
        let mut out = Vec::new();
        for &line in lines {
            for &node in topology.chain(line).unwrap_or(&[]) {
                if node != identity
                    && native.is_native(node, line)
                    && self.stations.get(&node).is_some_and(|s| s.name == name)
                    && !out.contains(&NameConflict { line, other: node })
                {
                    out.push(NameConflict { line, other: node });
                }
            }
        }
        out
    }

    /// The stations sharing the name `node` shows, on a line its identity is
    /// native on, by line (list order), then chain order.
    pub fn name_conflicts(&self, node: StationId) -> Vec<NameConflict> {
        match self.shown_station(node) {
            Some(s) => self.conflicts_with_name(node, &s.name),
            None => Vec::new(),
        }
    }

    /// What renaming the identity `node` shows to `name` would collide with
    /// (N8, RS-FX5): the other identities native slots show by `name` on a
    /// line that identity is native on. A rename through a foreign slot or a
    /// loop end addresses the kept station, so it is checked on the kept
    /// station's own lines only.
    pub fn conflicts_with_name(&self, node: StationId, name: &str) -> Vec<NameConflict> {
        let identity = self.shown(node);
        self.conflicts_on_lines(identity, &self.native_lines_of_identity(identity), name)
    }

    /// Every name the identity `node` shows must not repeat: the names the
    /// native slots of the lines it is native on show other identities by.
    pub fn names_around(&self, node: StationId) -> BTreeSet<String> {
        let identity = self.shown(node);
        let topology = self.topology();
        let native = NativeSlots::of(self);
        let mut taken = BTreeSet::new();
        for line in self.native_lines_of_identity(identity) {
            for &other in topology.chain(line).unwrap_or(&[]) {
                if other != identity && native.is_native(other, line) {
                    if let Some(s) = self.stations.get(&other) {
                        taken.insert(s.name.clone());
                    }
                }
            }
        }
        taken
    }

    /// Compare a long junction name once per station, even if it is native
    /// on thousands of lines. Short names can be compared directly.
    pub(super) fn long_name_keys(&self) -> HashMap<StationId, StationId> {
        let mut keys = HashMap::new();
        let mut first = HashMap::new();
        for (&node, station) in &self.stations {
            if station.name.len() > 128 {
                keys.insert(node, *first.entry(station.name.as_str()).or_insert(node));
            }
        }
        keys
    }

    /// The N8 repeats of the line at list `position`, in chain order: each
    /// `(name, first, second)` where a native slot shows identity `second`
    /// by the name identity `first` showed at an earlier native slot (each
    /// pair once). Foreign slots and loop ends are left out (RS-FX5).
    pub(super) fn line_name_repeats<'a>(
        &'a self,
        topology: &'a Topology,
        native: &NativeSlots,
        long_names: &HashMap<StationId, StationId>,
        position: usize,
    ) -> Vec<(&'a str, StationId, StationId)> {
        let (Some(chain), Some(line)) = (topology.chain_at(position), self.lines.get(position))
        else {
            return Vec::new();
        };
        // A native slot shows its own node's identity.
        let named = |node: &StationId| {
            if !native.is_native(*node, line.id) {
                return None;
            }
            let name = self.stations.get(node)?.name.as_str();
            let key = long_names
                .get(node)
                .map_or(NameKey::Short(name), |&id| NameKey::Long(id));
            Some((key, *node))
        };
        // Fast path: no name on two identities of the chain.
        let mut sorted: Vec<_> = chain.iter().filter_map(named).collect();
        sorted.sort_unstable();
        if sorted
            .windows(2)
            .all(|w| w[0].0 != w[1].0 || w[0].1 == w[1].1)
        {
            return Vec::new();
        }
        let mut seen: BTreeMap<NameKey<'_>, StationId> = BTreeMap::new();
        // Each pair once (a crafted chain may pass a node twice), by a set: a
        // crafted line of one name repeated by every station must not cost a
        // scan of the repeats per slot.
        let mut reported: HashSet<(StationId, StationId)> = HashSet::new();
        let mut out: Vec<(&str, StationId, StationId)> = Vec::new();
        for node in chain {
            let Some((name, identity)) = named(node) else {
                continue;
            };
            match seen.get(&name) {
                Some(&first) if first != identity => {
                    if reported.insert((first, identity)) {
                        if let Some(station) = self.stations.get(node) {
                            out.push((station.name.as_str(), first, identity));
                        }
                    }
                }
                Some(_) => {}
                None => {
                    seen.insert(name, identity);
                }
            }
        }
        out
    }

    /// The N8 collisions of the line at list `position`: each name its
    /// native slots show more than one identity by, with those identities.
    fn line_collisions(
        &self,
        topology: &Topology,
        native: &NativeSlots,
        long_names: &HashMap<StationId, StationId>,
        position: usize,
    ) -> Vec<Collision> {
        let Some(line) = self.lines.get(position) else {
            return Vec::new();
        };
        // A name's repeats all name the identity that showed it first and
        // each later identity once (`line_name_repeats`), so the collision of
        // a name is found by a map and its identities need no repeat check.
        let mut out: Vec<Collision> = Vec::new();
        let mut of_name: HashMap<StationId, usize> = HashMap::new();
        for (_, first, second) in self.line_name_repeats(topology, native, long_names, position) {
            if let Some(&at) = of_name.get(&first) {
                out[at].identities.push(second);
            } else {
                of_name.insert(first, out.len());
                out.push(Collision {
                    line: line.id,
                    identities: vec![first, second],
                });
            }
        }
        out
    }

    /// Every N8 collision (RS 3, RS-FX5: among native slots), by line (list
    /// order), then chain order.
    pub fn name_collisions(&self) -> Vec<NameCollision> {
        let topology = self.topology();
        let native = NativeSlots::of(self);
        let long_names = self.long_name_keys();
        (0..self.lines.len())
            .flat_map(|position| self.line_collisions(topology, &native, &long_names, position))
            .filter_map(|group| {
                Some(NameCollision {
                    line: group.line,
                    name: self.stations.get(group.identities.first()?)?.name.clone(),
                    identities: group.identities,
                })
            })
            .collect()
    }

    /// Rule L (RS 2): settle every N8 collision (among native slots,
    /// RS-FX5) by lettering, of the identities sharing a name on a line, all
    /// but the one shown on the most lines (every line, its foreign slots
    /// and loop ends included; on a tie: the one a native slot of the line
    /// already showed in `before`, then the lowest Station ID). Each letter
    /// is free among the native slots of every line the lettered identity is
    /// native on, so no letter makes a new collision and the pass ends.
    /// Returns each letter, in the order given.
    pub fn letter_collisions(&mut self, before: &Project) -> Vec<LetteredStation> {
        self.letter_collisions_with(|| before.native_pairs())
    }

    /// Settle collisions using the original native slots, computed lazily
    /// because an upgraded file may have no collisions.
    pub fn letter_collisions_with(
        &mut self,
        before: impl FnOnce() -> BTreeSet<(StationId, LineId)>,
    ) -> Vec<LetteredStation> {
        self.letter_collisions_with_deadline(before, &|| Ok::<_, std::convert::Infallible>(()))
            .unwrap_or_else(|never| match never {})
    }

    /// Check the reader's deadline while scanning lines and assigning letters.
    /// On cancellation the caller must discard the partially upgraded copy.
    pub fn letter_collisions_with_deadline<E>(
        &mut self,
        before: impl FnOnce() -> BTreeSet<(StationId, LineId)>,
        in_time: &dyn Fn() -> Result<(), E>,
    ) -> Result<Vec<LetteredStation>, E> {
        let mut out = Vec::new();
        self.visit_letter_collisions(before, in_time, |station, line, other, from, to| {
            out.push(LetteredStation {
                station,
                line,
                other,
                from,
                to: to.to_owned(),
            });
        })?;
        Ok(out)
    }

    /// Report each rename as it happens so a reader can keep a bounded
    /// description without retaining every old and new name.
    pub fn visit_letter_collisions<E>(
        &mut self,
        before: impl FnOnce() -> BTreeSet<(StationId, LineId)>,
        in_time: &dyn Fn() -> Result<(), E>,
        mut renamed_station: impl FnMut(StationId, LineId, StationId, String, &str),
    ) -> Result<(), E> {
        let mut before = Some(before);
        let mut before_pairs: Option<BTreeSet<(StationId, LineId)>> = None;
        loop {
            in_time()?;
            let topology = self.topology();
            let native = NativeSlots::of(self);
            let long_names = self.long_name_keys();
            let mut collisions = Vec::new();
            for position in 0..self.lines.len() {
                in_time()?;
                collisions.extend(self.line_collisions(topology, &native, &long_names, position));
            }
            if collisions.is_empty() {
                break;
            }
            if before_pairs.is_none() {
                before_pairs = before.take().map(|f| f());
            }
            let Some(pairs) = before_pairs.as_ref() else {
                break;
            };
            let mut letters = Lettering::new(self);
            let mut renamed = HashSet::new();
            for collision in collisions {
                in_time()?;
                // A fresh letter is free on every native line, so the only
                // identities that still hold this name are the untouched ones.
                let mut holders = collision.identities;
                holders.retain(|id| !renamed.contains(id));
                if holders.len() < 2 {
                    continue;
                }
                let Some(keeper) = holders.iter().copied().max_by_key(|&id| {
                    (
                        letters.shown_line_count(id),
                        pairs.contains(&(id, collision.line)),
                        std::cmp::Reverse(id),
                    )
                }) else {
                    continue;
                };
                for identity in holders.into_iter().filter(|&id| id != keeper) {
                    in_time()?;
                    let Some(station) = self.stations.get(&identity) else {
                        continue;
                    };
                    let fresh = letters.free_letter(self, identity, &station.name);
                    letters.rename(identity, &station.name, &fresh);
                    let Some(station) = self.stations.get_mut(&identity) else {
                        continue;
                    };
                    let from = std::mem::replace(&mut station.name, fresh);
                    renamed.insert(identity);
                    renamed_station(identity, collision.line, keeper, from, &station.name);
                }
            }
            if renamed.is_empty() {
                break;
            }
        }
        Ok(())
    }

    /// The dialogs' other answer to each of `letters` (RS 4.1 step 6): the
    /// identity that kept the name is lettered instead, with a letter free on
    /// every line it is native on (RS-FX5) once the lettered identity has
    /// its name back. Called on the state rule L left (`letters` applied); each entry
    /// names the identity to rename (`station`), the one keeping the name
    /// (`other`), and the line, in the order of `letters`.
    pub fn alternative_letters(&self, letters: &[LetteredStation]) -> Vec<LetteredStation> {
        if letters.is_empty() {
            return Vec::new();
        }
        let mut unlettered = self.clone();
        for letter in letters.iter().rev() {
            if let Some(s) = unlettered.stations.get_mut(&letter.station) {
                s.name.clone_from(&letter.from);
            }
        }
        letters
            .iter()
            .map(|letter| {
                let mut taken = unlettered.names_around(letter.other);
                taken.insert(letter.from.clone());
                let to = name_with_free_letter(&letter.from, &|n| taken.contains(n));
                LetteredStation {
                    station: letter.other,
                    line: letter.line,
                    other: letter.station,
                    from: letter.from.clone(),
                    to,
                }
            })
            .collect()
    }

    /// The answers a dialog may send for `letters` (rule L's, called on the
    /// state it left, as [`Self::alternative_letters`]): each station of
    /// the collisions, with every letter offered it, rule L's or the other
    /// answer's ([`Project::apply_renames`] takes these verbatim).
    pub(super) fn offered_letters(
        &self,
        letters: &[LetteredStation],
    ) -> HashMap<StationId, Vec<String>> {
        let mut offered: HashMap<StationId, Vec<String>> = HashMap::new();
        for letter in letters.iter().chain(&self.alternative_letters(letters)) {
            offered
                .entry(letter.station)
                .or_default()
                .push(letter.to.clone());
        }
        offered
    }

    /// Whether some shot already has `uuid`.
    pub fn is_shot_uuid_taken(&self, uuid: &str) -> bool {
        self.shot_uuids().contains(uuid)
    }

    /// Where the shot with `uuid` is.
    pub fn shot_by_uuid(&self, uuid: &str) -> Option<ShotLocation> {
        self.shot_uuids().get(uuid)
    }

    /// Every shot uuid held by more than one shot, with all its places.
    pub fn duplicate_shot_uuids(&self) -> Vec<(String, Vec<ShotLocation>)> {
        self.shot_uuids()
            .duplicates()
            .map(|(uuid, locations)| (uuid.to_string(), locations.to_vec()))
            .collect()
    }

    /// A fresh v4 shot uuid no shot of the project has.
    pub fn mint_shot_uuid(&self) -> String {
        loop {
            let candidate = crate::Shot::uuid_or_mint(None);
            if !self.is_shot_uuid_taken(&candidate) {
                return candidate;
            }
        }
    }
}

/// Which slots count for N8 (RS-FX5, the user's decision of 2026-11-23,
/// "dotted slots don't collide"): a **native slot** shows its own node's
/// identity on a native line of the node. A foreign slot (a record of its
/// node names its line, so it shows the kept station with the home-line
/// dot) and a loop end (a closure archives its node, so it shows the kept
/// end with the loop mark) show another station's identity and are exempt,
/// against native slots and each other. Built once per pass: the shown
/// index and every `(node, line)` a record names, so a hub of thousands of
/// records costs its record lines once, not a scan of its records per slot.
pub struct NativeSlots {
    index: ShownIndex,
    named: HashSet<(StationId, LineId)>,
}

impl NativeSlots {
    /// The native slots of `project`.
    pub fn of(project: &Project) -> Self {
        let named = project
            .stations
            .values()
            .flat_map(|s| {
                s.archived
                    .iter()
                    .flat_map(move |r| r.lines.iter().map(move |&line| (s.id, line)))
            })
            .collect();
        Self {
            index: project.shown_index(),
            named,
        }
    }

    /// Whether the slot of `node` on `line` is native: no closure archives
    /// the node and no record of it names the line.
    pub fn is_native(&self, node: StationId, line: LineId) -> bool {
        !self.index.is_archived(node) && !self.named.contains(&(node, line))
    }

    /// The closure archives the slots were judged by.
    pub fn index(&self) -> &ShownIndex {
        &self.index
    }
}

/// One rule L pass's view of what the lines show (RS 2), worked out once per
/// pass and kept current as the pass letters: the lines each identity is
/// shown on (rule L's measure), the lines it is native on (where its letter
/// must be free) and how many native slots of each line show each name. A
/// letter is the first suffix free on every line the identity is native on,
/// as [`Project::names_around`] and [`name_with_free_letter`] give it, found
/// from per-line cursors instead of a fresh taken set per lettered station
/// (data review finding data-2).
struct Lettering {
    topology: Arc<Topology>,
    native: NativeSlots,
    /// The closure-archived nodes that show each identity (besides the
    /// identity's own node, [`Project::nodes_showing`]).
    archived_showing: HashMap<StationId, Vec<StationId>>,
    /// Per identity: how many lines it is shown on.
    shown_lines: HashMap<StationId, usize>,
    /// Per identity: each line it is native on, in the model's line order,
    /// with how many of that line's native slots show it.
    lines: HashMap<StationId, Vec<(LineId, usize)>>,
    /// Only the symbol table owns text. Each hub slot stores a number.
    symbols: HashMap<String, usize>,
    by_station: HashMap<StationId, usize>,
    names: HashMap<LineId, HashMap<usize, usize>>,
    /// Per `(line, base)`: no letter of `base` below this suffix number is
    /// free on the line (advanced as letters are taken).
    cursors: HashMap<(LineId, usize), u64>,
    /// How many native slots of the whole project show each name, once a
    /// search needs it.
    everywhere: Option<HashMap<usize, usize>>,
    /// Per base: no letter of it below this suffix number is free anywhere.
    everywhere_cursors: HashMap<String, u64>,
}

impl Lettering {
    fn new(project: &Project) -> Self {
        let native = NativeSlots::of(project);
        let mut archived_showing: HashMap<StationId, Vec<StationId>> = HashMap::new();
        for node in native.index().archived_nodes() {
            let shown = native.index().shown(node);
            if shown != node {
                archived_showing.entry(shown).or_default().push(node);
            }
        }
        Self {
            topology: project.topology_arc(),
            native,
            archived_showing,
            shown_lines: HashMap::new(),
            lines: HashMap::new(),
            symbols: HashMap::new(),
            by_station: HashMap::new(),
            names: HashMap::new(),
            cursors: HashMap::new(),
            everywhere: None,
            everywhere_cursors: HashMap::new(),
        }
    }

    /// How many lines `identity` is shown on ([`Project::lines_shown_on`]):
    /// rule L's measure, foreign slots and loop ends included.
    fn shown_line_count(&mut self, identity: StationId) -> usize {
        let topology = &self.topology;
        let archived = &self.archived_showing;
        *self.shown_lines.entry(identity).or_insert_with(|| {
            let mut positions: BTreeSet<usize> = BTreeSet::new();
            let nodes = std::iter::once(identity)
                .chain(archived.get(&identity).into_iter().flatten().copied());
            for node in nodes {
                for slot in topology.slots_of(node) {
                    if let Some(position) = topology.line_position(slot.line_id) {
                        positions.insert(position);
                    }
                }
            }
            positions.len()
        })
    }

    /// The lines `identity` is native on, with its native slots on each.
    fn lines_of(&mut self, identity: StationId) -> &[(LineId, usize)] {
        let topology = &self.topology;
        let native = &self.native;
        self.lines.entry(identity).or_insert_with(|| {
            let mut by_position: BTreeMap<usize, (LineId, usize)> = BTreeMap::new();
            for slot in topology.slots_of(identity) {
                if !native.is_native(identity, slot.line_id) {
                    continue;
                }
                if let Some(position) = topology.line_position(slot.line_id) {
                    by_position.entry(position).or_insert((slot.line_id, 0)).1 += 1;
                }
            }
            by_position.into_values().collect()
        })
    }

    fn symbol(&mut self, node: StationId, name: &str) -> usize {
        *self.by_station.entry(node).or_insert_with(|| {
            let next = self.symbols.len();
            *self.symbols.entry(name.to_owned()).or_insert(next)
        })
    }

    /// How many native slots of each line show each name, for `lines`.
    fn count_lines(&mut self, project: &Project, lines: &[(LineId, usize)]) {
        for &(line, _) in lines {
            if self.names.contains_key(&line) {
                continue;
            }
            let mut names = HashMap::new();
            let topology = Arc::clone(&self.topology);
            for &node in topology.chain(line).unwrap_or(&[]) {
                if !self.native.is_native(node, line) {
                    continue;
                }
                if let Some(s) = project.stations.get(&node) {
                    *names.entry(self.symbol(node, &s.name)).or_default() += 1;
                }
            }
            self.names.insert(line, names);
        }
    }

    fn taken_on(&self, line: LineId, symbol: Option<usize>) -> bool {
        symbol
            .and_then(|key| self.names.get(&line)?.get(&key))
            .is_some_and(|&n| n > 0)
    }

    /// Each distinct candidate is formed and hashed once across all the
    /// lines of this identity, even when its base is very long.
    fn furthest_cursor(&mut self, lines: &[(LineId, usize)], base: &str, symbol: usize) -> u64 {
        let mut candidates = HashMap::new();
        let mut furthest = 0;
        for &(line, _) in lines {
            let names = self.names.get(&line);
            let cursor = self.cursors.entry((line, symbol)).or_insert(0);
            loop {
                let key = candidates
                    .entry(*cursor)
                    .or_insert_with(|| self.symbols.get(&letter_candidate(base, *cursor)).copied());
                if key.and_then(|id| names?.get(&id)).is_none_or(|&n| n == 0) {
                    break;
                }
                *cursor += 1;
            }
            furthest = furthest.max(*cursor);
        }
        furthest
    }

    /// The letter rule L gives `identity` (shown by `base`): the first
    /// letter of `base` free among the native slots of every line it is
    /// native on. The search starts at the furthest of those lines' cursors
    /// (every letter below it is taken on that line); past [`LETTER_PROBES`]
    /// taken letters it takes the first letter of `base` no native slot of
    /// the project shows, which is free on those lines too, so a crafted
    /// file whose lines take letters in turn cannot make each search walk
    /// them all.
    fn free_letter(&mut self, project: &Project, identity: StationId, base: &str) -> String {
        let lines = self.lines_of(identity).to_vec();
        self.count_lines(project, &lines);
        let symbol = self.symbol(identity, base);
        let start = self.furthest_cursor(&lines, base, symbol);
        for suffix in start..start.saturating_add(LETTER_PROBES) {
            let name = letter_candidate(base, suffix);
            let candidate = self.symbols.get(&name).copied();
            if lines
                .iter()
                .all(|&(line, _)| !self.taken_on(line, candidate))
            {
                return name;
            }
        }
        if self.everywhere.is_none() {
            let topology = Arc::clone(&self.topology);
            let mut names = HashMap::new();
            for (position, line) in project.lines.iter().enumerate() {
                for &node in topology.chain_at(position).unwrap_or(&[]) {
                    if !self.native.is_native(node, line.id) {
                        continue;
                    }
                    if let Some(s) = project.stations.get(&node) {
                        *names.entry(self.symbol(node, &s.name)).or_default() += 1;
                    }
                }
            }
            self.everywhere = Some(names);
        }
        let cursor = self.everywhere_cursors.entry(base.to_string()).or_insert(0);
        loop {
            let name = letter_candidate(base, *cursor);
            if self
                .symbols
                .get(&name)
                .and_then(|key| self.everywhere.as_ref()?.get(key))
                .is_none_or(|&n| n == 0)
            {
                return name;
            }
            *cursor += 1;
        }
    }

    /// `identity` is now shown by `to` instead of `from`.
    fn rename(&mut self, identity: StationId, from: &str, to: &str) {
        let lines = self.lines_of(identity).to_vec();
        let from = self.symbol(identity, from);
        self.by_station.remove(&identity);
        let to = self.symbol(identity, to);
        let mut total = 0;
        for (line, slots) in lines {
            total += slots;
            if let Some(names) = self.names.get_mut(&line) {
                shift(names, from, to, slots);
            }
        }
        if let Some(everywhere) = self.everywhere.as_mut() {
            shift(everywhere, from, to, total);
        }
    }
}

/// Move `slots` slots of `counts` from name `from` to name `to`.
fn shift(counts: &mut HashMap<usize, usize>, from: usize, to: usize, slots: usize) {
    if let Some(n) = counts.get_mut(&from) {
        *n = n.saturating_sub(slots);
    }
    *counts.entry(to).or_default() += slots;
}

#[cfg(test)]
mod tests {
    use super::super::test_helpers::{add, at, flat, project};
    use super::super::StartAt;
    use super::Lettering;

    #[test]
    fn lettering_shared_long_names_keeps_one_change_for_thousands_of_lines() {
        let mut p = project();
        let line = add(&mut p, StartAt::New, vec![flat(0.0, 1.0)]);
        let first = p.lines()[0].clone();
        let second = at(&p, line, 1);
        for id in 1..4096 {
            p.lines_mut().push(super::super::Line {
                id,
                ..first.clone()
            });
        }
        let name = "x".repeat(3 * 1024 * 1024);
        p.set_shown_name(first.start, name.clone());
        p.set_shown_name(second, name.clone());
        let letters = p.letter_collisions_with(Default::default);
        assert_eq!(letters.len(), 1);
        assert_eq!(letters[0].from, name);
        assert_eq!(letters[0].to, format!("{name}-a"));
        assert!(p.name_collisions().is_empty());
    }

    #[test]
    fn lettering_checks_the_deadline_during_the_line_scan() {
        let mut p = project();
        for _ in 0..4 {
            add(&mut p, StartAt::New, vec![]);
        }
        let checks = std::cell::Cell::new(0);
        let result = p.letter_collisions_with_deadline(Default::default, &|| {
            checks.set(checks.get() + 1);
            if checks.get() == 3 {
                Err("expired")
            } else {
                Ok(())
            }
        });
        assert_eq!(result, Err("expired"));
    }

    #[test]
    fn every_line_at_a_large_hub_uses_one_name_symbol() {
        let mut p = project();
        add(&mut p, StartAt::New, vec![]);
        let first = p.lines()[0].clone();
        for id in 1..4096 {
            p.lines_mut().push(super::super::Line {
                id,
                ..first.clone()
            });
        }
        p.set_shown_name(first.start, "x".repeat(5 * 1024 * 1024));
        let mut letters = Lettering::new(&p);
        let lines = letters.lines_of(first.start).to_vec();
        assert_eq!(lines.len(), 4096);
        let fresh = letters.free_letter(&p, first.start, &p.stations[&first.start].name);
        assert!(fresh.ends_with("-a"));
        assert_eq!(letters.names.len(), 4096);
        assert_eq!(letters.symbols.len(), 1);
        assert!(letters
            .names
            .values()
            .all(|names| names.get(&0) == Some(&1)));
    }
}
