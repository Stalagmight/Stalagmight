//! Which ignored warnings a file keeps (file-format.md 5.13).
//!
//! An ignore names its shot by uuid. It is kept while the survey has that
//! shot, and also while the file's undo or redo history names it: a step can
//! bring a deleted shot back with its uuid (the undo side of a delete, the
//! redo side of a create or an Add, written as literal rows that carry the
//! uuid as a JSON string), and the shot's ignore must come back with it, as
//! it does within a session (review F-command-parity-2). An entry naming a
//! shot that neither holds is dead, and writers and readers drop it.
//!
//! A shot no history step creates cannot come back by undo or redo: a step
//! that brings back a shot the state before it lacks builds it from literal
//! rows (a copy run copies a shot that state still has), so looking for the
//! uuid as a string in the entries finds every shot that can.

use std::collections::{HashMap, HashSet};

use crate::models::survey::Project;

use super::types::{IgnoredWarning, RawJson};
use super::write::string;

/// `ignores` whose shot the survey or `history` names, in input order.
pub(super) fn reachable<'a, I>(
    project: &Project,
    ignores: I,
    history: &[&[RawJson]],
) -> Vec<&'a IgnoredWarning>
where
    I: IntoIterator<Item = &'a IgnoredWarning>,
{
    let items: Vec<&'a IgnoredWarning> = ignores.into_iter().collect();
    if items.is_empty() {
        return Vec::new();
    }
    // Scan lines once against a transient `HashSet<&str>` with early exit
    // instead of building and permanently pinning `Project::shot_uuids()`
    // (~20 MB BTreeMap at 100k shots; outperforms ShotUuidIndex::build up to
    // 100k ignores with zero steady-state RAM, OPT-01 / H9).
    let mut wanted: HashSet<&str> = items.iter().map(|w| w.shot.as_str()).collect();
    let mut live_set: HashSet<&str> = HashSet::with_capacity(wanted.len());
    'scan: for line in project.lines() {
        for shot in &line.shots {
            if let Some(found) = wanted.take(shot.uuid.as_str()) {
                live_set.insert(found);
                if wanted.is_empty() {
                    break 'scan;
                }
            }
        }
    }
    let live: Vec<bool> = items
        .iter()
        .map(|w| live_set.contains(w.shot.as_str()))
        .collect();
    let mut missing_shots: Vec<&'a str> = Vec::new();
    for (w, &is_live) in items.iter().zip(&live) {
        if !is_live {
            missing_shots.push(w.shot.as_str());
        }
    }
    if missing_shots.is_empty() {
        return items;
    }
    let named = named_in_history(missing_shots.into_iter(), history);
    // Preserve exact input/file order (COR-2).
    items
        .into_iter()
        .zip(live)
        .filter_map(|(w, is_live)| (is_live || named.contains(w.shot.as_str())).then_some(w))
        .collect()
}

/// Partition `ignores` into indices of live survey ignores and, for each undo
/// entry index `i`, the indices of non-live ignores whose newest naming undo
/// entry is `undo[i]`. Used by push fitting to price dead ignores accurately
/// as old undo entries are trimmed.
pub(super) fn classify_for_push(
    project: &Project,
    ignores: &[&IgnoredWarning],
    undo: &[RawJson],
) -> (Vec<usize>, Vec<Vec<usize>>) {
    if ignores.is_empty() {
        return (Vec::new(), vec![Vec::new(); undo.len()]);
    }
    let mut wanted: HashSet<&str> = ignores.iter().map(|w| w.shot.as_str()).collect();
    let mut live_shots: HashSet<&str> = HashSet::with_capacity(wanted.len());
    'scan: for line in project.lines() {
        for shot in &line.shots {
            if let Some(found) = wanted.take(shot.uuid.as_str()) {
                live_shots.insert(found);
                if wanted.is_empty() {
                    break 'scan;
                }
            }
        }
    }
    let mut live = Vec::new();
    let mut missing: HashMap<Vec<u8>, Vec<usize>> = HashMap::new();
    let mut min_len = usize::MAX;
    let mut max_len = 0usize;
    for (idx, w) in ignores.iter().enumerate() {
        if live_shots.contains(w.shot.as_str()) {
            live.push(idx);
        } else {
            let mut quoted = Vec::with_capacity(w.shot.len() + 2);
            string(&mut quoted, &w.shot);
            let inner = quoted[1..quoted.len() - 1].to_vec();
            min_len = min_len.min(inner.len());
            max_len = max_len.max(inner.len());
            missing.entry(inner).or_default().push(idx);
        }
    }
    let mut by_newest = vec![Vec::new(); undo.len()];
    if missing.is_empty() {
        return (live, by_newest);
    }
    for i in (0..undo.len()).rev() {
        if missing.is_empty() {
            break;
        }
        for token in string_tokens(undo[i].as_str().as_bytes()) {
            if token.len() < min_len || token.len() > max_len {
                continue;
            }
            if let Some(indices) = missing.remove(token) {
                by_newest[i].extend(indices);
                if missing.is_empty() {
                    break;
                }
            }
        }
    }
    (live, by_newest)
}

/// Which of `wanted` some entry of `history` holds as a JSON string. One
/// pass over each entry: its string tokens are compared, in the format's
/// escaping (entries are canonical), with the escaped forms of `wanted`.
fn named_in_history<'a>(
    wanted: impl Iterator<Item = &'a str>,
    history: &[&[RawJson]],
) -> HashSet<&'a str> {
    let mut escaped: HashMap<Vec<u8>, &'a str> = HashMap::new();
    let mut min_len = usize::MAX;
    let mut max_len = 0usize;
    for uuid in wanted {
        let mut quoted = Vec::with_capacity(uuid.len() + 2);
        string(&mut quoted, uuid);
        let inner = quoted[1..quoted.len() - 1].to_vec();
        min_len = min_len.min(inner.len());
        max_len = max_len.max(inner.len());
        escaped.insert(inner, uuid);
    }
    let mut found = HashSet::new();
    if escaped.is_empty() {
        return found;
    }
    for entry in history.iter().flat_map(|entries| entries.iter()) {
        if found.len() == escaped.len() {
            break;
        }
        for token in string_tokens(entry.as_str().as_bytes()) {
            if token.len() < min_len || token.len() > max_len {
                continue;
            }
            if let Some(uuid) = escaped.get(token) {
                found.insert(*uuid);
            }
        }
    }
    found
}

/// The raw (still escaped) contents of every string in the JSON text `bytes`,
/// keys included (OPT-01: SIMD-accelerated quote/escape scanning via `memchr`).
fn string_tokens(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    let mut at = 0;
    std::iter::from_fn(move || {
        let open = at + memchr::memchr(b'"', bytes.get(at..)?)?;
        let mut i = open + 1;
        while i < bytes.len() {
            let off = memchr::memchr2(b'"', b'\\', &bytes[i..])?;
            i += off;
            if bytes[i] == b'\\' {
                i += 2;
            } else {
                let token = &bytes[open + 1..i];
                at = i + 1;
                return Some(token);
            }
        }
        None
    })
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: a bad fixture is a broken test"
)]
mod tests {
    use chrono::TimeZone as _;

    use super::super::test_helpers::{generate, SMALL};
    use super::super::types::{DecodeOptions, Extras, History, LocalSync, Mode, PushOptions};
    use super::super::{decode, encode};
    use super::*;

    fn raw(text: &str) -> RawJson {
        RawJson::parse(text).unwrap()
    }

    fn ignore_of(shot: &str) -> IgnoredWarning {
        IgnoredWarning {
            shot: shot.to_string(),
            code: "SHORT_SHOT".to_string(),
            at: chrono::Utc
                .timestamp_opt(1_750_000_000, 0)
                .single()
                .unwrap(),
            comment: None,
        }
    }

    /// A survey whose file holds ignores of three shots it no longer has: one
    /// an undo step brings back, one a redo step does, one nothing does.
    fn file() -> (Project, Extras) {
        let (p, mut extras) = generate(7, SMALL);
        // No link: a push keeps the undo history as the options say.
        extras.speleodb = None;
        extras.local.speleodb = LocalSync::default();
        let entry = |shot: &str| {
            raw(&format!(
                r#"{{"t":"2026-01-01T00:00:00Z","k":"delete_shot","c":{{"lines":[{{"b":{{"s":[{{"u":["{shot}"]}}]}}}}]}}}}"#
            ))
        };
        extras.history = History {
            undo: vec![entry("deleted-shot")],
            redo: vec![entry("created-shot")],
        };
        extras.ignored_warnings = vec![
            ignore_of("created-shot"),
            ignore_of("deleted-shot"),
            ignore_of("gone-shot"),
        ];
        (p, extras)
    }

    fn kept(bytes: &[u8]) -> Vec<String> {
        let decoded = decode(bytes, &DecodeOptions::default()).unwrap();
        let mut shots: Vec<String> = decoded
            .extras
            .ignored_warnings
            .into_iter()
            .map(|w| w.shot)
            .collect();
        shots.retain(|s| s.ends_with("-shot"));
        shots
    }

    #[test]
    fn dropping_history_prunes_the_same_ignores_on_every_write() {
        use super::super::{rewrite_local, survey_digest, CachedV2};
        let (p, mut extras) = file();
        let original = encode(&p, &extras, Mode::Normal).unwrap();
        let cached = CachedV2::parse(std::sync::Arc::new(original.clone())).unwrap();
        extras.history.redo.clear();
        for _ in 0..2 {
            let full = encode(&p, &extras, Mode::Normal).unwrap();
            let rewritten = rewrite_local(&original, &extras).unwrap();
            assert_eq!(rewritten, full);
            assert_eq!(cached.with_local(&extras, false).unwrap().to_bytes(), full);
            assert_eq!(
                cached
                    .local_with_cap(&extras, false, true, full.len())
                    .unwrap()
                    .to_bytes(),
                full
            );
            assert_eq!(
                survey_digest(&rewritten, "abc").unwrap(),
                survey_digest(&full, "abc").unwrap()
            );
            extras.history.undo.clear();
        }
    }

    /// F-command-parity-2: an ignore of a shot the file's history can bring
    /// back survives the save and the reopen, so undoing the delete after a
    /// reopen does not bring the warning back; a dead one is still dropped.
    #[test]
    fn an_ignore_of_a_shot_the_history_can_bring_back_survives_save_and_reopen() {
        let (p, extras) = file();
        let bytes = encode(&p, &extras, Mode::Normal).unwrap();
        assert_eq!(kept(&bytes), ["created-shot", "deleted-shot"]);
        // The reader keeps them too, and re-encodes the same bytes.
        let decoded = decode(&bytes, &DecodeOptions::default()).unwrap();
        assert_eq!(
            encode(&decoded.project, &decoded.extras, Mode::Normal).unwrap(),
            bytes
        );
    }

    /// A push carries no redo: an ignore only a redo step could use goes.
    #[test]
    fn a_push_keeps_only_the_ignores_its_own_history_can_use() {
        let (p, extras) = file();
        let push = Mode::ForPush(PushOptions {
            keep_undo: true,
            ..PushOptions::default()
        });
        let bytes = encode(&p, &extras, push).unwrap();
        assert_eq!(kept(&bytes), ["deleted-shot"]);
        let no_undo = Mode::ForPush(PushOptions::default());
        assert!(kept(&encode(&p, &extras, no_undo).unwrap()).is_empty());
    }

    #[test]
    fn finds_a_uuid_held_as_a_string_and_nothing_else() {
        let entries = [raw(
            r#"{"u":["shot-a","x\"y"],"k":"shot-b-not","shot-c":1}"#,
        )];
        let history: [&[RawJson]; 1] = [&entries];
        let named = named_in_history(
            ["shot-a", "x\"y", "shot-b", "shot-c", "shot-d"].into_iter(),
            &history,
        );
        let mut named: Vec<&str> = named.into_iter().collect();
        named.sort_unstable();
        // A key is a string too; a uuid matches only a whole string.
        assert_eq!(named, ["shot-a", "shot-c", "x\"y"]);
    }

    #[test]
    fn tokens_skip_escaped_quotes() {
        let tokens: Vec<&[u8]> = string_tokens(br#"{"a\"b":"c\\","d":[1,"e"]}"#).collect();
        assert_eq!(
            tokens,
            [&b"a\\\"b"[..], &b"c\\\\"[..], &b"d"[..], &b"e"[..]]
        );
    }

    #[test]
    fn push_trimming_frees_dead_ignores_so_newer_undo_entries_fit() {
        use super::super::encode_with_report;

        let (p, mut extras) = generate(9, SMALL);
        extras.speleodb = None;
        extras.local.speleodb = LocalSync::default();

        // Oldest undo entry keeps many bulky ignored warnings alive; newer undo
        // entries reference no dead ignores.
        let old_entry =
            raw(r#"{"t":"2026-01-01T00:00:00Z","k":"delete_shot","c":{"u":"old-dead-shot"}}"#);
        let new_entry_1 = raw(r#"{"t":"2026-01-01T00:01:00Z","k":"edit","label":"step-1"}"#);
        let new_entry_2 = raw(r#"{"t":"2026-01-01T00:02:00Z","k":"edit","label":"step-2"}"#);
        extras.history = History {
            undo: vec![old_entry, new_entry_1.clone(), new_entry_2.clone()],
            redo: Vec::new(),
        };
        extras.ignored_warnings = (0..12)
            .map(|i| IgnoredWarning {
                shot: "old-dead-shot".to_string(),
                code: format!("CODE_{i}"),
                at: chrono::Utc
                    .timestamp_opt(1_750_000_000 + i, 0)
                    .single()
                    .unwrap(),
                comment: Some("x".repeat(120)),
            })
            .collect();

        // Compute exact size of keeping ONLY the two newer undo entries (with
        // old-dead-shot's ignores pruned), and verify that size is strictly
        // smaller than the survey + unpruned ignores alone (without ANY undo).
        let mut only_newer = extras.clone();
        only_newer.history.undo = vec![new_entry_1.clone(), new_entry_2.clone()];
        let target_bytes = encode(
            &p,
            &only_newer,
            Mode::ForPush(PushOptions {
                keep_undo: true,
                ..PushOptions::default()
            }),
        )
        .unwrap();
        let all_bytes = encode(
            &p,
            &extras,
            Mode::ForPush(PushOptions {
                keep_undo: true,
                ..PushOptions::default()
            }),
        )
        .unwrap();
        assert!(all_bytes.len() > target_bytes.len() + 1000);

        // Cap right at `target_bytes.len()`: dropping `old_entry` frees the 12
        // dead ignores so BOTH `new_entry_1` and `new_entry_2` fit cleanly.
        let (pushed, report) = encode_with_report(
            &p,
            &extras,
            Mode::ForPush(PushOptions {
                keep_undo: true,
                watermark: None,
                byte_cap: target_bytes.len(),
            }),
        )
        .unwrap();
        assert_eq!(pushed, target_bytes);
        assert_eq!(report.history.undo_kept, 2);
        assert_eq!(report.history.size_cut, 1);
        assert_eq!(report.ignores_dropped, 12);
    }
}
