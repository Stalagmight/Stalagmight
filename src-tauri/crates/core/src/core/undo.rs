//! The undo and redo stacks of the station-graph model (plan 8,
//! `docs/undo-redo.md`).
//!
//! Every step is one [`UndoEntry`]: a [`HistoryEntry`] (time, kind, the label
//! worded at record time, stable refs, recorded preview rows, and the
//! id-keyed [`Changeset`](crate::models::survey::Changeset)) plus its
//! persisted text. One entry serves both stacks: undo steps its changeset
//! back, redo forward, and nothing is re-encoded on a step.
//!
//! **How an entry is held (C0 decision).** The stack keeps the decoded
//! `HistoryEntry` AND its canonical text:
//! - the changeset of an entry captured in this session carries the session
//!   shot ids of every line it touches (in memory only, U8), so an in-session
//!   undo or redo gives every shot its id back exactly; an entry decoded from
//!   a file has none and its steps mint ids from the line allocators;
//! - the text is `encode_entry(entry)`, computed once at push (or read from
//!   the file), so the byte budget counts exactly what a save writes and what
//!   a push carries, and a save copies the text instead of re-encoding the
//!   whole history every autosave.
//!
//! The heap a changeset takes is a small multiple of its text (not measured);
//! the budget bounds the persisted size, which is what the 4 MiB Full-mode
//! ceiling (plan 8.3) and the 5 MiB push cap are about.

use std::collections::VecDeque;
use std::sync::OnceLock;

use chrono::{DateTime, Utc};

use crate::models::survey::changeset::{decode_entry, EntryError, EntryLimits};
use crate::models::survey::HistoryEntry;
use crate::persistence::stalx_v2::{CountLimits, History, RawJson};

pub mod history_item;

pub use history_item::{command_kind, FieldChange, PreviewData, UndoHistoryItem};

/// The Full-mode history budget of a SpeleoDB-linked project: at most this
/// many bytes of persisted entries (both stacks), oldest evicted first. Plan
/// 8.3 lowered it from 32 MiB (sized for gzip in SQLite) to 4 MiB of JSON.
pub const UNDO_BYTE_BUDGET_BYTES: usize = 4 * 1024 * 1024;

/// The Count-mode persistence byte cap (local projects and SpeleoDB Disabled
/// mode): bounds total persisted history bytes across both stacks (`undo +
/// redo`) to 8 MiB of raw entry JSON, while always keeping at least the newest
/// 1 entry of each eligible non-empty stack (soft-cap exception, SIZE-03/H11).
pub const COUNT_MODE_PERSIST_BYTE_CAP: usize = 8 * 1024 * 1024;

/// Secondary byte ceiling for local and Disabled-mode count-bounded stacks
/// (`DepthLimit::Count`): prevents 100 huge entries (e.g. large imports or
/// Add `.stalx` steps) from retaining unbounded memory while still keeping
/// the newest undo entry and newest redo entry even if a single entry alone
/// exceeds the ceiling.
pub const LOCAL_UNDO_BYTE_BUDGET_BYTES: usize = 32 * 1024 * 1024;

/// The active depth bound of the stacks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DepthLimit {
    /// At most N undo entries (and N redo entries), oldest evicted first,
    /// also bounded by the stack's local byte ceiling
    /// ([`LOCAL_UNDO_BYTE_BUDGET_BYTES`] by default) while always keeping the
    /// newest entry of each non-empty stack when N >= 1. Local projects and
    /// Disabled mode.
    Count(usize),
    /// At most N bytes of persisted entries over both stacks, oldest undo
    /// entries evicted first, then the furthest redo entries. Full mode on a
    /// SpeleoDB-linked project.
    Bytes(usize),
}

/// Why a persisted history was dropped whole on load (the banner says which).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryDropped {
    /// Written by an earlier history format (or the SQLite format: every
    /// migrated legacy file drops its history, plan 7.2.8).
    EarlierVersion,
    /// An entry this build could not read (a later build's, or damaged).
    Unreadable,
}

impl HistoryDropped {
    fn of(error: &EntryError) -> Self {
        match error {
            EntryError::Version(found)
                if *found
                    < u64::from(
                        crate::models::survey::changeset::OLDEST_HISTORY_FORMAT_VERSION,
                    ) =>
            {
                Self::EarlierVersion
            }
            _ => Self::Unreadable,
        }
    }
}

/// Where an [`UndoEntry`] originated.
///
/// Entries created from a validated in-session edit (`Session`) were captured
/// between two validated states in `AppState`'s execute pipeline and do not
/// need a whole-project backup clone or post-step `Project::validate()` on
/// undo/redo. Entries decoded from persisted bytes (`Decoded`) are untrusted
/// input and always step against a rollback snapshot with post-step
/// validation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryOrigin {
    /// Captured from a validated edit in the current session.
    Session,
    /// Decoded from persisted file data (`.stalx`, SpeleoDB download, restore).
    Decoded,
}

/// One step of the history.
#[derive(Debug, Clone)]
pub struct UndoEntry {
    entry: HistoryEntry,
    raw: RawJson,
    origin: EntryOrigin,
    /// Lazily cached bounded preview for changeset-backed entries without
    /// recorded preview rows. Carried with the entry across undo/redo steps.
    preview_cache: OnceLock<Option<PreviewData>>,
}

impl UndoEntry {
    /// Encode `entry` directly into canonical `RawJson` (the text a save
    /// writes), without re-parsing the freshly serialized JSON.
    ///
    /// Tracks origin explicitly from the entry's changeset: a changeset
    /// captured in this session (`Changeset::is_from_session`) gets
    /// [`EntryOrigin::Session`]; one decoded from persisted data (or stripped
    /// via `forget_session_ids`) stays [`EntryOrigin::Decoded`]. Callers
    /// constructing a session entry must have already validated both states
    /// the changeset bridges.
    pub fn new(mut entry: HistoryEntry) -> Result<Self, EntryError> {
        entry.fit_limits(&EntryLimits::default());
        let raw = RawJson::encode_history_entry(&entry)?;
        let origin = if entry.changes.is_from_session() {
            EntryOrigin::Session
        } else {
            EntryOrigin::Decoded
        };
        Ok(Self {
            entry,
            raw,
            origin,
            preview_cache: OnceLock::new(),
        })
    }

    /// Decode an entry a file holds. Always marked [`EntryOrigin::Decoded`].
    pub fn decode(raw: &RawJson, limits: &EntryLimits) -> Result<Self, EntryError> {
        let entry = decode_entry(raw.as_str(), limits)?;
        Ok(Self {
            entry,
            raw: raw.clone(),
            origin: EntryOrigin::Decoded,
            preview_cache: OnceLock::new(),
        })
    }

    pub fn entry(&self) -> &HistoryEntry {
        &self.entry
    }

    pub fn raw(&self) -> &RawJson {
        &self.raw
    }

    /// Where this entry came from (captured in this session vs decoded from
    /// persisted file bytes).
    pub fn origin(&self) -> EntryOrigin {
        self.origin
    }

    /// Whether this entry was decoded from persisted input and therefore
    /// requires the rollback clone and post-step validation guard.
    pub fn is_decoded(&self) -> bool {
        self.origin == EntryOrigin::Decoded
    }

    /// The bounded preview of this entry, computed once and cached for
    /// changeset-backed entries.
    pub fn preview_data(&self) -> PreviewData {
        history_item::preview_cached(&self.entry, &self.preview_cache)
    }

    /// The history item of this entry at `index` of its stack, reusing its
    /// cached preview.
    pub fn history_item(&self, index: usize) -> UndoHistoryItem {
        history_item::history_item_with_preview(index, &self.entry, self.preview_data())
    }

    /// Whether this entry's preview cache has been populated.
    pub fn has_cached_preview(&self) -> bool {
        self.preview_cache.get().is_some()
    }

    /// Approximate heap bytes retained by this entry's cached preview (`0`
    /// before the first lookup or for entries that do not cache one).
    pub fn cached_preview_bytes(&self) -> usize {
        self.preview_cache
            .get()
            .and_then(Option::as_ref)
            .map_or(0, PreviewData::heap_bytes)
    }

    /// The persisted size, what the byte budget counts.
    pub fn bytes(&self) -> usize {
        self.raw.as_str().len()
    }

    pub fn timestamp(&self) -> DateTime<Utc> {
        self.entry.timestamp
    }
}

/// The undo and redo stacks. Each is a stack whose BACK is the next step
/// (the file's order, `History`).
#[derive(Debug)]
pub struct UndoStack {
    undo: VecDeque<UndoEntry>,
    redo: VecDeque<UndoEntry>,
    undo_bytes: usize,
    redo_bytes: usize,
    /// The configured entry-count window (`general.undo_history_limit`).
    history_limit: usize,
    /// Secondary byte ceiling applied under [`DepthLimit::Count`].
    count_byte_budget: usize,
    depth_limit: DepthLimit,
    /// The inherited-history watermark (#303): a new entry is stamped after
    /// it, so the push's cut of inherited entries never takes it.
    inherited_through: Option<DateTime<Utc>>,
    /// Monotonic floor across every timestamp issued or pushed on this stack,
    /// preserved across undo/redo so replacing an undone edit never reuses its
    /// cutoff timestamp.
    last_issued_stamp: Option<DateTime<Utc>>,
}

impl Default for UndoStack {
    fn default() -> Self {
        Self::new_with_limit(100)
    }
}

impl UndoStack {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn new_with_limit(history_limit: usize) -> Self {
        Self {
            undo: VecDeque::new(),
            redo: VecDeque::new(),
            undo_bytes: 0,
            redo_bytes: 0,
            history_limit,
            count_byte_budget: LOCAL_UNDO_BYTE_BUDGET_BYTES,
            depth_limit: DepthLimit::Count(history_limit),
            inherited_through: None,
            last_issued_stamp: None,
        }
    }

    pub fn history_limit(&self) -> usize {
        self.history_limit
    }

    pub fn count_byte_budget(&self) -> usize {
        self.count_byte_budget
    }

    pub fn set_count_byte_budget(&mut self, budget: usize) {
        self.count_byte_budget = budget;
        self.enforce_depth_limit();
    }

    pub fn set_history_limit(&mut self, limit: usize) {
        self.history_limit = limit;
        if matches!(self.depth_limit, DepthLimit::Count(_)) {
            self.depth_limit = DepthLimit::Count(limit);
        }
        self.enforce_depth_limit();
    }

    pub fn set_byte_budget(&mut self, budget: usize) {
        self.depth_limit = DepthLimit::Bytes(budget);
        self.enforce_depth_limit();
    }

    pub fn use_count_limit(&mut self) {
        self.depth_limit = DepthLimit::Count(self.history_limit);
        self.enforce_depth_limit();
    }

    pub fn depth_limit(&self) -> DepthLimit {
        self.depth_limit
    }

    pub fn set_inherited_through(&mut self, instant: Option<DateTime<Utc>>) {
        self.inherited_through = instant;
    }

    pub fn inherited_through(&self) -> Option<DateTime<Utc>> {
        self.inherited_through
    }

    /// The next entry's time: now, but strictly after the newest undo entry,
    /// the inherited watermark, and any timestamp already issued on this stack
    /// (timestamps strictly increase even across undo/redo).
    pub fn next_stamp(&self) -> DateTime<Utc> {
        let now = Utc::now();
        let floor = [
            self.newest_stamp(),
            self.inherited_through,
            self.last_issued_stamp,
        ]
        .into_iter()
        .flatten()
        .max();
        match floor {
            Some(prev) if prev >= now => prev + chrono::Duration::nanoseconds(1),
            _ => now,
        }
    }

    pub fn newest_stamp(&self) -> Option<DateTime<Utc>> {
        self.undo.iter().map(UndoEntry::timestamp).max()
    }

    /// Record a new step: stamp it, encode it, push it, clear the redo
    /// branch, enforce the bound. On an encode failure nothing changes.
    pub fn record(&mut self, entry: HistoryEntry) -> Result<(), EntryError> {
        let entry = self.prepare(entry)?;
        self.record_prepared(entry);
        Ok(())
    }

    pub(super) fn prepare(&self, mut entry: HistoryEntry) -> Result<UndoEntry, EntryError> {
        entry.timestamp = self.next_stamp();
        UndoEntry::new(entry)
    }

    pub(super) fn record_prepared(&mut self, entry: UndoEntry) {
        self.push_undo_tracked(entry);
        self.clear_redo();
        self.enforce_depth_limit();
    }

    /// The save window after committing a forward edit. Redo will be empty,
    /// so both byte limits apply to the same suffix of undo, newest first.
    pub(super) fn persisted_after(&self, entry: &UndoEntry, window: Option<usize>) -> History {
        let (depth, bytes) = match self.depth_limit {
            DepthLimit::Count(n) => (n, self.count_byte_budget),
            DepthLimit::Bytes(n) => (usize::MAX, n),
        };
        let depth = depth
            .min(window.unwrap_or(usize::MAX))
            .min(CountLimits::default().history_entries);
        let budget = if window.is_some() {
            bytes.min(COUNT_MODE_PERSIST_BYTE_CAP)
        } else {
            bytes
        };
        let mut history = History::default();
        let mut used = 0usize;
        for step in std::iter::once(entry)
            .chain(self.undo_entries())
            .take(depth)
        {
            used = used.saturating_add(step.bytes());
            if !history.undo.is_empty() && used > budget {
                break;
            }
            history.undo.push(step.raw.clone());
        }
        history.undo.reverse();
        history
    }

    pub fn pop_undo(&mut self) -> Option<UndoEntry> {
        let entry = self.undo.pop_back()?;
        self.undo_bytes = self.undo_bytes.saturating_sub(entry.bytes());
        Some(entry)
    }

    pub fn pop_redo(&mut self) -> Option<UndoEntry> {
        let entry = self.redo.pop_back()?;
        self.redo_bytes = self.redo_bytes.saturating_sub(entry.bytes());
        Some(entry)
    }

    /// Put an entry back on (or onto) the undo stack.
    pub fn push_undo(&mut self, entry: UndoEntry) {
        self.push_undo_tracked(entry);
        self.enforce_depth_limit();
    }

    pub fn push_redo(&mut self, entry: UndoEntry) {
        self.redo_bytes = self.redo_bytes.saturating_add(entry.bytes());
        self.redo.push_back(entry);
        self.enforce_depth_limit();
    }

    fn push_undo_tracked(&mut self, entry: UndoEntry) {
        let stamp = entry.timestamp();
        self.last_issued_stamp = Some(self.last_issued_stamp.map_or(stamp, |prev| prev.max(stamp)));
        self.undo_bytes = self.undo_bytes.saturating_add(entry.bytes());
        self.undo.push_back(entry);
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    pub fn clear(&mut self) {
        self.undo.clear();
        self.undo_bytes = 0;
        self.clear_redo();
        self.last_issued_stamp = None;
    }

    pub fn clear_redo(&mut self) {
        self.redo.clear();
        self.redo_bytes = 0;
    }

    /// Drop every undo entry stamped at or before `cutoff` (the SpeleoDB
    /// clear-on-push and the inherited cut) and the redo branch. Returns how
    /// many undo entries went.
    pub fn drop_entries_up_to(&mut self, cutoff: DateTime<Utc>) -> usize {
        let mut dropped = 0usize;
        let mut dropped_bytes = 0usize;
        self.undo.retain(|entry| {
            if entry.timestamp() <= cutoff {
                dropped += 1;
                dropped_bytes = dropped_bytes.saturating_add(entry.bytes());
                false
            } else {
                true
            }
        });
        self.undo_bytes = self.undo_bytes.saturating_sub(dropped_bytes);
        self.clear_redo();
        dropped
    }

    pub fn peek_undo(&self) -> Option<&UndoEntry> {
        self.undo.back()
    }

    pub fn peek_redo(&self) -> Option<&UndoEntry> {
        self.redo.back()
    }

    pub fn len(&self) -> usize {
        self.undo.len()
    }

    pub fn is_empty(&self) -> bool {
        self.undo.is_empty()
    }

    pub fn redo_len(&self) -> usize {
        self.redo.len()
    }

    /// Persisted bytes of both stacks.
    pub fn bytes(&self) -> usize {
        self.undo_bytes.saturating_add(self.redo_bytes)
    }

    /// Total heap bytes retained by cached previews across both stacks.
    pub fn cached_preview_bytes(&self) -> usize {
        self.undo
            .iter()
            .chain(self.redo.iter())
            .map(UndoEntry::cached_preview_bytes)
            .sum()
    }

    /// Undo entries, most recent first (index 0 is the next undo).
    pub fn undo_entries(&self) -> impl Iterator<Item = &UndoEntry> {
        self.undo.iter().rev()
    }

    /// Redo entries, next redo first.
    pub fn redo_entries(&self) -> impl Iterator<Item = &UndoEntry> {
        self.redo.iter().rev()
    }

    /// Evict the oldest entries past the active bound.
    ///
    /// Both `Bytes` and the secondary byte ceiling under `Count` always keep
    /// the newest entry of each non-empty stack (when the count limit is
    /// non-zero) even if it alone exceeds the budget: dropping it would
    /// silently discard the operation the user just did (and, with it, every
    /// older entry), and a single entry over the budget is a very large
    /// import, not runaway growth.
    pub fn enforce_depth_limit(&mut self) {
        match self.depth_limit {
            DepthLimit::Count(limit) => {
                while self.undo.len() > limit {
                    if let Some(e) = self.undo.pop_front() {
                        self.undo_bytes = self.undo_bytes.saturating_sub(e.bytes());
                    }
                }
                while self.redo.len() > limit {
                    if let Some(e) = self.redo.pop_front() {
                        self.redo_bytes = self.redo_bytes.saturating_sub(e.bytes());
                    }
                }
                if limit > 0 {
                    self.evict_to_byte_budget(
                        self.count_byte_budget,
                        "bound a local or Disabled-mode project's undo history",
                    );
                }
            }
            DepthLimit::Bytes(budget) => {
                self.evict_to_byte_budget(
                    budget,
                    "bound a Full-mode SpeleoDB project's undo history",
                );
            }
        }
    }

    fn evict_to_byte_budget(&mut self, budget: usize, purpose: &'static str) {
        let mut dropped = 0_usize;
        while self.bytes() > budget {
            let popped = if self.undo.len() > 1 {
                self.undo.pop_front().inspect(|e| {
                    self.undo_bytes = self.undo_bytes.saturating_sub(e.bytes());
                })
            } else if self.redo.len() > 1 {
                self.redo.pop_front().inspect(|e| {
                    self.redo_bytes = self.redo_bytes.saturating_sub(e.bytes());
                })
            } else {
                None
            };
            if popped.is_none() {
                break;
            }
            dropped += 1;
        }
        if dropped > 0 {
            tracing::info!(
                dropped,
                undo_remaining = self.undo.len(),
                redo_remaining = self.redo.len(),
                bytes = self.bytes(),
                budget,
                purpose,
                "Trimmed the oldest undo entries to stay within the undo byte budget"
            );
        }
    }

    /// Both stacks in file order, before a push applies its watermark and byte budget.
    pub fn persisted(&self) -> History {
        self.persisted_from(0, 0)
    }

    /// Keep the newest entries that fit the file's combined row limit.
    /// A configured window also limits each stack and applies the combined
    /// [`COUNT_MODE_PERSIST_BYTE_CAP`] budget, reserving each next step.
    pub fn persisted_window(&self, count: Option<usize>) -> History {
        let (undo_start, redo_start) = count.map_or((0, 0), |limit| self.window_starts(limit));
        let undo = self.undo.len() - undo_start;
        let redo = self.redo.len() - redo_start;
        let excess = (undo + redo).saturating_sub(CountLimits::default().history_entries);
        // Match byte eviction: drop oldest undo first, then distant redo.
        // Keep both next steps and leave the in-memory stacks untouched.
        let drop_undo = excess.min(undo.saturating_sub(1));
        self.persisted_from(undo_start + drop_undo, redo_start + (excess - drop_undo))
    }

    fn window_starts(&self, limit: usize) -> (usize, usize) {
        if limit == 0 {
            return (self.undo.len(), self.redo.len());
        }
        let undo_skip = self.undo.len().saturating_sub(limit);
        let redo_skip = self.redo.len().saturating_sub(limit);

        // Always reserve the newest 1 entry of each eligible non-empty stack.
        let mut undo_start = if undo_skip < self.undo.len() {
            self.undo.len() - 1
        } else {
            self.undo.len()
        };
        let mut redo_start = if redo_skip < self.redo.len() {
            self.redo.len() - 1
        } else {
            self.redo.len()
        };
        let mut used = self
            .undo
            .get(undo_start)
            .map_or(0, UndoEntry::bytes)
            .saturating_add(self.redo.get(redo_start).map_or(0, UndoEntry::bytes));

        // Fill older contiguous `undo` entries first, then `redo` with remaining budget.
        for i in (undo_skip..undo_start).rev() {
            let cost = self.undo[i].bytes();
            if used.saturating_add(cost) > COUNT_MODE_PERSIST_BYTE_CAP {
                break;
            }
            used = used.saturating_add(cost);
            undo_start = i;
        }
        for i in (redo_skip..redo_start).rev() {
            let cost = self.redo[i].bytes();
            if used.saturating_add(cost) > COUNT_MODE_PERSIST_BYTE_CAP {
                break;
            }
            used = used.saturating_add(cost);
            redo_start = i;
        }
        (undo_start, redo_start)
    }

    fn persisted_from(&self, undo_start: usize, redo_start: usize) -> History {
        History {
            undo: self
                .undo
                .range(undo_start..)
                .map(|e| e.raw.clone())
                .collect(),
            redo: self
                .redo
                .range(redo_start..)
                .map(|e| e.raw.clone())
                .collect(),
        }
    }

    /// Replace both stacks with a file's history. Any entry that does not
    /// decode drops the whole history (both stacks stay empty) and says why;
    /// the bound is enforced afterwards.
    pub fn load_persisted(
        &mut self,
        history: &History,
        limits: &EntryLimits,
    ) -> Result<(), HistoryDropped> {
        self.clear();
        let decode_all = |list: &[RawJson]| -> Result<VecDeque<UndoEntry>, HistoryDropped> {
            list.iter()
                .map(|raw| {
                    UndoEntry::decode(raw, limits).map_err(|e| {
                        tracing::warn!(error = ?e, "an undo history entry could not be read; dropping the history");
                        HistoryDropped::of(&e)
                    })
                })
                .collect()
        };
        let undo = decode_all(&history.undo)?;
        let redo = decode_all(&history.redo)?;
        self.undo_bytes = undo.iter().map(UndoEntry::bytes).sum();
        self.redo_bytes = redo.iter().map(UndoEntry::bytes).sum();
        self.last_issued_stamp = undo.iter().chain(&redo).map(UndoEntry::timestamp).max();
        self.undo = undo;
        self.redo = redo;
        self.enforce_depth_limit();
        Ok(())
    }
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: a failed unwrap is the failure report"
)]
mod persisted_window_tests {
    use super::*;
    use crate::models::survey::changeset::{Changeset, HistoryRefs, RecordedPreview};

    fn make_entry(label_bytes: usize) -> UndoEntry {
        let pad = "x".repeat(label_bytes);
        let raw = RawJson::parse(&format!(
            r#"{{"t":"2026-01-01T00:00:00.000000000Z","k":"edit","label":"{pad}"}}"#
        ))
        .unwrap();
        let entry = HistoryEntry {
            timestamp: Utc::now(),
            kind: "edit".to_string(),
            label: "edit".to_string(),
            label_parts: Vec::new(),
            refs: HistoryRefs::default(),
            preview: RecordedPreview::default(),
            changes: Changeset::default(),
        };
        UndoEntry {
            entry,
            raw,
            origin: EntryOrigin::Session,
            preview_cache: OnceLock::new(),
        }
    }

    #[test]
    fn projected_save_window_matches_committing_a_forward_edit() {
        for window in [Some(0), Some(1), Some(10), None] {
            for depth in [0, 2, 8] {
                let mut stack = UndoStack::new_with_limit(depth);
                if window.is_none() {
                    stack.set_byte_budget(400);
                } else {
                    stack.set_count_byte_budget(400);
                }
                stack.push_undo(make_entry(40));
                stack.push_undo(make_entry(60));
                stack.push_redo(make_entry(20));
                let entry = make_entry(140);
                let projected = stack.persisted_after(&entry, window);
                stack.record_prepared(entry);
                assert_eq!(projected, stack.persisted_window(window));
            }
        }
    }

    #[test]
    fn full_mode_saves_only_the_newest_rows_without_trimming_the_live_stacks() {
        let max = CountLimits::default().history_entries;
        let mut stack = UndoStack::new();
        stack.set_byte_budget(UNDO_BYTE_BUDGET_BYTES);
        let oldest = make_entry(1);
        let newer = make_entry(0);
        stack.push_undo(oldest.clone());
        for _ in 1..max {
            stack.push_undo(newer.clone());
        }
        stack.push_redo(newer.clone());
        let saved = stack.persisted_window(None);
        assert_eq!(saved.undo.len(), max - 1);
        assert_eq!(saved.redo, std::slice::from_ref(&newer.raw));
        assert_eq!(saved.undo.first(), Some(&newer.raw));
        assert_eq!(stack.undo.front().unwrap().raw, oldest.raw);
        assert_eq!(stack.len() + stack.redo_len(), max + 1);

        while let Some(entry) = stack.pop_undo() {
            stack.push_redo(entry);
        }
        let saved = stack.persisted_window(None);
        assert!(saved.undo.is_empty());
        assert_eq!(saved.redo.len(), max);
        assert_eq!(saved.redo.last(), Some(&oldest.raw));
    }

    /// H11 / SIZE-03: `persisted_window(Some(limit))` enforces a single
    /// combined 8 MiB budget across `undo + redo`, keeping at least the newest
    /// 1 entry of each eligible non-empty stack (soft-cap exception).
    #[test]
    fn count_mode_persisted_window_enforces_combined_8_mib_budget() {
        let mut stack = UndoStack::new();
        // Push three 3 MiB undo entries (9 MiB) and three 3 MiB redo entries (9 MiB).
        for _ in 0..3 {
            stack.push_undo(make_entry(3 * 1024 * 1024));
        }
        for _ in 0..3 {
            stack.push_redo(make_entry(3 * 1024 * 1024));
        }

        // Combined cap = 8 MiB: newest 1 redo (3 MiB) + newest 1 undo (3 MiB) = 6 MiB,
        // adding a second undo would reach 9 MiB > 8 MiB, so total kept is 1 undo + 1 redo (~6 MiB),
        // NOT 12 MiB (2 + 2) as a per-stack 8 MiB cap would allow.
        let h = stack.persisted_window(Some(20));
        assert_eq!(h.undo.len(), 1);
        assert_eq!(h.redo.len(), 1);
        let total_bytes: usize = h.undo.iter().chain(&h.redo).map(|r| r.as_str().len()).sum();
        assert!(total_bytes <= COUNT_MODE_PERSIST_BYTE_CAP);

        // Explicit limit 0 returns empty stacks.
        let empty = stack.persisted_window(Some(0));
        assert!(empty.undo.is_empty() && empty.redo.is_empty());

        // Unlimited (`None`) keeps both stacks whole.
        let all = stack.persisted_window(None);
        assert_eq!(all.undo.len(), 3);
        assert_eq!(all.redo.len(), 3);
    }

    /// Soft-cap exception: two oversized newest entries (> 8 MiB combined)
    /// are still kept (1 newest per non-empty stack).
    #[test]
    fn count_mode_persisted_window_keeps_newest_entry_of_each_stack_even_when_oversized() {
        let mut stack = UndoStack::new();
        stack.push_undo(make_entry(5 * 1024 * 1024));
        stack.push_redo(make_entry(5 * 1024 * 1024));
        let h = stack.persisted_window(Some(20));
        assert_eq!(h.undo.len(), 1);
        assert_eq!(h.redo.len(), 1);
    }

    #[test]
    fn replacement_edit_after_undo_under_future_watermark_stays_strictly_newer() {
        let mut stack = UndoStack::new();
        let watermark = DateTime::parse_from_rfc3339("2099-01-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        stack.set_inherited_through(Some(watermark));

        let history_entry = |label: &str| HistoryEntry {
            timestamp: Utc::now(),
            kind: "edit".to_string(),
            label: label.to_string(),
            label_parts: Vec::new(),
            refs: HistoryRefs::default(),
            preview: RecordedPreview::default(),
            changes: Changeset::default(),
        };

        // Record edit A during/before an upload: stamped strictly after watermark.
        stack.record(history_entry("edit-A")).unwrap();
        let stamp_a = stack.peek_undo().unwrap().timestamp();
        assert!(stamp_a > watermark);

        // Undo edit A and record replacement edit B while upload with cutoff `stamp_a` is in flight.
        let undone = stack.pop_undo().unwrap();
        stack.push_redo(undone);
        stack.record(history_entry("edit-B")).unwrap();
        let stamp_b = stack.peek_undo().unwrap().timestamp();
        assert!(
            stamp_b > stamp_a,
            "replacement edit B ({stamp_b}) must be strictly newer than undone edit A ({stamp_a})"
        );

        // Confirmed-push cleanup cuts through `stamp_a`: edit B must survive.
        let dropped = stack.drop_entries_up_to(stamp_a);
        assert_eq!(dropped, 0);
        assert_eq!(stack.len(), 1);
        assert_eq!(stack.peek_undo().unwrap().entry.label, "edit-B");
    }
}
