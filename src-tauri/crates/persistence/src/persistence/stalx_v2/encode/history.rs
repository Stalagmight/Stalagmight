//! History selection, watermark cutting, optimal push fitting, and history
//! serialization for the version 2 encoder.

use std::borrow::Cow;

use chrono::{DateTime, Utc};

use crate::models::survey::Project;
use crate::models::UndoMode;

use super::super::error::EncodeError;
use super::super::types::{Extras, History, IgnoredWarning, Mode, RawJson};
use super::super::write::{quoted as string, Obj, Output};
use super::super::DecodeOptions;
use super::{write_ignore_row, write_imports, write_preserved, HistoryCut};

pub(in super::super) struct PushFitBounds {
    pub(in super::super) records_start: usize,
    pub(in super::super) tail_start: usize,
    pub(in super::super) cap: usize,
    pub(in super::super) end_len: usize,
}

/// Choose the longest newest undo suffix that fits `cap` once dead
/// `ignored_warnings` (reachable only via dropped older undo entries) are
/// pruned alongside the trimmed history.
pub(in super::super) fn fit_undo_with_ignores<'a>(
    project: &Project,
    extras: &Extras,
    undo: &'a [RawJson],
    bounds: PushFitBounds,
    options: &DecodeOptions,
) -> Result<&'a [RawJson], EncodeError> {
    let PushFitBounds {
        records_start,
        tail_start,
        cap,
        end_len,
    } = bounds;
    let mut deduped: Vec<&IgnoredWarning> = extras.ignored_warnings.iter().collect();
    deduped.sort();
    deduped.dedup_by(|b, a| a.shot == b.shot && a.code == b.code);
    let (live, by_newest) = super::super::ignores::classify_for_push(project, &deduped, undo);

    let row_len = |warning: &IgnoredWarning| -> Result<usize, EncodeError> {
        let mut c = Output::counting(usize::MAX);
        write_ignore_row(&mut c, warning)?;
        Ok(c.len())
    };
    let mut other_tail = Output::counting(usize::MAX);
    write_imports(&mut other_tail, project, options, false, &mut Vec::new())?;
    write_preserved(&mut other_tail, &extras.preserved.top_body, &mut Vec::new())?;
    let other_tail_len = other_tail.len();
    let has_imports =
        !project.imported_file_hashes.is_empty() || !project.imported_line_hashes.is_empty();

    let ignores_bytes = |count: usize, rows_bytes: usize| -> usize {
        if count == 0 {
            0
        } else {
            "\"ignored_warnings\":[\n".len() + rows_bytes + (count - 1) * 2 + "\n],\n".len()
        }
    };
    let sep_bytes = |ignores_count: usize| -> usize {
        if tail_start == records_start
            && ignores_count == 0
            && !has_imports
            && !extras.preserved.top_body.is_empty()
        {
            super::super::local::EMPTY_STATIONS.len()
        } else {
            0
        }
    };

    let mut kept_ignores = live.len();
    let mut kept_rows_bytes = 0usize;
    for idx in live {
        kept_rows_bytes = kept_rows_bytes.saturating_add(row_len(deduped[idx])?);
    }
    let base0 = tail_start
        .saturating_add(ignores_bytes(kept_ignores, kept_rows_bytes))
        .saturating_add(sep_bytes(kept_ignores))
        .saturating_add(other_tail_len)
        .saturating_add(end_len);
    if base0 > cap {
        return Ok(&[]);
    }

    const HIST_FIXED: usize = "\"history\":{\"undo\":[\n".len() + "\n]},\n".len();
    let mut hist_bytes = HIST_FIXED;
    let mut best_start = undo.len();
    for (i, entry) in undo.iter().enumerate().rev() {
        let entry_cost = entry
            .as_str()
            .len()
            .saturating_add(if best_start == undo.len() { 0 } else { 2 });
        let next_hist = hist_bytes.saturating_add(entry_cost);
        let mut next_ignores = kept_ignores;
        let mut next_rows = kept_rows_bytes;
        for &idx in &by_newest[i] {
            next_ignores += 1;
            next_rows = next_rows.saturating_add(row_len(deduped[idx])?);
        }
        let total = tail_start
            .saturating_add(ignores_bytes(next_ignores, next_rows))
            .saturating_add(sep_bytes(next_ignores))
            .saturating_add(other_tail_len)
            .saturating_add(next_hist)
            .saturating_add(end_len);
        if total > cap {
            break;
        }
        hist_bytes = next_hist;
        kept_ignores = next_ignores;
        kept_rows_bytes = next_rows;
        best_start = i;
    }
    Ok(&undo[best_start..])
}

/// The undo and redo entries `mode` writes (before a push's byte cut).
pub(in super::super) fn history_for<'a>(
    mode: Mode,
    extras: &'a Extras,
    cut: &mut HistoryCut,
) -> (&'a [RawJson], &'a [RawJson]) {
    let History { undo, redo } = &extras.history;
    let sync = &extras.local.speleodb;
    let prefix = |watermark| match watermark {
        Some(at) => inherited_prefix(undo, at).ok(),
        None => sync.unwound_from.is_none().then_some(0),
    };
    match mode {
        Mode::Normal => (undo, redo),
        Mode::ForPush(options) => {
            cut.redo_dropped = redo.len();
            // The stored link state backs the options up: the watermark the
            // file holds, and a link whose undo mode is Disabled.
            let watermark = options.watermark.or(sync.inherited_through);
            let allowed = extras
                .speleodb
                .as_ref()
                .and_then(|l| l.undo_mode)
                .is_none_or(UndoMode::pushes_history);
            // An ambiguous boundary cannot safely identify any local entries.
            let Some(inherited) = prefix(watermark).filter(|_| options.keep_undo && allowed) else {
                cut.undo_dropped = !undo.is_empty();
                cut.ambiguous_inheritance = cut.undo_dropped && options.keep_undo && allowed;
                return (&[], &[]);
            };
            cut.inherited_cut = inherited;
            (&undo[inherited..], &[])
        }
        Mode::DetachedCopy => {
            if let Some(n) = prefix(sync.inherited_through) {
                cut.inherited_cut = n;
                // `redo` is a LIFO stack where `redo.last()` is the next redo
                // step applied to the current state. Keep only a contiguous
                // suffix anchored at `redo.last()` so an inherited step is
                // never dropped while keeping steps built on top of it.
                let kept_redo = match sync.inherited_through {
                    Some(watermark) => {
                        let keep = redo
                            .iter()
                            .rev()
                            .take_while(|entry| entry_after_watermark(entry, watermark))
                            .count();
                        cut.redo_dropped = redo.len() - keep;
                        &redo[redo.len() - keep..]
                    }
                    None => redo.as_slice(),
                };
                (&undo[n..], kept_redo)
            } else {
                // An ambiguous extent: the copy keeps no undo or redo.
                cut.undo_dropped = !undo.is_empty();
                cut.redo_dropped = redo.len();
                (&[], &[])
            }
        }
    }
}

impl History {
    /// Include entries stamped on a collaborator's fast clock in the inherited range.
    pub fn newest_undo_time(&self) -> Option<DateTime<Utc>> {
        self.undo
            .iter()
            .filter_map(|entry| entry.history_time().and_then(Result::ok))
            .max()
    }
}

/// True when `entry` carries a valid `"t"` timestamp strictly after `watermark`.
fn entry_after_watermark(entry: &RawJson, watermark: DateTime<Utc>) -> bool {
    entry
        .history_time()
        .and_then(Result::ok)
        .is_some_and(|at| at > watermark)
}

/// Parse top-level `"t"` timestamp once for [`RawJson::history_time`].
pub(in super::super) fn parse_top_level_time(text: &str) -> Option<Result<DateTime<Utc>, String>> {
    let raw = extract_top_level_time(text)?;
    Some(match super::super::write::parse_time(&raw) {
        Some(at) => Ok(at),
        None => Err(raw),
    })
}

/// Streaming top-level `"t"` string extraction from a history entry without
/// allocating its `ops` payload: handles both `{"v":2,"t":"..."}` and
/// `{"t":"..."}` while failing closed (`None`) on duplicate `"t"` keys or
/// non-string `"t"` values.
fn extract_top_level_time(text: &str) -> Option<String> {
    use serde::de::{self, Deserializer as _, IgnoredAny, MapAccess, Visitor};
    use std::fmt;

    struct TimeOnly;
    impl<'de> Visitor<'de> for TimeOnly {
        type Value = Option<String>;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a history entry object")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut found: Option<String> = None;
            let mut seen_t = false;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key == "t" {
                    if seen_t {
                        return Err(de::Error::duplicate_field("t"));
                    }
                    seen_t = true;
                    found = map.next_value::<Option<String>>()?;
                } else {
                    let _: IgnoredAny = map.next_value()?;
                }
            }
            Ok(found)
        }
    }

    let mut de = serde_json::Deserializer::from_str(text);
    let value = de.deserialize_map(TimeOnly).ok()?;
    de.end().ok()?;
    value
}

/// How many of the oldest undo entries are inherited: at or before
/// `watermark`, or untimed before the first timed one. Refuses an untimed
/// entry after a timed one and times out of order (today's SQLite rule).
fn inherited_prefix(undo: &[RawJson], watermark: DateTime<Utc>) -> Result<usize, String> {
    let mut previous: Option<DateTime<Utc>> = None;
    let mut inherited = 0;
    for (index, entry) in undo.iter().enumerate() {
        let is_inherited = match entry.history_time() {
            None if previous.is_some() => {
                return Err(format!(
                    "undo entry {index} has no time after a timed entry"
                ))
            }
            None => true,
            Some(Err(text)) => {
                return Err(format!("undo entry {index} has a malformed time {text:?}"));
            }
            Some(Ok(at)) => {
                if previous.is_some_and(|p| at < p) {
                    return Err(format!(
                        "undo entry {index} is older than the one before it"
                    ));
                }
                previous = Some(at);
                at <= watermark
            }
        };
        if is_inherited {
            if inherited != index {
                return Err("inherited undo entries are not the oldest ones".to_string());
            }
            inherited += 1;
        }
    }
    Ok(inherited)
}

/// The newest entries whose `history` member fits `room` bytes.
pub(in super::super) fn fit_newest(undo: &[RawJson], room: usize) -> &[RawJson] {
    const FIXED: usize = "\"history\":{\"undo\":[\n".len() + "\n]},\n".len();
    let mut used = FIXED;
    let mut start = undo.len();
    for (i, entry) in undo.iter().enumerate().rev() {
        let cost = entry.as_str().len() + if start == undo.len() { 0 } else { 2 };
        if used + cost > room {
            break;
        }
        used += cost;
        start = i;
    }
    &undo[start..]
}

pub(in super::super) fn write_history(
    out: &mut Output<'_>,
    undo: &[RawJson],
    redo: &[RawJson],
) -> Result<(), EncodeError> {
    if undo.is_empty() && redo.is_empty() {
        return Ok(());
    }
    string(out, "history")?;
    out.push(b':')?;
    let mut o = Obj::open(out)?;
    for (key, entries) in [("undo", undo), ("redo", redo)] {
        if entries.is_empty() {
            continue;
        }
        let b = o.key(key)?;
        b.extend_from_slice(b"[\n")?;
        for (i, entry) in entries.iter().enumerate() {
            if i > 0 {
                b.extend_from_slice(b",\n")?;
            }
            b.extend_from_slice(entry.as_str().as_bytes())?;
        }
        b.extend_from_slice(b"\n]")?;
    }
    o.close()?;
    out.extend_from_slice(b",\n")?;
    Ok(())
}
