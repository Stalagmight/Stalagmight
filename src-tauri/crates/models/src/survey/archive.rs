//! Kept and archived stations (plan 2026-11-23, "RS"): the identity each
//! node shows, the records a node keeps, its native lines, the keep rule
//! (rule K) and the epilogue steps that hold the archive invariants.
//!
//! - A **node** is a [`super::Station`] record: geometry, shots, datums,
//!   placements, hand moves and closure ends refer to node ids.
//! - A node's **records** ([`ArchivedStation`]) are the identities merges
//!   put away in it, each with the lines whose own station it was. A line
//!   no record of the node names is a **native** line of the node.
//! - The **shown identity** of a node is its own, unless a loop closure
//!   archives the node: then it is the shown identity of that closure's kept
//!   end ([`Project::shown`], RS 5.1). Every resolution is bounded, so a
//!   crafted file whose archives cycle reports a violation instead of
//!   hanging.
//! - **Rule K** keeps, of several candidates, the one on the longest line
//!   ([`super::Line::measured_length`]), ties to the lowest Station ID; a
//!   candidate with no line loses ([`Project::rule_k`]).
//!
//! The epilogue of every command runs [`Project::restore_archived_identities`]
//! (A4 on every node, with the comment carry-over of RS 4.3) and
//! [`Project::normalise_closure_archives`] (C1 and C2, RS 5.4).

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

use crate::{LineId, StationId, StationRef};

use super::{ArchivedStation, ClosureId, LetteredStation, LoopClosure, Project, Station};

/// Which node's identity each closure-archived node shows (RS 5.1), built
/// once from the closure list: the first closure in list order archiving a
/// node counts (invariant C1 allows only one). Every archived node's
/// resolution is worked out as the index is built, each chain once, so a
/// lookup never walks a chain: a crafted file chaining 50,000 archives
/// costs its slots, not its slots times the chain.
#[derive(Debug, Clone, Default)]
pub struct ShownIndex {
    kept_of: BTreeMap<StationId, StationId>,
    /// Per archived node, the node whose identity it shows; `None` when its
    /// chain cycles (invariant C2 broken).
    resolved: BTreeMap<StationId, Option<StationId>>,
}

impl ShownIndex {
    /// The index of `closures`.
    pub fn of(closures: &[LoopClosure]) -> Self {
        let mut kept_of = BTreeMap::new();
        for closure in closures {
            if let Some((archived, kept)) = closure.archive() {
                kept_of.entry(archived).or_insert(kept);
            }
        }
        let resolved = resolve_chains(&kept_of);
        Self { kept_of, resolved }
    }

    /// Whether no closure archives anything.
    pub fn is_empty(&self) -> bool {
        self.kept_of.is_empty()
    }

    /// Whether a closure archives `node`.
    pub fn is_archived(&self, node: StationId) -> bool {
        self.kept_of.contains_key(&node)
    }

    /// The kept end of the closure archiving `node`.
    pub fn kept_end(&self, node: StationId) -> Option<StationId> {
        self.kept_of.get(&node).copied()
    }

    /// The node whose identity `node` shows, following kept ends; `None`
    /// when the chain cycles (invariant C2 broken).
    pub fn resolve(&self, node: StationId) -> Option<StationId> {
        match self.resolved.get(&node) {
            Some(&shown) => shown,
            None => Some(node),
        }
    }

    /// [`Self::resolve`], or `node` itself on a cycle (total, for display).
    pub fn shown(&self, node: StationId) -> StationId {
        self.resolve(node).unwrap_or(node)
    }

    /// Every closure-archived node, ascending.
    pub fn archived_nodes(&self) -> impl Iterator<Item = StationId> + '_ {
        self.kept_of.keys().copied()
    }
}

/// Where each node of `kept_of` ends up following kept ends: the first node
/// that is not archived, or `None` on a chain that cycles. Each node is
/// walked once: a walk stops at a node already resolved, and every node it
/// passed takes that node's answer.
fn resolve_chains(
    kept_of: &BTreeMap<StationId, StationId>,
) -> BTreeMap<StationId, Option<StationId>> {
    let mut resolved: BTreeMap<StationId, Option<StationId>> = BTreeMap::new();
    let mut path: Vec<StationId> = Vec::new();
    let mut on_path: HashSet<StationId> = HashSet::new();
    for &start in kept_of.keys() {
        if resolved.contains_key(&start) {
            continue;
        }
        path.clear();
        on_path.clear();
        let mut current = start;
        let answer = loop {
            if let Some(&known) = resolved.get(&current) {
                break known;
            }
            let Some(&next) = kept_of.get(&current) else {
                break Some(current);
            };
            if !on_path.insert(current) {
                break None;
            }
            path.push(current);
            current = next;
        };
        for &node in &path {
            resolved.insert(node, answer);
        }
    }
    resolved
}

/// The nodes of `kept_of` that lie on a cycle of kept ends (invariant C2
/// broken), each found by one walk: a walk stops at a node an earlier walk
/// passed, and a node met twice in one walk closes a cycle.
pub(super) fn archive_cycle_nodes(kept_of: &BTreeMap<StationId, StationId>) -> HashSet<StationId> {
    let mut walked: HashSet<StationId> = HashSet::new();
    let mut on_cycle: HashSet<StationId> = HashSet::new();
    let mut path: Vec<StationId> = Vec::new();
    for &start in kept_of.keys() {
        if walked.contains(&start) {
            continue;
        }
        path.clear();
        let mut current = start;
        loop {
            if !walked.insert(current) {
                // Met again in this walk: the path from its first visit is a
                // cycle. Met from an earlier walk: nothing new.
                if let Some(first) = path.iter().position(|&n| n == current) {
                    on_cycle.extend(path[first..].iter().copied());
                }
                break;
            }
            path.push(current);
            match kept_of.get(&current) {
                Some(&next) => current = next,
                None => break,
            }
        }
    }
    on_cycle
}

/// A node an epilogue gave back an archived identity (RS 4.3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoredIdentity {
    /// The node's id before (now a history record's id).
    pub old: StationId,
    /// The old identity's name, and its home line before the op (the line
    /// whose departure left the node no native line; filled by the op's
    /// epilogue from the state before it, `None` where there is none, as in
    /// salvage): a notice names a hidden comment "Annex / 3", not by its
    /// Station ID alone (RS-FX6, P2-7).
    pub old_name: String,
    pub old_home_line: Option<LineId>,
    /// Its id now: the restored record's.
    pub new: StationId,
    /// The old identity's comment moved with the node (the record had none).
    pub comment_moved: bool,
    /// The old identity's comment, now hidden in a history record (the
    /// record had one of its own): undo brings it back.
    pub comment_hidden: Option<String>,
}

/// A comment an op hid (RS 12, U-P1-3): an identity showed it on some slot
/// before the op, and afterwards it is kept in an identity no slot shows (a
/// record, or a node a loop closure archives). Undo brings it back; for a
/// record, so does Detach Line from Station.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HiddenComment {
    /// The identity that showed the comment before the op: its Station ID,
    /// its name then and its home line then (the pill's colour).
    pub station: StationId,
    pub name: String,
    pub home_line: Option<LineId>,
    /// The comment.
    pub comment: String,
    /// The identity holding it now: `station`, or the record a restore of
    /// the op moved it to before a promotion archived that record.
    pub held_by: StationId,
}

/// What an epilogue did to identities (RS 3), for the op's notice and the
/// previews.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct IdentityReport {
    /// Nodes left with no native line that took an archived identity back
    /// (RS 4.3), in old-id order.
    pub restored: Vec<RestoredIdentity>,
    /// Closures whose archive was dropped (RS 5.4), in the order dropped: a
    /// merge's or promotion's for the station it keeps (so the kept station
    /// is shown, RS 1.3), the sweep's normalisation, then the epilogue's.
    pub unarchived: Vec<ClosureId>,
    /// Rule-L letters (RS 2), in the order given: the orphan-closure
    /// sweep's (also in `SweepReport::lettered`), then the epilogue's.
    pub lettered: Vec<LetteredStation>,
    /// Every comment the op hid ([`Project::hidden_comments`]), but the one
    /// its own dialog names (a merge's archived station, a closure's
    /// archived end) and those a restore names
    /// ([`RestoredIdentity::comment_hidden`]): what a promotion, a restore
    /// whose node a promotion then archived, or a closure archive the op
    /// moved made disappear. By Station ID.
    pub hidden: Vec<HiddenComment>,
}

impl IdentityReport {
    /// Whether the epilogue changed no identity.
    pub fn is_empty(&self) -> bool {
        self.restored.is_empty()
            && self.unarchived.is_empty()
            && self.lettered.is_empty()
            && self.hidden.is_empty()
    }

    /// Fill [`Self::hidden`] from the comments `after` hides that `before`
    /// showed, leaving out those `restored` already names.
    pub(super) fn with_hidden(mut self, before: &Project, after: &Project) -> Self {
        if self.restored.iter().any(|r| r.old_home_line.is_none()) {
            let before_records = RecordIndex::of(before);
            for restored in &mut self.restored {
                if restored.old_home_line.is_none() {
                    restored.old_home_line = before_records.home_line(before, restored.old);
                }
            }
        }
        let mut hidden = after.hidden_comments(before);
        if !self.restored.is_empty() && !hidden.is_empty() {
            let restored_hidden: HashSet<StationId> = self
                .restored
                .iter()
                .filter(|r| r.comment_hidden.is_some())
                .map(|r| r.old)
                .collect();
            if !restored_hidden.is_empty() {
                hidden.retain(|h| !restored_hidden.contains(&h.station));
            }
        }
        self.hidden = hidden;
        self
    }

    /// Leave out the comment of `identity` (the one the op's own dialog
    /// names as hidden).
    pub(super) fn without_hidden(mut self, identity: Option<StationId>) -> Self {
        if let Some(id) = identity {
            self.hidden.retain(|h| h.station != id);
        }
        self
    }
}

/// Whose station a slot shows (RS 5.4, U-P2-5): what a rename or a comment
/// edit through the slot addresses, and the two ways back the prompt
/// offers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SlotOwner {
    /// The slot's node.
    pub node: StationId,
    /// The identity the slot shows: a rename or comment edit through it
    /// addresses this one, on every line it is shown on.
    pub shown: StationId,
    /// The shown identity's home line (RS 2): "12 belongs to Main Line".
    pub home_line: Option<LineId>,
    /// The slot is foreign (RS 2): its line is not a native line of the
    /// node holding the shown identity.
    pub foreign: bool,
    /// The closure archiving the node, when the slot is a loop end: "shown
    /// as Main / 20 through a loop closure; Remove the closure".
    pub loop_closure: Option<ClosureId>,
    /// The station a Detach of the slot's line gives back, archived by a
    /// merge: the record naming the line at the node, or the record it was
    /// archived under, directly under the node's identity (RS-FX4: the
    /// line's station before that merge). "Detach Side to get back its own
    /// station 0".
    pub own_station: Option<StationId>,
}

/// Which record of each node names each line (A3: the first in list order,
/// as [`Station::record_for`] finds it, when a broken file names one twice),
/// built once from every record's lines. A pass over many slots looks each
/// slot's record up here: scanning a node's records per slot cost lines x
/// records at a hub, hours for a crafted file of one hub with 50,000 lines
/// and a million history records (pre-PR review, RS-FX9).
#[derive(Debug, Clone, Default)]
pub struct RecordIndex {
    at: HashMap<(StationId, LineId), usize>,
}

impl RecordIndex {
    /// The index of `project`'s records.
    pub fn of(project: &Project) -> Self {
        let mut at = HashMap::new();
        for (&node, station) in &project.stations {
            for (i, record) in station.archived.iter().enumerate() {
                for &line in &record.lines {
                    at.entry((node, line)).or_insert(i);
                }
            }
        }
        Self { at }
    }

    /// Whether a record of `node` names `line`.
    pub fn names(&self, node: StationId, line: LineId) -> bool {
        self.at.contains_key(&(node, line))
    }

    /// The record of `node` naming `line` ([`Project::record_naming`]).
    pub fn record<'p>(
        &self,
        project: &'p Project,
        node: StationId,
        line: LineId,
    ) -> Option<&'p ArchivedStation> {
        let &i = self.at.get(&(node, line))?;
        project.stations.get(&node)?.archived.get(i)
    }

    /// The native lines of `node`, in the model's line order
    /// ([`Project::native_lines`]).
    pub fn native_lines(&self, project: &Project, node: StationId) -> Vec<LineId> {
        project
            .topology()
            .lines_of(node)
            .into_iter()
            .filter(|&line| !self.names(node, line))
            .collect()
    }

    /// The home line of `node` (its first native line in the model's line
    /// order, [`Project::home_line`]), without allocating the native-line list.
    pub fn home_line(&self, project: &Project, node: StationId) -> Option<LineId> {
        project
            .topology()
            .slots_of(node)
            .iter()
            .map(|slot| slot.line_id)
            .find(|&line| !self.names(node, line))
    }
}

/// Every line some record of `station` names, for a pass over the station's
/// lines (one walk of its records, not one per line).
pub(super) fn named_lines(station: &Station) -> HashSet<LineId> {
    station
        .archived
        .iter()
        .flat_map(|r| r.lines.iter().copied())
        .collect()
}

/// Whether a comment holds text.
pub(super) fn has_text(comment: Option<&String>) -> bool {
    comment.is_some_and(|c| !c.is_empty())
}

impl Project {
    // ----- shown identity ---------------------------------------------------

    /// The closure archives of this project ([`ShownIndex`]).
    pub fn shown_index(&self) -> ShownIndex {
        ShownIndex::of(&self.closures)
    }

    /// The node whose identity `node` shows (RS 5.1): itself, unless a
    /// closure archives it. Total: on a cycle (a broken file) the node
    /// itself.
    pub fn shown(&self, node: StationId) -> StationId {
        if self.closures.iter().all(|c| c.archived.is_none()) {
            return node;
        }
        self.shown_index().shown(node)
    }

    /// The station record whose identity `node` shows.
    pub fn shown_station(&self, node: StationId) -> Option<&Station> {
        self.stations.get(&self.shown(node))
    }

    /// The closure archiving `node` (the first in list order), if any.
    pub fn archiving_closure(&self, node: StationId) -> Option<&LoopClosure> {
        self.closures
            .iter()
            .find(|c| c.archive().is_some_and(|(archived, _)| archived == node))
    }

    /// Whether a closure archives `node` (it is a loop end shown as another
    /// station).
    pub fn is_closure_archived(&self, node: StationId) -> bool {
        self.archiving_closure(node).is_some()
    }

    /// Every node that shows `identity` (the node holding it, and the
    /// closure-archived nodes resolving to it), ascending.
    pub fn nodes_showing(&self, identity: StationId) -> Vec<StationId> {
        let index = self.shown_index();
        let mut nodes = vec![identity];
        nodes.extend(
            index
                .archived_nodes()
                .filter(|&n| n != identity && index.shown(n) == identity),
        );
        nodes.sort_unstable();
        nodes
    }

    /// Every line `identity` is shown on (RS 2 "shown on"): the lines of
    /// every node showing it, in the model's line order.
    pub fn lines_shown_on(&self, identity: StationId) -> Vec<LineId> {
        let topology = self.topology();
        let mut lines: Vec<(usize, LineId)> = Vec::new();
        for node in self.nodes_showing(identity) {
            for line in topology.lines_of(node) {
                if let Some(position) = topology.line_position(line) {
                    lines.push((position, line));
                }
            }
        }
        lines.sort_unstable();
        lines.dedup();
        lines.into_iter().map(|(_, line)| line).collect()
    }

    // ----- records and native lines ----------------------------------------

    /// The record of `node` naming `line` (A3: at most one).
    pub fn record_naming(&self, node: StationId, line: LineId) -> Option<&ArchivedStation> {
        self.stations.get(&node)?.record_for(line)
    }

    /// Whether `line` passes `node` and no record of the node names it.
    pub fn is_native(&self, node: StationId, line: LineId) -> bool {
        self.topology().slot_on(node, line).is_some() && self.record_naming(node, line).is_none()
    }

    /// The native lines of `node`, in the model's line order. One walk of
    /// the node's records, not one per line.
    pub fn native_lines(&self, node: StationId) -> Vec<LineId> {
        let lines = self.topology().lines_of(node);
        match self.stations.get(&node).filter(|s| !s.archived.is_empty()) {
            Some(station) => {
                let named = named_lines(station);
                lines.into_iter().filter(|l| !named.contains(l)).collect()
            }
            None => lines,
        }
    }

    /// The home line of the identity `identity` holds (RS 2): its first
    /// native line in the model's line order. Only picks a dot's colour.
    pub fn home_line(&self, identity: StationId) -> Option<LineId> {
        let topology = self.topology();
        match self
            .stations
            .get(&identity)
            .filter(|s| !s.archived.is_empty())
        {
            Some(station) => {
                let named = named_lines(station);
                topology
                    .slots_of(identity)
                    .iter()
                    .map(|slot| slot.line_id)
                    .find(|line| !named.contains(line))
            }
            None => topology.first_slot(identity).map(|slot| slot.line_id),
        }
    }

    /// Whether a slot is foreign (RS 2): its line is not a native line of
    /// the node holding the identity the slot shows (a record names the
    /// line, or the slot's node is closure-archived away from that line).
    pub fn is_foreign_slot(&self, slot: StationRef) -> bool {
        match self.station_at(slot) {
            Some(node) => !self.is_native(self.shown(node), slot.line_id),
            None => false,
        }
    }

    /// Whose station `slot` shows ([`SlotOwner`], RS 5.4); `None` for a slot
    /// that does not exist.
    pub fn slot_owner(&self, slot: StationRef) -> Option<SlotOwner> {
        let node = self.station_at(slot)?;
        let shown = self.shown(node);
        Some(SlotOwner {
            node,
            shown,
            home_line: self.home_line(shown),
            foreign: !self.is_native(shown, slot.line_id),
            loop_closure: self.archiving_closure(node).map(|c| c.id),
            own_station: self.stations.get(&node).and_then(|s| {
                let record = s.record_for(slot.line_id)?;
                Some(s.record_top(record.id).map_or(record.id, |top| top.id))
            }),
        })
    }

    /// The comment each shown identity shows: every identity some slot
    /// shows (RS 5.1) whose comment has text, by Station ID.
    pub fn shown_comments(&self) -> BTreeMap<StationId, &str> {
        let index = self.shown_index();
        let mut out = BTreeMap::new();
        for &node in self.topology().stations() {
            let shown = index.shown(node);
            if let Some(text) = self
                .stations
                .get(&shown)
                .and_then(|s| s.comment.as_deref())
                .filter(|c| !c.is_empty())
            {
                out.insert(shown, text);
            }
        }
        out
    }

    /// The comments this state (after an op) hides that `before` showed
    /// (RS 12): each identity that showed a comment on some slot in
    /// `before` and is shown with it on none now, while the comment is kept
    /// in an identity no slot shows: the identity itself (a record now, or
    /// a node a loop closure archives), or the identity a restore moved the
    /// comment to (RS 4.3) when that one is shown nowhere either. A comment
    /// that is gone (its station deleted, or the text replaced) or that
    /// another identity shows now and did not hold before (a restore moved
    /// it, or Combine's comment pick took or joined it) is not hidden. An
    /// identity that shows the same text as a comment it already held (a
    /// record the op gave back, RS-FX7) moved nothing: the comment is still
    /// hidden. By Station ID.
    pub fn hidden_comments(&self, before: &Project) -> Vec<HiddenComment> {
        let shown_before = before.shown_comments();
        if shown_before.is_empty() {
            return Vec::new();
        }
        let shown_after = self.shown_comments();
        let changed: Vec<(StationId, &str)> = shown_before
            .iter()
            .filter(|&(&id, &text)| shown_after.get(&id) != Some(&text))
            .map(|(&id, &text)| (id, text))
            .collect();
        if changed.is_empty() {
            return Vec::new();
        }

        // Build pass indexes once so many changed comments stay strictly
        // linear in total comment bytes + stations + archived records, even
        // when surviving comments contain many newlines.
        let mut changed_index: HashMap<&str, usize> = HashMap::new();
        let mut unique_texts: Vec<&str> = Vec::new();
        for &(_, text) in &changed {
            if let std::collections::hash_map::Entry::Vacant(slot) = changed_index.entry(text) {
                slot.insert(unique_texts.len());
                unique_texts.push(text);
            }
        }
        let before_archived = archived_comment_index(before);
        let after_archived = archived_comment_index(self);
        let before_stored = |id: StationId| stored_comment_in(before, &before_archived, id);
        let after_stored = |id: StationId| stored_comment_in(self, &after_archived, id);

        // Index identities in `shown_after` that newly hold any changed text
        // (verbatim, or as a Combine "Both" newline prefix/suffix via linear
        // byte tries so newline-dense comments never trigger quadratic hashing).
        let mut shown_elsewhere_holders: Vec<Option<(StationId, Option<StationId>)>> =
            vec![None; unique_texts.len()];
        let has_newline_surviving = shown_after.values().any(|s| s.as_bytes().contains(&b'\n'));
        let tries = has_newline_surviving.then(|| {
            let mut prefix = ByteTrie::new();
            let mut suffix = ByteTrie::new();
            for (idx, &text) in unique_texts.iter().enumerate() {
                prefix.insert(text.as_bytes().iter().copied(), idx);
                suffix.insert(text.as_bytes().iter().rev().copied(), idx);
            }
            (prefix, suffix)
        });
        let mut record_elsewhere = |text_idx: usize, other: StationId| {
            let text = unique_texts[text_idx];
            if before_stored(other).is_some_and(|was| holds_text(was, text)) {
                return;
            }
            record_two_slot(&mut shown_elsewhere_holders[text_idx], other);
        };
        for (&other, &now) in &shown_after {
            if let Some(&text_idx) = changed_index.get(now) {
                record_elsewhere(text_idx, other);
            }
            if let Some((prefix, suffix)) = &tries {
                let bytes = now.as_bytes();
                if bytes.contains(&b'\n') {
                    // Prefix matches where the byte immediately after is '\n'.
                    let mut node = 0usize;
                    if let Some(text_idx) = prefix.terminal(node) {
                        if bytes.first() == Some(&b'\n') {
                            record_elsewhere(text_idx, other);
                        }
                    }
                    for (i, &b) in bytes.iter().enumerate() {
                        let Some(next) = prefix.step(node, b) else {
                            break;
                        };
                        node = next;
                        if let Some(text_idx) = prefix.terminal(node) {
                            if bytes.get(i + 1) == Some(&b'\n') {
                                record_elsewhere(text_idx, other);
                            }
                        }
                    }
                    // Suffix matches where the byte immediately before is '\n'.
                    let mut node = 0usize;
                    if let Some(text_idx) = suffix.terminal(node) {
                        if bytes.last() == Some(&b'\n') {
                            record_elsewhere(text_idx, other);
                        }
                    }
                    for (i, &b) in bytes.iter().enumerate().rev() {
                        let Some(next) = suffix.step(node, b) else {
                            break;
                        };
                        node = next;
                        if let Some(text_idx) = suffix.terminal(node) {
                            if i > 0 && bytes[i - 1] == b'\n' {
                                record_elsewhere(text_idx, other);
                            }
                        }
                    }
                }
            }
        }

        // One pass over every live and archived identity in `self` (in
        // `stations.values()` then `archived` order) to find comments moved to
        // another identity by a restore.
        let mut moved_holders: Vec<Option<(StationId, Option<StationId>)>> =
            vec![None; unique_texts.len()];
        for station in self.stations.values() {
            let entries = std::iter::once((station.id, station.comment.as_deref())).chain(
                station
                    .archived
                    .iter()
                    .map(|r| (r.id, r.comment.as_deref())),
            );
            for (other, comment) in entries {
                let Some(comment) = comment else {
                    continue;
                };
                let Some(&text_idx) = changed_index.get(comment) else {
                    continue;
                };
                let text = unique_texts[text_idx];
                if before_stored(other) != Some(text) {
                    record_two_slot(&mut moved_holders[text_idx], other);
                }
            }
        }

        let mut before_homes: HashMap<StationId, Option<LineId>> = HashMap::new();
        let mut out = Vec::new();
        for (id, text) in changed {
            let text_idx = changed_index[text];
            let shown_elsewhere = shown_elsewhere_holders[text_idx]
                .is_some_and(|(first, second)| first != id || second.is_some());
            if shown_elsewhere {
                continue;
            }
            let held_by = if after_stored(id) == Some(text) {
                Some(id)
            } else {
                moved_holders[text_idx]
                    .and_then(|(first, second)| if first == id { second } else { Some(first) })
            };
            let Some(held_by) = held_by else { continue };
            if shown_after.get(&held_by) == Some(&text) {
                continue;
            }
            let Some(station) = before.stations.get(&id) else {
                continue;
            };
            let home_line = *before_homes
                .entry(id)
                .or_insert_with(|| before.home_line(id));
            out.push(HiddenComment {
                station: id,
                name: station.name.clone(),
                home_line,
                comment: text.to_string(),
                held_by,
            });
        }
        out
    }

    /// Whether `id` is the id of some station's record.
    pub fn is_archived_id(&self, id: StationId) -> bool {
        self.stations
            .values()
            .any(|s| s.archived.iter().any(|r| r.id == id))
    }

    // ----- rule K -----------------------------------------------------------

    /// Rule K (RS 2) over per-line candidates `(id, own lines)`: the one with
    /// the longest line, ties to the lowest id; a candidate with no line
    /// loses. `None` when there is no candidate.
    pub fn rule_k(
        &self,
        candidates: impl IntoIterator<Item = (StationId, Vec<LineId>)>,
    ) -> Option<StationId> {
        rule_k_by(candidates, |line| {
            self.line(line).map(super::Line::measured_length)
        })
    }

    /// Every line's measured length (rule K's measure), for a pass that
    /// applies rule K many times: measuring a line per candidate would cost
    /// its shots each time.
    pub fn measured_lengths(&self) -> MeasuredLengths {
        let mut lengths = HashMap::with_capacity(self.lines.len());
        for line in &self.lines {
            lengths
                .entry(line.id)
                .or_insert_with(|| line.measured_length());
        }
        MeasuredLengths(lengths)
    }

    /// [`Self::rule_k`] measured by `lengths` (this project's
    /// [`Self::measured_lengths`]).
    pub fn rule_k_measured(
        lengths: &MeasuredLengths,
        candidates: impl IntoIterator<Item = (StationId, Vec<LineId>)>,
    ) -> Option<StationId> {
        rule_k_by(candidates, |line| lengths.0.get(&line).copied())
    }

    /// Rule K over node candidates (the merge and closure dialogs): each is
    /// measured over every line its shown identity is shown on (M-P2-5).
    pub fn rule_k_nodes(&self, candidates: &[StationId]) -> Option<StationId> {
        self.rule_k(
            candidates
                .iter()
                .map(|&node| (node, self.lines_shown_on(self.shown(node)))),
        )
    }
}

/// Every line's measured length ([`Project::measured_lengths`]).
#[derive(Debug, Clone, Default)]
pub struct MeasuredLengths(HashMap<LineId, f64>);

impl MeasuredLengths {
    /// Measured length of `line`, if present.
    pub fn get(&self, line: LineId) -> Option<f64> {
        self.0.get(&line).copied()
    }
}

/// Compare two Rule K `(station_id, max_line_length)` candidates, returning the
/// kept `StationId` (longest measured line wins; ties go to lower `StationId`).
pub fn rule_k_pair(a: (StationId, Option<f64>), b: (StationId, Option<f64>)) -> StationId {
    let b_better = match (b.1, a.1) {
        (Some(_), None) => true,
        (None, Some(_)) => false,
        (None, None) => b.0 < a.0,
        (Some(x), Some(y)) => match x.total_cmp(&y) {
            Ordering::Greater => true,
            Ordering::Less => false,
            Ordering::Equal => b.0 < a.0,
        },
    };
    if b_better {
        b.0
    } else {
        a.0
    }
}

/// Rule K with `length` measuring each line (`None`: no such line).
fn rule_k_by(
    candidates: impl IntoIterator<Item = (StationId, Vec<LineId>)>,
    length: impl Fn(LineId) -> Option<f64>,
) -> Option<StationId> {
    let mut best: Option<(Option<f64>, StationId)> = None;
    for (id, lines) in candidates {
        let length = lines
            .iter()
            .filter_map(|&line| length(line))
            .max_by(f64::total_cmp);
        let better = match &best {
            None => true,
            Some((best_length, best_id)) => match (length, best_length) {
                (Some(_), None) => true,
                (None, Some(_)) => false,
                (None, None) => id < *best_id,
                (Some(x), Some(y)) => match x.total_cmp(y) {
                    Ordering::Greater => true,
                    Ordering::Less => false,
                    Ordering::Equal => id < *best_id,
                },
            },
        };
        if better {
            best = Some((length, id));
        }
    }
    best.map(|(_, id)| id)
}

impl Project {
    // ----- re-identification -------------------------------------------------

    /// Give node `old` the id `new` everywhere: its key in `stations` and its
    /// own `id`, line starts, shot ends, hand-move keys, datums, closure ends
    /// and placements. `new` must be free (not a live id). Identity fields
    /// are the caller's. Public for the load-time upgrade of an earlier
    /// version 2 file (RS 8.2), which swaps a node's id with a record's.
    pub fn rekey_node(&mut self, old: StationId, new: StationId) {
        if old == new {
            return;
        }
        if let Some(mut station) = self.stations.remove(&old) {
            station.id = new;
            self.stations.insert(new, station);
        }
        let lines = self.topology().lines_of(old);
        for id in lines {
            if let Some(line) = self.line_mut(id) {
                if line.start == old {
                    line.start = new;
                }
                for shot in &mut line.shots {
                    if shot.to == old {
                        shot.to = new;
                    }
                }
                if let Some(hand) = line.hand_moves.remove(&old) {
                    line.hand_moves.insert(new, hand);
                }
            }
        }
        for datum in &mut self.datums {
            if datum.station == old {
                datum.station = new;
            }
        }
        for closure in &mut self.closures {
            if closure.a == old {
                closure.a = new;
            }
            if closure.b == old {
                closure.b = new;
            }
        }
        for placement in &mut self.placements {
            if placement.station == old {
                placement.station = new;
            }
        }
    }

    /// [`Self::rekey_node`] for every `(old, new)` pair at once, in one walk
    /// of the lines, datums, closures and placements: an upgrade that re-keys
    /// thousands of junctions must not rebuild the topology and walk every
    /// datum, closure and placement per junction. Each `new` must be free and
    /// no `new` another pair's `old`.
    pub fn rekey_nodes(&mut self, pairs: &[(StationId, StationId)]) {
        let map: HashMap<StationId, StationId> = pairs
            .iter()
            .copied()
            .filter(|(old, new)| old != new)
            .collect();
        if map.is_empty() {
            return;
        }
        // Scope shot rewrites to the lines that actually carry a rekeyed
        // station (falling back to all lines only on invalid duplicate-id
        // models where `line_position` sees only the first line).
        let touched_lines: Option<Vec<usize>> = {
            let topology = self.topology();
            if topology.has_duplicate_line_ids() {
                None
            } else {
                let mut positions: Vec<usize> = Vec::new();
                for &old in map.keys() {
                    for line_id in topology.lines_of(old) {
                        if let Some(pos) = topology.line_position(line_id) {
                            positions.push(pos);
                        }
                    }
                }
                positions.sort_unstable();
                positions.dedup();
                Some(positions)
            }
        };
        let rekey = |id: &mut StationId| {
            if let Some(&new) = map.get(id) {
                *id = new;
            }
        };
        let moved: Vec<Station> = map
            .keys()
            .filter_map(|old| self.stations.remove(old))
            .collect();
        for mut station in moved {
            rekey(&mut station.id);
            self.stations.insert(station.id, station);
        }
        self.drop_caches();
        match touched_lines {
            Some(positions) => {
                for pos in positions {
                    if let Some(line) = self.lines.get_mut(pos) {
                        rekey(&mut line.start);
                        for shot in &mut line.shots {
                            rekey(&mut shot.to);
                        }
                    }
                }
            }
            None => {
                for line in &mut self.lines {
                    rekey(&mut line.start);
                    for shot in &mut line.shots {
                        rekey(&mut shot.to);
                    }
                }
            }
        }
        for line in &mut self.lines {
            if !line.hand_moves.is_empty() && line.hand_moves.keys().any(|id| map.contains_key(id))
            {
                let hands = std::mem::take(&mut line.hand_moves);
                line.hand_moves = hands
                    .into_iter()
                    .map(|(mut id, hand)| {
                        rekey(&mut id);
                        (id, hand)
                    })
                    .collect();
            }
        }
        for datum in &mut self.datums {
            rekey(&mut datum.station);
        }
        for closure in &mut self.closures {
            rekey(&mut closure.a);
            rekey(&mut closure.b);
        }
        for placement in &mut self.placements {
            rekey(&mut placement.station);
        }
    }

    /// RS 4.3 (invariant A4 on every node): a node that has a slot but no
    /// native line takes as its identity a record directly under its
    /// identity whose subtree names its lines (rule K over the lines each
    /// subtree names when several do, RS-FX4); the records under it come
    /// under the node's identity. The old identity is not dropped: when the
    /// record has no comment the old comment moves with the node (and the
    /// old external id when the record has none), and the old identity
    /// becomes a history record holding whatever did not move.
    /// The node's slots, hand moves, datums, closure ends and placement
    /// follow the new id. Run after stale record lines are cleared (so a
    /// line that left is no reason). Returns what it restored, in old-id
    /// order; `(old, new)` pairs feed the anchor algorithm
    /// ([`super::EditContext::reidentified`]). Public for salvage, which
    /// repairs a file's A4 violations with it.
    pub fn restore_archived_identities(&mut self) -> Vec<RestoredIdentity> {
        let topology = self.topology_arc();
        let lacking: Vec<StationId> = self
            .stations
            .iter()
            .filter(|(&id, s)| {
                !s.archived.is_empty() && {
                    let lines = topology.lines_of(id);
                    !lines.is_empty() && {
                        let named = named_lines(s);
                        lines.iter().all(|l| named.contains(l))
                    }
                }
            })
            .map(|(&id, _)| id)
            .collect();
        if lacking.is_empty() {
            return Vec::new();
        }
        // Measure lines once and batch disjoint rekeys in one walk instead of
        // re-summing shots and rebuilding topology per restored node.
        let lengths = self.measured_lengths();
        let mut out = Vec::with_capacity(lacking.len());
        let mut rekeys: Vec<(StationId, StationId)> = Vec::with_capacity(lacking.len());
        let mut pending_old: HashSet<StationId> = HashSet::with_capacity(lacking.len());
        let mut pending_new: HashSet<StationId> = HashSet::with_capacity(lacking.len());
        for node in lacking {
            let Some(station) = self.stations.get(&node) else {
                continue;
            };
            let candidates = station.top_records_with_lines();
            let Some(chosen) = Self::rule_k_measured(&lengths, candidates) else {
                continue;
            };
            // On any valid model (invariant A1), every restored record id is
            // unique and unused. On a broken file with an A1 id collision,
            // flush pending rekeys and fall back to sequential `rekey_node` so
            // salvage behaviour stays identical.
            let collides = chosen != node
                && (self.stations.contains_key(&chosen)
                    || pending_new.contains(&chosen)
                    || pending_new.contains(&node)
                    || pending_old.contains(&chosen));
            if collides && !rekeys.is_empty() {
                self.rekey_nodes(&rekeys);
                rekeys.clear();
                pending_old.clear();
                pending_new.clear();
            }
            let Some(station) = self.stations.get_mut(&node) else {
                continue;
            };
            let (old_comment, old_external) = (station.comment.clone(), station.external.clone());
            let Some(record) = station.swap_identity(chosen, Vec::new()) else {
                continue;
            };
            let comment_moved =
                !has_text(record.comment.as_ref()) && has_text(old_comment.as_ref());
            let Some(old) = station.archived.last_mut() else {
                continue;
            };
            if comment_moved {
                station.comment = old.comment.take();
            }
            if record.external.is_none() && old_external.is_some() {
                station.external = old.external.take();
            }
            let comment_hidden = old.comment.clone().filter(|c| !c.is_empty());
            let old_name = old.name.clone();
            if collides {
                self.rekey_node(node, record.id);
            } else if node != record.id {
                rekeys.push((node, record.id));
                pending_old.insert(node);
                pending_new.insert(record.id);
            }
            out.push(RestoredIdentity {
                old: node,
                old_name,
                old_home_line: None,
                new: record.id,
                comment_moved,
                comment_hidden,
            });
        }
        if !rekeys.is_empty() {
            self.rekey_nodes(&rekeys);
        }
        out
    }

    /// RS 5.4: walk the closures in list order; a closure keeps its archive
    /// only when its archived end is not archived by an earlier kept archive
    /// (C1) and following kept archives from its kept end does not reach its
    /// archived end (C2); otherwise it archives nothing. A closure whose two
    /// ends are one station is left for the sweep (#738). Returns the ids of
    /// the closures whose archive was dropped, in list order.
    pub fn normalise_closure_archives(&mut self) -> Vec<ClosureId> {
        if self.closures.iter().all(|c| c.archived.is_none()) {
            return Vec::new();
        }
        // The archives kept so far form trees whose roots are not archived:
        // `up` points each archived node at a node of its chain (shortened
        // as it is followed). An archived end is a root (C1 refuses one
        // that is not), so following the kept end reaches it exactly when
        // it is the root of the kept end's tree (C2), and each test costs
        // about a lookup, not a walk of the chain.
        let mut up: HashMap<StationId, StationId> = HashMap::new();
        let mut dropped = Vec::new();
        for closure in &mut self.closures {
            let Some((archived, kept)) = closure.archive() else {
                continue;
            };
            if up.contains_key(&archived) || chain_root(&mut up, kept) == archived {
                closure.archived = None;
                dropped.push(closure.id);
            } else {
                up.insert(archived, kept);
            }
        }
        dropped
    }
}

/// First archived record's comment for each archived record id, in
/// `stations.values()` then `archived` order (matches the per-id fallback scan).
fn archived_comment_index(project: &Project) -> HashMap<StationId, Option<&str>> {
    let mut map = HashMap::new();
    for station in project.stations.values() {
        for record in &station.archived {
            map.entry(record.id).or_insert(record.comment.as_deref());
        }
    }
    map
}

/// The comment the identity `id` holds, a live node's or an archived record's.
fn stored_comment_in<'a>(
    project: &'a Project,
    archived: &HashMap<StationId, Option<&'a str>>,
    id: StationId,
) -> Option<&'a str> {
    match project.stations.get(&id) {
        Some(s) => s.comment.as_deref(),
        None => archived.get(&id).copied().flatten(),
    }
}

/// Compact byte trie for linear-time prefix/suffix matching of comment parts
/// bounded by `'\n'`. Each node keeps sorted `(byte, child)` edges so step is
/// `O(log 256) = O(1)` and total build/scan cost is strictly linear in bytes.
struct ByteTrie {
    nodes: Vec<ByteTrieNode>,
}

#[derive(Default)]
struct ByteTrieNode {
    children: Vec<(u8, usize)>,
    terminal: Option<usize>,
}

impl ByteTrie {
    fn new() -> Self {
        Self {
            nodes: vec![ByteTrieNode::default()],
        }
    }

    fn insert(&mut self, bytes: impl IntoIterator<Item = u8>, value: usize) {
        let mut node = 0usize;
        for b in bytes {
            let next = match self.nodes[node]
                .children
                .binary_search_by_key(&b, |&(edge, _)| edge)
            {
                Ok(idx) => self.nodes[node].children[idx].1,
                Err(idx) => {
                    let child = self.nodes.len();
                    self.nodes.push(ByteTrieNode::default());
                    self.nodes[node].children.insert(idx, (b, child));
                    child
                }
            };
            node = next;
        }
        self.nodes[node].terminal = Some(value);
    }

    fn step(&self, node: usize, byte: u8) -> Option<usize> {
        let children = &self.nodes[node].children;
        children
            .binary_search_by_key(&byte, |&(edge, _)| edge)
            .ok()
            .map(|idx| children[idx].1)
    }

    fn terminal(&self, node: usize) -> Option<usize> {
        self.nodes[node].terminal
    }
}

/// Record up to two distinct station ids per text index in encounter order.
/// Two distinct ids suffice to answer "does any `other != id` hold this text?"
/// and "what is the first `other != id` holding this text?" in O(1).
fn record_two_slot(slot: &mut Option<(StationId, Option<StationId>)>, id: StationId) {
    match slot {
        Some((first, second)) => {
            if *first != id && second.is_none() {
                *second = Some(id);
            }
        }
        None => *slot = Some((id, None)),
    }
}

/// Whether the comment `shown` is `text` or holds it as one of the two
/// parts Combine's "Both" pick joins (`kept`, a newline, `other`).
fn holds_text(shown: &str, text: &str) -> bool {
    shown == text
        || shown
            .strip_prefix(text)
            .is_some_and(|rest| rest.starts_with('\n'))
        || shown
            .strip_suffix(text)
            .is_some_and(|rest| rest.ends_with('\n'))
}

/// The root of `node`'s tree in `up` (the first node with no entry), every
/// node passed pointed at it. `up` holds no cycle.
fn chain_root(up: &mut HashMap<StationId, StationId>, node: StationId) -> StationId {
    let mut root = node;
    while let Some(&next) = up.get(&root) {
        root = next;
    }
    let mut current = node;
    while current != root {
        let Some(&next) = up.get(&current) else {
            break;
        };
        up.insert(current, root);
        current = next;
    }
    root
}
