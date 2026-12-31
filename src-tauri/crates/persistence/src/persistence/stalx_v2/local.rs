//! Local updates and Recents renames copy survey members verbatim. Replacing
//! history can also remove ignored warnings for shots the file can no longer
//! restore. Files with unknown features keep their original history and body.

use serde_json::value::RawValue;

use super::decode::{sniff_detail, Sniffed, INCOMPLETE_IS_TRUNCATED};
use super::encode::{
    check_file_size, check_rewrite_counts, write_history, write_local, write_speleodb, Display,
};
use super::error::{DecodeError, EncodeError};
use super::scan::{members, Member, MAX_SMALL_MEMBERS};
use super::summary::SUMMARY_KEYS;
use super::types::Extras;
use super::write::{quoted, Output};
use super::{KNOWN_FEATURES, VERSION};

/// Rewrite the `speleodb`, `local` and `history` members of `original` (the
/// bytes of the last saved version 2 file) from `extras`, copying every
/// other member verbatim except for the summary link and unreachable ignores.
pub fn rewrite_local(original: &[u8], extras: &Extras) -> Result<Vec<u8>, EncodeError> {
    rewrite_local_with(
        original,
        extras,
        false,
        extras.read_only.is_some() || extras.local.keep_legacy_display,
    )
}

/// [`rewrite_local`] that also copies the `history` member verbatim instead
/// of writing `extras.history`: for a file whose history this build did not
/// load (unreadable entries, a newer history format, a read-only file), so a
/// per-machine change never erases what a later or newer build can still
/// undo (review findings C-file-format-3, J-docs-tests-truth-2).
pub fn rewrite_local_keeping_history(
    original: &[u8],
    extras: &Extras,
) -> Result<Vec<u8>, EncodeError> {
    rewrite_local_with(
        original,
        extras,
        true,
        extras.read_only.is_some() || extras.local.keep_legacy_display,
    )
}

/// A downloaded copy must never inherit the uploader's local preferences.
pub fn rewrite_download(
    original: &[u8],
    extras: &Extras,
    keep_history: bool,
) -> Result<Vec<u8>, EncodeError> {
    rewrite_local_with(original, extras, keep_history, false)
}

/// Keep the original display object until it is safe to remove.
pub(super) fn legacy_display<'a>(top: &[Member<'a>]) -> Option<&'a [u8]> {
    let local = members(find(top, "local")?.get(), MAX_SMALL_MEMBERS).ok()?;
    Some(find(&local, "display")?.get().as_bytes())
}

fn rewrite_local_with(
    original: &[u8],
    extras: &Extras,
    keep_history: bool,
    keep_display: bool,
) -> Result<Vec<u8>, EncodeError> {
    rewrite_local_with_cap(
        original,
        extras,
        keep_history,
        keep_display,
        super::MAX_V2_FILE_BYTES as usize,
    )
}

pub(super) const END: &[u8] = b"\"end\":true}\n";

/// Reserve space for the unchanged parts of a rewrite. Report overflow
/// against the full file cap even when writing a single cached slice.
pub(super) fn write_part(
    out: &mut Vec<u8>,
    fixed_len: usize,
    byte_cap: usize,
    write: impl FnOnce(&mut Output<'_>) -> Result<(), EncodeError>,
) -> Result<(), EncodeError> {
    check_file_size(out.len().saturating_add(fixed_len), byte_cap)?;
    write(&mut Output::new(out, byte_cap.saturating_sub(fixed_len))).map_err(|error| match error {
        EncodeError::TooLarge { size, .. } => EncodeError::TooLarge {
            size: size.saturating_add(fixed_len),
            cap: byte_cap,
        },
        other => other,
    })
}

pub(super) fn rewrite_local_with_cap(
    original: &[u8],
    extras: &Extras,
    keep_history: bool,
    keep_display: bool,
    byte_cap: usize,
) -> Result<Vec<u8>, EncodeError> {
    let text = complete_v2(original)?;
    let top = top_members(text)?;
    check_rewrite_counts(extras, keep_history)?;
    let mut out = Vec::with_capacity((original.len() + 1024).min(byte_cap));
    write_header(
        &mut Output::new(&mut out, byte_cap),
        &top,
        |key, raw, out| {
            if key == "summary" {
                let id = extras.speleodb.as_ref().map(|l| l.project_id.as_str());
                write_replaced_keys(out, raw, Some(&SUMMARY_KEYS), &[("speleodb", id)])
            } else {
                out.extend_from_slice(raw.get().as_bytes())
            }
        },
    )?;
    let ignores = if !keep_history
        && extras.read_only.is_none()
        && find(&top, "history").is_some()
        && find(&top, "ignored_warnings").is_some()
    {
        // The live project may have unsaved edits. Only the saved survey and
        // the replacement history decide which warnings can still recur.
        let options = super::DecodeOptions::default();
        let saved = super::decode(original, &options).map_err(EncodeError::Original)?;
        let (kept, dropped) = super::encode::canonical_ignores(
            &saved.project,
            &saved.extras.ignored_warnings,
            &[&extras.history.undo, &extras.history.redo],
        );
        if dropped > 0 && saved.read_only().is_none() {
            let mut rows = Vec::new();
            super::encode::write_ignores(&mut Output::new(&mut rows, byte_cap), &kept, &options)?;
            Some(rows)
        } else {
            None
        }
    } else {
        None
    };
    let mut body = Output::counting(usize::MAX);
    write_body(&mut body, &top, keep_history, ignores.as_deref())?;
    let fixed_len = body.len() + END.len();
    // Downloads may carry a fallback from this machine, never the uploader's.
    let display = if keep_display {
        legacy_display(&top).map(Display::Raw)
    } else {
        extras
            .local
            .keep_legacy_display
            .then_some(Display::Settings)
    };
    write_part(&mut out, fixed_len, byte_cap, |writer| {
        if let Some(link) = &extras.speleodb {
            write_speleodb(writer, link, &extras.preserved.speleodb)?;
        }
        write_local(writer, &extras.local, display)?;
        Ok(())
    })?;
    write_part(&mut out, END.len(), byte_cap, |writer| {
        write_body(writer, &top, keep_history, ignores.as_deref())?;
        if !keep_history {
            write_history(writer, &extras.history.undo, &extras.history.redo)?;
        }
        Ok(())
    })?;
    out.extend_from_slice(END);
    check_file_size(out.len(), byte_cap)?;
    Ok(out)
}

/// Rename a closed version 2 file: `project.name` and `summary.name` become
/// `name`, every other member is copied verbatim (Recents rename, plan 6.5).
/// Refused when the file requires a feature this build does not know.
pub fn rename_project(original: &[u8], name: &str) -> Result<Vec<u8>, EncodeError> {
    rename_project_with_cap(original, name, super::MAX_V2_FILE_BYTES as usize)
}

pub(super) fn rename_project_with_cap(
    original: &[u8],
    name: &str,
    byte_cap: usize,
) -> Result<Vec<u8>, EncodeError> {
    let text = complete_v2(original)?;
    let top = top_members(text)?;
    if let Some((_, raw)) = top.iter().find(|(k, _)| k == "requires") {
        // Strict and capped: a malformed or oversized list or feature slug must
        // not allocate unbounded strings or read as "requires nothing"
        // (ROBUST-07 / H4).
        let requires =
            super::probe::capped_feature_names(raw.get(), super::CountLimits::default().preserved)
                .map_err(|message| {
                    EncodeError::Original(DecodeError::BadValue {
                        at: "the requires member".to_string(),
                        message,
                    })
                })?;
        if let Some(unknown) = requires
            .into_iter()
            .find(|f| !KNOWN_FEATURES.contains(&f.as_str()))
        {
            return Err(EncodeError::UnknownFeature { name: unknown });
        }
    }
    if find(&top, "project").is_none() {
        return Err(EncodeError::Original(DecodeError::Missing {
            at: "the file".to_string(),
            field: "project".to_string(),
        }));
    }
    let mut out = Vec::with_capacity((original.len() + 256).min(byte_cap));
    let mut writer = Output::new(&mut out, byte_cap);
    write_header(&mut writer, &top, |key, raw, out| match key {
        "summary" => write_replaced_keys(out, raw, Some(&SUMMARY_KEYS), &[("name", Some(name))]),
        "project" => write_replaced_keys(out, raw, None, &[("name", Some(name))]),
        _ => out.extend_from_slice(raw.get().as_bytes()),
    })?;
    for key in ["speleodb", "local"] {
        copy(&mut writer, &top, key)?;
    }
    let mut body = Output::counting(usize::MAX);
    write_body(&mut body, &top, true, None)?;
    check_file_size(writer.len() + body.len() + END.len(), byte_cap)?;
    write_body(&mut writer, &top, true, None)?;
    writer.extend_from_slice(END)?;
    Ok(out)
}

/// The text of `original` when it is a complete version 2 file.
pub(super) fn complete_v2(original: &[u8]) -> Result<&str, EncodeError> {
    match sniff_detail(original) {
        Sniffed::V2(Some(VERSION)) => {}
        Sniffed::V2(Some(found)) if found > VERSION => {
            return Err(EncodeError::Original(DecodeError::NewerVersion {
                found,
                supported: VERSION,
            }))
        }
        Sniffed::V2(Some(found)) => {
            return Err(EncodeError::Original(DecodeError::UnsupportedVersion {
                found: found.to_string(),
            }))
        }
        Sniffed::InvalidVersion(found) => {
            return Err(EncodeError::Original(DecodeError::UnsupportedVersion {
                found,
            }))
        }
        Sniffed::Legacy => return Err(EncodeError::Original(DecodeError::Legacy)),
        Sniffed::ByteOrderMark => return Err(EncodeError::Original(DecodeError::ByteOrderMark)),
        Sniffed::V2(None) => {
            return Err(EncodeError::Original(DecodeError::Truncated {
                line: 1,
                column: 1,
            }))
        }
        Sniffed::Incomplete(matched) if matched >= INCOMPLETE_IS_TRUNCATED => {
            return Err(EncodeError::Original(DecodeError::Truncated {
                line: 1,
                column: 1,
            }))
        }
        Sniffed::Incomplete(_) | Sniffed::NotStalx => {
            return Err(EncodeError::Original(DecodeError::NotStalx))
        }
    }
    std::str::from_utf8(original).map_err(|_| {
        EncodeError::Original(DecodeError::BadValue {
            at: "the file".to_string(),
            message: "not UTF-8 text".to_string(),
        })
    })
}

pub(super) fn top_members(text: &str) -> Result<Vec<Member<'_>>, EncodeError> {
    let top = members(text, MAX_SMALL_MEMBERS)
        .map_err(|e| EncodeError::Original(e.into_decode("the file", text, text)))?;
    if find(&top, "end").is_none_or(|raw| raw.get() != "true") {
        return Err(EncodeError::Original(DecodeError::MissingEnd));
    }
    if top.last().is_some_and(|(key, _)| key != "end") {
        return Err(EncodeError::Original(DecodeError::BadValue {
            at: "the file".to_string(),
            message: "end must be the final member".to_string(),
        }));
    }
    // Never promote a header member placed after survey data.
    let mut seen_body = false;
    for (key, _) in &top {
        let k = key.as_ref();
        if is_body(k) {
            seen_body = true;
        } else if seen_body && HEADER_KEYS.contains(&k) {
            return Err(EncodeError::Original(DecodeError::BadValue {
                at: "the file".to_string(),
                message: format!("header member \"{k}\" must appear before survey body members"),
            }));
        }
    }
    Ok(top)
}

fn find<'a>(top: &[Member<'a>], key: &str) -> Option<&'a RawValue> {
    top.iter().find(|(k, _)| k == key).map(|(_, v)| *v)
}

/// `"key":<raw>,\n` when the original has the member.
fn copy(out: &mut Output<'_>, top: &[Member<'_>], key: &str) -> Result<(), EncodeError> {
    if let Some(raw) = find(top, key) {
        quoted(out, key)?;
        out.push(b':')?;
        out.extend_from_slice(raw.get().as_bytes())?;
        out.extend_from_slice(b",\n")?;
    }
    Ok(())
}

/// The first line through `counters`, each member through `edit`.
fn write_header(
    out: &mut Output<'_>,
    top: &[Member<'_>],
    mut edit: impl FnMut(&str, &RawValue, &mut Output<'_>) -> Result<(), EncodeError>,
) -> Result<(), EncodeError> {
    let solver = find(top, "solver").ok_or_else(|| {
        EncodeError::Original(DecodeError::Missing {
            at: "the file".to_string(),
            field: "solver".to_string(),
        })
    })?;
    out.extend_from_slice(super::PREFIX.as_bytes())?;
    super::write::small(out, VERSION)?;
    out.extend_from_slice(b",\"solver\":")?;
    out.extend_from_slice(solver.get().as_bytes())?;
    if let Some(raw) = find(top, "requires") {
        out.extend_from_slice(b",\"requires\":")?;
        out.extend_from_slice(raw.get().as_bytes())?;
    }
    out.extend_from_slice(b",\n")?;
    for key in [
        "conventions",
        "generator",
        "summary",
        "project",
        "settings",
        "counters",
    ] {
        if let Some(raw) = find(top, key) {
            if key == "summary" && !raw.get().starts_with('{') {
                // A summary that is not an object holds nothing (the decoder
                // keeps nothing of it) and cannot have keys replaced: it is
                // left out, and a reader that wants one decodes the body
                // (review finding C-file-format-5).
                continue;
            }
            quoted(out, key)?;
            out.push(b':')?;
            edit(key, raw, out)?;
            out.extend_from_slice(b",\n")?;
        }
    }
    Ok(())
}

pub(super) const HEADER_KEYS: [&str; 12] = [
    "format",
    "version",
    "solver",
    "requires",
    "conventions",
    "generator",
    "summary",
    "project",
    "settings",
    "counters",
    "speleodb",
    "local",
];

pub(super) const BODY_KEYS: [&str; 9] = [
    "sections",
    "stations",
    "credits",
    "lines",
    "datums",
    "placements",
    "closures",
    "ignored_warnings",
    "imports",
];

pub(super) const KNOWN_TOP_KEYS: [&str; 23] = [
    "format",
    "version",
    "solver",
    "requires",
    "conventions",
    "generator",
    "summary",
    "project",
    "settings",
    "counters",
    "speleodb",
    "local",
    "sections",
    "stations",
    "credits",
    "lines",
    "datums",
    "placements",
    "closures",
    "ignored_warnings",
    "imports",
    "history",
    "end",
];

pub(super) fn is_body(key: &str) -> bool {
    BODY_KEYS.contains(&key) || matches!(key, "history" | "end")
}

pub(super) const EMPTY_STATIONS: &[u8] = b"\"stations\":[\n],\n";

/// Both rewrite paths place unknown members on their original side of the
/// header boundary. Only known survey members are reordered.
pub(super) fn body_members<'a>(
    top: &'a [Member<'a>],
) -> impl Iterator<Item = Option<(&'a str, &'a RawValue)>> {
    let boundary = top
        .iter()
        .position(|(key, _)| is_body(key))
        .unwrap_or(top.len());
    let unknown = |(key, raw): &'a Member<'a>| {
        (!KNOWN_TOP_KEYS.contains(&key.as_ref())).then_some((key.as_ref(), *raw))
    };
    let records = BODY_KEYS
        .into_iter()
        .filter_map(|key| find(top, key).map(|raw| (key, raw)));
    let extensions = top[boundary..].iter().filter_map(unknown);
    // History is written separately, after extensions. Without a survey
    // member, insert a separator so body extensions stay in the body.
    let separator = records.clone().next().is_none() && extensions.clone().next().is_some();
    top[..boundary]
        .iter()
        .filter_map(unknown)
        .chain(records)
        .map(Some)
        .chain(separator.then_some(None))
        .chain(extensions.map(Some))
}

fn write_body(
    out: &mut Output<'_>,
    top: &[Member<'_>],
    keep_history: bool,
    ignores: Option<&[u8]>,
) -> Result<(), EncodeError> {
    let history = find(top, "history")
        .filter(|_| keep_history)
        .map(|raw| Some(("history", raw)));
    for member in body_members(top).chain(history) {
        let Some((key, raw)) = member else {
            out.extend_from_slice(EMPTY_STATIONS)?;
            continue;
        };
        if let Some(rows) = ignores.filter(|_| key == "ignored_warnings") {
            out.extend_from_slice(rows)?;
            continue;
        }
        quoted(out, key)?;
        out.push(b':')?;
        out.extend_from_slice(raw.get().as_bytes())?;
        out.extend_from_slice(b",\n")?;
    }
    Ok(())
}

/// The object `raw` with some keys' values replaced (`None` removes the key),
/// every other member verbatim: with `order`, its keys first in that order
/// and the others after in file order; else in file order. A key missing
/// from the original is added at its place in `order`, else at the end.
pub(super) fn replace_keys(
    out: &mut Vec<u8>,
    raw: &RawValue,
    order: Option<&[&str]>,
    replace: &[(&str, Option<&str>)],
) -> Result<(), EncodeError> {
    write_replaced_keys(&mut Output::new(out, usize::MAX), raw, order, replace)
}

fn write_replaced_keys(
    out: &mut Output<'_>,
    raw: &RawValue,
    order: Option<&[&str]>,
    replace: &[(&str, Option<&str>)],
) -> Result<(), EncodeError> {
    let pairs = members(raw.get(), MAX_SMALL_MEMBERS).map_err(|e| {
        EncodeError::Original(e.into_decode("a header member", raw.get(), raw.get()))
    })?;
    let mut ordered: Vec<(&str, Option<&RawValue>)> = Vec::new();
    if let Some(order) = order {
        for &key in order {
            ordered.push((key, pairs.iter().find(|(k, _)| k == key).map(|(_, v)| *v)));
        }
        for (key, value) in &pairs {
            if !order.contains(&key.as_ref()) {
                ordered.push((key.as_ref(), Some(*value)));
            }
        }
    } else {
        for (key, value) in &pairs {
            ordered.push((key.as_ref(), Some(*value)));
        }
        for (key, _) in replace {
            if !pairs.iter().any(|(k, _)| k == key) {
                ordered.push((key, None));
            }
        }
    }
    out.push(b'{')?;
    let mut first = true;
    for (key, value) in ordered {
        let replacement = replace.iter().find(|(k, _)| *k == key).map(|(_, v)| *v);
        match (replacement, value) {
            (Some(Some(new)), _) => {
                if !first {
                    out.push(b',')?;
                }
                first = false;
                quoted(out, key)?;
                out.push(b':')?;
                quoted(out, new)?;
            }
            (Some(None), _) | (None, None) => {}
            (None, Some(v)) => {
                if !first {
                    out.push(b',')?;
                }
                first = false;
                quoted(out, key)?;
                out.push(b':')?;
                out.extend_from_slice(v.get().as_bytes())?;
            }
        }
    }
    out.push(b'}')?;
    Ok(())
}
