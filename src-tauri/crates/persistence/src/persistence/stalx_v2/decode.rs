//! The reader: bytes to a [`Decoded`] project.
//!
//! Order of checks: size, byte order mark, the sniff (legacy SQLite, version 2,
//! or neither) and the major version (before the body is parsed, since a newer
//! body may not parse at all), then the top-level members one by one, then the
//! model is assembled exactly as written and `Project::validate` runs. Load
//! never mutates the model: no heals, no re-minting, no re-sorting of
//! semantic lists.

use std::collections::{BTreeSet, HashSet};
use std::fmt;
use std::sync::Arc;

use serde::de::{Deserializer as _, MapAccess, Visitor};
use serde_json::value::RawValue;

use crate::models::survey::{
    Counters, Line, LoopClosure, Placement, Project, ProjectSettings, Station, Violation, ZeroDatum,
};
use crate::models::{Section, SurveyCredit};

use super::canon::{canonical_checked, CanonError};
use super::decode_meta::{
    preserve, read_closure, read_conventions, read_counters, read_datum, read_history, read_ignore,
    read_imports, read_local, read_placement, read_project, read_section, read_settings,
    read_speleodb, read_strings, records, typed, ProjectMeta, RawCounters,
};
use super::decode_records::{CreditsSeed, Ctx, LineBuild, LinesSeed, Loc, StationsSeed};
use super::error::DecodeError;
use super::local::{HEADER_KEYS, KNOWN_TOP_KEYS as KNOWN_TOP};
use super::probe::MAX_FEATURE_NAME_BYTES;
use super::salvage::{self, SalvageReport};
use super::scan::{json_error, members, Key, ScanError, MAX_SMALL_MEMBERS};
use super::summary::SUMMARY_KEYS;
use super::types::{
    DecodeNote, DecodeOptions, Decoded, Earlier, Extras, IgnoredWarning, Limit, RawJson, ReadOnly,
};
use super::upgrade;
use super::{ARCHIVED_STATIONS, KNOWN_FEATURES, MAX_INTEGER, SOLVER, SQLITE_MAGIC, VERSION};

/// Decode a version 2 file.
///
/// Unknown required features can change survey invariants, so failures
/// involving those invariants are reported as [`DecodeError::NewerFeatures`].
/// Legacy station aliases trigger an upgrade on a copy of the survey.
/// The original remains available until [`Decoded::upgrade`] is applied.
pub fn decode(bytes: &[u8], options: &DecodeOptions) -> Result<Decoded, DecodeError> {
    let doc = parse(bytes, options)?;
    let is_earlier = doc.earlier;
    let unknown_features = doc
        .extras
        .read_only
        .as_ref()
        .map(|r| r.unknown_features.clone())
        .unwrap_or_default();
    let (project, extras, notes) = doc.assemble(None).map_err(|err| {
        if !unknown_features.is_empty() && matches!(err, DecodeError::DuplicateStation { .. }) {
            DecodeError::NewerFeatures {
                features: unknown_features,
                violations: Vec::new(),
            }
        } else {
            err
        }
    })?;
    options.in_time()?;
    let earlier = if is_earlier {
        let damaged: Vec<_> = project
            .validate()
            .into_iter()
            .filter(|v| !upgrade::settles(v))
            .collect();
        if !damaged.is_empty() {
            return Err(refusal(&extras, damaged));
        }
        options.in_time()?;
        let mut upgraded = project.clone();
        let report = upgrade::run(&mut upgraded, &|| options.in_time())?;
        Some(Earlier {
            project: upgraded,
            report,
        })
    } else {
        None
    };
    options.in_time()?;
    let violations = earlier.as_ref().map_or(&project, |e| &e.project).validate();
    if !violations.is_empty() {
        return Err(refusal(&extras, violations));
    }
    Ok(Decoded {
        project,
        extras,
        notes,
        earlier,
    })
}

/// The refusal of a file whose model breaks `violations`: "damaged", or
/// "made with a newer Stalagmight" when it requires features this build
/// does not know (they may be what relaxes the rule).
fn refusal(extras: &Extras, violations: Vec<Violation>) -> DecodeError {
    let features = extras
        .read_only
        .as_ref()
        .map(|r| r.unknown_features.clone())
        .unwrap_or_default();
    if features.is_empty() {
        DecodeError::Invalid { violations }
    } else {
        DecodeError::NewerFeatures {
            features,
            violations,
        }
    }
}

/// Best-effort repair of a file that parses but breaks the model invariants
/// (plan 6.6): the repaired project (in memory only; the caller saves it to a
/// copy) and a report of every repair. `None` when the file does not parse or
/// the repairs do not converge.
pub fn decode_salvage(bytes: &[u8]) -> (Option<Project>, SalvageReport) {
    salvage::run(bytes)
}

/// What the sniff found in the first bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Sniffed {
    Legacy,
    ByteOrderMark,
    /// The version 2 prefix, with the version token when the bytes reach it.
    V2(Option<String>),
    /// Too short to tell: a prefix of the version 2 prefix, with how many of
    /// its tokens are complete.
    Incomplete(usize),
    NotStalx,
}

/// Sniff the first bytes. The version 2 prefix is `{"format":"stalx",
/// "version":`; insignificant whitespace between its tokens is tolerated (a
/// pretty-printed file), a byte order mark is not.
pub(super) fn sniff_detail(bytes: &[u8]) -> Sniffed {
    if bytes.starts_with(SQLITE_MAGIC) {
        return Sniffed::Legacy;
    }
    if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        return Sniffed::ByteOrderMark;
    }
    let mut i = 0;
    let ws = |i: &mut usize| {
        while bytes
            .get(*i)
            .is_some_and(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r'))
        {
            *i += 1;
        }
    };
    let tokens = [
        &b"{"[..],
        b"\"format\"",
        b":",
        b"\"stalx\"",
        b",",
        b"\"version\"",
        b":",
    ];
    for (matched, token) in tokens.into_iter().enumerate() {
        ws(&mut i);
        let rest = bytes.get(i..).unwrap_or_default();
        if rest.len() < token.len() {
            return if token.starts_with(rest) {
                Sniffed::Incomplete(matched)
            } else {
                Sniffed::NotStalx
            };
        }
        if !rest.starts_with(token) {
            return Sniffed::NotStalx;
        }
        i += token.len();
    }
    ws(&mut i);
    let start = i;
    // Cap numeric version token scan to 32 bytes (DOS-09).
    while i - start < 32
        && bytes
            .get(i)
            .is_some_and(|b| b.is_ascii_digit() || matches!(b, b'-' | b'+' | b'.' | b'e' | b'E'))
    {
        i += 1;
    }
    if i == start {
        // Not a number (a string, `null`...): a version this build never
        // wrote, unless the bytes end before the token does.
        while i - start < 32
            && bytes
                .get(i)
                .is_some_and(|b| !matches!(b, b',' | b'}' | b' ' | b'\t' | b'\n' | b'\r'))
        {
            i += 1;
        }
    }
    if i == start || i == bytes.len() {
        // No token yet, or it may continue past the bytes we have.
        return Sniffed::V2(None);
    }
    Sniffed::V2(Some(String::from_utf8_lossy(&bytes[start..i]).into_owned()))
}

/// How many prefix tokens (`{`, `"format"`, `:`, `"stalx"`) make a too-short
/// file a truncated version 2 file rather than something else.
pub(super) const INCOMPLETE_IS_TRUNCATED: usize = 4;

/// The checks before the body is parsed: size, BOM, sniff, major version.
fn preflight(bytes: &[u8], options: &DecodeOptions) -> Result<(), DecodeError> {
    let size = bytes.len() as u64;
    if size > options.max_file_bytes {
        return Err(DecodeError::TooLarge {
            size,
            max: options.max_file_bytes,
        });
    }
    match sniff_detail(bytes) {
        Sniffed::Legacy => Err(DecodeError::Legacy),
        Sniffed::ByteOrderMark => Err(DecodeError::ByteOrderMark),
        // Cut after `"stalx"`: a torn version 2 file, not some other file.
        Sniffed::Incomplete(matched) if matched >= INCOMPLETE_IS_TRUNCATED => {
            Err(DecodeError::Truncated { line: 1, column: 1 })
        }
        Sniffed::NotStalx | Sniffed::Incomplete(_) => Err(DecodeError::NotStalx),
        Sniffed::V2(None) => Err(DecodeError::Truncated { line: 1, column: 1 }),
        Sniffed::V2(Some(token)) => match token.parse::<u64>() {
            Ok(VERSION) => Ok(()),
            Ok(found) if found > VERSION => Err(DecodeError::NewerVersion {
                found,
                supported: VERSION,
            }),
            _ => Err(DecodeError::UnsupportedVersion { found: token }),
        },
    }
}

/// Everything a file holds, as read, before the model is assembled.
pub(super) struct RawDoc {
    pub(super) meta: ProjectMeta,
    pub(super) settings: ProjectSettings,
    pub(super) counters: RawCounters,
    pub(super) sections: Vec<Section>,
    pub(super) stations: Vec<Station>,
    pub(super) lines: Vec<Line>,
    pub(super) datums: Vec<ZeroDatum>,
    pub(super) placements: Vec<Placement>,
    pub(super) closures: Vec<LoopClosure>,
    pub(super) file_hashes: Vec<String>,
    pub(super) line_hashes: Vec<String>,
    pub(super) extras: Extras,
    pub(super) notes: Vec<DecodeNote>,
    /// Legacy station aliases require a load-time upgrade.
    pub(super) earlier: bool,
}

/// Parse every member in a single streaming pass over the top-level JSON
/// object (OPT-06), avoiding double-lexing of bulk `stations` and `lines`
/// arrays. Nothing is assembled or validated yet.
pub(super) fn parse(bytes: &[u8], options: &DecodeOptions) -> Result<RawDoc, DecodeError> {
    preflight(bytes, options)?;
    let whole = match std::str::from_utf8(bytes) {
        Ok(s) => s,
        Err(e) => {
            let before = &bytes[..e.valid_up_to()];
            let line = before.split(|&b| b == b'\n').count();
            let column = before.len()
                - before
                    .iter()
                    .rposition(|&b| b == b'\n')
                    .map_or(0, |i| i + 1)
                + 1;
            if e.error_len().is_none() {
                // The bytes end inside a character: a cut, not bad text.
                return Err(DecodeError::Truncated { line, column });
            }
            return Err(DecodeError::Syntax {
                at: "the file".to_string(),
                line,
                column,
                message: "the file is not UTF-8 text".to_string(),
            });
        }
    };

    const HEADER_KEY_COUNT: usize = HEADER_KEYS.len();

    struct TopState<'o, 'w> {
        whole: &'w str,
        options: &'o DecodeOptions,
        ctx: Ctx<'o>,
        notes: Vec<DecodeNote>,
        extras: Extras,
        meta: Option<ProjectMeta>,
        settings: ProjectSettings,
        counters: RawCounters,
        sections: Vec<Section>,
        stations: Vec<Station>,
        credits: Vec<Arc<SurveyCredit>>,
        lines: Vec<LineBuild>,
        datums: Vec<ZeroDatum>,
        placements: Vec<Placement>,
        closures: Vec<LoopClosure>,
        file_hashes: Vec<String>,
        line_hashes: Vec<String>,
        solver: bool,
        conventions: bool,
        end: bool,
        seen_body: bool,
        seen_requires: bool,
        known_mask: u32,
        unknown_keys: BTreeSet<String>,
        member_count: usize,
        early_unknown_features: Vec<String>,
        invalid_format: bool,
    }

    impl TopState<'_, '_> {
        // Required features can change survey semantics, never the outer format.
        fn bad_format<E: serde::de::Error>(&mut self, at: &str, message: impl Into<String>) -> E {
            self.invalid_format = true;
            self.ctx.fail(DecodeError::BadValue {
                at: at.to_string(),
                message: message.into(),
            })
        }

        fn map_newer(&self, err: DecodeError) -> DecodeError {
            if self.invalid_format
                || !matches!(
                    err,
                    DecodeError::Conventions { .. }
                        | DecodeError::BadValue { .. }
                        | DecodeError::Missing { .. }
                        | DecodeError::DuplicateStation { .. }
                )
            {
                return err;
            }
            if !self.early_unknown_features.is_empty() {
                return DecodeError::NewerFeatures {
                    features: self.early_unknown_features.clone(),
                    violations: Vec::new(),
                };
            }
            // FC-4 / H3: if an error occurred before `"requires"` was visited
            // (e.g. a non-canonical header placing `conventions` before
            // `requires`), probe the header once on the cold error path.
            if !self.seen_requires {
                let probed = super::probe::probe_bytes(self.whole.as_bytes());
                let mut unknown = Vec::new();
                let mut seen = HashSet::new();
                for name in probed.requires {
                    if !KNOWN_FEATURES.contains(&name.as_str()) && seen.insert(name.clone()) {
                        unknown.push(name);
                    }
                }
                if !unknown.is_empty() {
                    return DecodeError::NewerFeatures {
                        features: unknown,
                        violations: Vec::new(),
                    };
                }
            }
            err
        }
    }

    struct TopVisitor<'s, 'o, 'w>(&'s mut TopState<'o, 'w>);

    impl<'de> Visitor<'de> for TopVisitor<'_, '_, 'de> {
        type Value = ();

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a stalx project object")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            let st = self.0;
            let whole = st.whole;
            while let Some(key) = map.next_key::<Key<'de>>()? {
                // M9: reset location context before each top-level member so
                // syntax errors never blame a previously visited member.
                st.ctx.loc = Loc::Member("file");
                st.ctx.field = "";
                let key = key.0;
                if st.end {
                    return Err(st.bad_format("the file", "end must be the final member"));
                }
                if st.member_count >= MAX_SMALL_MEMBERS {
                    return Err(st.ctx.fail(DecodeError::TooComplex {
                        limit: Limit::Preserved,
                        max: MAX_SMALL_MEMBERS,
                    }));
                }
                let index = st.member_count;
                st.member_count += 1;

                if let Some(ki) = KNOWN_TOP.iter().position(|&k| k == key.as_ref()) {
                    let bit = 1u32 << ki;
                    if st.known_mask & bit != 0 {
                        return Err(st.ctx.fail(DecodeError::DuplicateKey {
                            at: "the file".to_string(),
                            key: key.into_owned(),
                        }));
                    }
                    st.known_mask |= bit;
                    if ki >= HEADER_KEY_COUNT {
                        st.seen_body = true;
                    } else if st.seen_body {
                        return Err(st.bad_format(
                            "the file",
                            format!(
                                "header member {:?} must appear before survey body members",
                                key.as_ref()
                            ),
                        ));
                    }
                } else if !st.unknown_keys.insert(key.clone().into_owned()) {
                    return Err(st.ctx.fail(DecodeError::DuplicateKey {
                        at: "the file".to_string(),
                        key: key.into_owned(),
                    }));
                }

                let at = |what: &str| format!("the {what} member");
                let simple = |e: serde_json::Error, what: &str, text: &str| {
                    json_error(e, &at(what), whole, text)
                };

                match key.as_ref() {
                    "format" | "version" => {
                        let _: &'de RawValue = map.next_value()?;
                        if index > 1 {
                            return Err(st.ctx.fail(DecodeError::DuplicateKey {
                                at: "the file".to_string(),
                                key: key.into_owned(),
                            }));
                        }
                    }
                    "solver" => {
                        let raw: &'de RawValue = map.next_value()?;
                        let text = raw.get();
                        let found: u64 = match serde_json::from_str(text) {
                            Ok(v) => v,
                            Err(e) => return Err(st.ctx.fail(simple(e, "solver", text))),
                        };
                        if found > MAX_INTEGER {
                            return Err(st.bad_format(
                                "the solver member",
                                format!("solver exceeds {MAX_INTEGER}"),
                            ));
                        }
                        if found != SOLVER {
                            st.notes.push(DecodeNote::OtherSolver { found });
                        }
                        st.solver = true;
                    }
                    "requires" => {
                        let raw: &'de RawValue = map.next_value()?;
                        st.seen_requires = true;
                        match read_strings(raw, "requires", Limit::Preserved, &mut st.ctx, whole) {
                            Ok(list) => {
                                if list.iter().any(|name| name.len() > MAX_FEATURE_NAME_BYTES) {
                                    return Err(st.bad_format(
                                        "the requires member",
                                        format!(
                                            "feature name exceeds {MAX_FEATURE_NAME_BYTES} bytes"
                                        ),
                                    ));
                                }
                                let mut seen = HashSet::new();
                                for name in &list {
                                    if name == ARCHIVED_STATIONS {
                                        st.ctx.has_archived_stations_feature = true;
                                    } else if !KNOWN_FEATURES.contains(&name.as_str())
                                        && seen.insert(name)
                                    {
                                        st.early_unknown_features.push(name.clone());
                                    }
                                }
                                st.extras.requires = list;
                            }
                            Err(e) => return Err(st.ctx.fail(e)),
                        }
                    }
                    "conventions" => {
                        let raw: &'de RawValue = map.next_value()?;
                        if let Err(e) = read_conventions(raw, whole) {
                            return Err(st.ctx.fail(e));
                        }
                        st.conventions = true;
                    }
                    "generator" => {
                        let raw: &'de RawValue = map.next_value()?;
                        let text = raw.get();
                        st.extras.generator = match serde_json::from_str(text) {
                            Ok(v) => v,
                            Err(e) => return Err(st.ctx.fail(simple(e, "generator", text))),
                        };
                    }
                    "summary" => {
                        let raw: &'de RawValue = map.next_value()?;
                        let text = raw.get();
                        match members(text, MAX_SMALL_MEMBERS) {
                            Ok(pairs) => {
                                let rest = pairs
                                    .into_iter()
                                    .filter(|(k, _)| !SUMMARY_KEYS.contains(&k.as_ref()))
                                    .collect();
                                match preserve(rest, &at("summary"), &mut st.ctx) {
                                    Ok(p) => st.extras.preserved.summary = p,
                                    Err(e) => return Err(st.ctx.fail(e)),
                                }
                            }
                            Err(ScanError::DuplicateKey(dup)) => {
                                return Err(st.ctx.fail(DecodeError::DuplicateKey {
                                    at: at("summary"),
                                    key: dup,
                                }));
                            }
                            Err(ScanError::TooMany(max)) => {
                                return Err(st.ctx.fail(DecodeError::TooComplex {
                                    limit: Limit::Preserved,
                                    max,
                                }));
                            }
                            Err(ScanError::Json(_)) => {}
                        }
                    }
                    "project" => {
                        let raw: &'de RawValue = map.next_value()?;
                        match read_project(raw, whole, &mut st.ctx) {
                            Ok((read, preserved)) => {
                                st.meta = Some(read);
                                st.extras.preserved.project = preserved;
                            }
                            Err(e) => return Err(st.ctx.fail(e)),
                        }
                    }
                    "settings" => {
                        let raw: &'de RawValue = map.next_value()?;
                        match read_settings(raw, whole, &mut st.ctx) {
                            Ok(read) => {
                                st.settings = read.settings;
                                st.extras.preserved.settings = read.preserved;
                                st.extras.preserved.validation = read.validation;
                            }
                            Err(e) => return Err(st.ctx.fail(e)),
                        }
                    }
                    "counters" => {
                        let raw: &'de RawValue = map.next_value()?;
                        match read_counters(raw, whole, &mut st.ctx) {
                            Ok(c) => st.counters = c,
                            Err(e) => return Err(st.ctx.fail(e)),
                        }
                    }
                    "speleodb" => {
                        let raw: &'de RawValue = map.next_value()?;
                        match read_speleodb(raw, whole, &mut st.ctx) {
                            Ok((link, preserved)) => {
                                st.extras.speleodb = Some(link);
                                st.extras.preserved.speleodb = preserved;
                            }
                            Err(e) => return Err(st.ctx.fail(e)),
                        }
                    }
                    "local" => {
                        let raw: &'de RawValue = map.next_value()?;
                        let (local, dropped) = read_local(raw, &st.options.limits);
                        st.extras.local = local;
                        st.notes.extend(dropped);
                    }
                    "sections" => {
                        let raw: &'de RawValue = map.next_value()?;
                        let list =
                            match records(raw, "sections", Limit::Sections, &mut st.ctx, whole) {
                                Ok(l) => l,
                                Err(e) => return Err(st.ctx.fail(e)),
                            };
                        st.sections.reserve(list.len());
                        for (i, record) in list.into_iter().enumerate() {
                            match read_section(record, format!("sections[{i}]"), whole, &mut st.ctx)
                            {
                                Ok(v) => st.sections.push(v),
                                Err(e) => return Err(st.ctx.fail(e)),
                            }
                        }
                    }
                    "stations" => {
                        // Stream directly on the first pass (no RawValue pre-lex)!
                        st.ctx.loc = Loc::Member("stations");
                        st.ctx.field = "";
                        map.next_value_seed(StationsSeed {
                            ctx: &mut st.ctx,
                            out: &mut st.stations,
                        })?;
                        st.ctx.loc = Loc::Member("file");
                        st.ctx.field = "";
                        if let Err(e) = st.options.in_time() {
                            return Err(st.ctx.fail(e));
                        }
                    }
                    "credits" => {
                        st.ctx.loc = Loc::Member("credits");
                        map.next_value_seed(CreditsSeed {
                            ctx: &mut st.ctx,
                            out: &mut st.credits,
                        })?;
                        if let Err(e) = st.options.in_time() {
                            return Err(st.ctx.fail(e));
                        }
                    }
                    "lines" => {
                        // Stream directly on the first pass (no RawValue pre-lex)!
                        st.ctx.loc = Loc::Member("lines");
                        st.ctx.field = "";
                        map.next_value_seed(LinesSeed {
                            ctx: &mut st.ctx,
                            out: &mut st.lines,
                        })?;
                        st.ctx.loc = Loc::Member("file");
                        st.ctx.field = "";
                        if let Err(e) = st.options.in_time() {
                            return Err(st.ctx.fail(e));
                        }
                    }
                    "datums" => {
                        let raw: &'de RawValue = map.next_value()?;
                        let list = match records(raw, "datums", Limit::Datums, &mut st.ctx, whole) {
                            Ok(l) => l,
                            Err(e) => return Err(st.ctx.fail(e)),
                        };
                        st.datums.reserve(list.len());
                        for (i, record) in list.into_iter().enumerate() {
                            match read_datum(record, format!("datums[{i}]"), whole, &mut st.ctx) {
                                Ok(v) => st.datums.push(v),
                                Err(e) => return Err(st.ctx.fail(e)),
                            }
                        }
                    }
                    "placements" => {
                        let raw: &'de RawValue = map.next_value()?;
                        let list =
                            match records(raw, "placements", Limit::Placements, &mut st.ctx, whole)
                            {
                                Ok(l) => l,
                                Err(e) => return Err(st.ctx.fail(e)),
                            };
                        st.placements.reserve(list.len());
                        for (i, record) in list.into_iter().enumerate() {
                            match read_placement(
                                record,
                                format!("placements[{i}]"),
                                whole,
                                &mut st.ctx,
                            ) {
                                Ok(v) => st.placements.push(v),
                                Err(e) => return Err(st.ctx.fail(e)),
                            }
                        }
                    }
                    "closures" => {
                        let raw: &'de RawValue = map.next_value()?;
                        let list =
                            match records(raw, "closures", Limit::Closures, &mut st.ctx, whole) {
                                Ok(l) => l,
                                Err(e) => return Err(st.ctx.fail(e)),
                            };
                        st.closures.reserve(list.len());
                        for (i, record) in list.into_iter().enumerate() {
                            match read_closure(record, format!("closures[{i}]"), whole, &mut st.ctx)
                            {
                                Ok(v) => st.closures.push(v),
                                Err(e) => return Err(st.ctx.fail(e)),
                            }
                        }
                    }
                    "ignored_warnings" => {
                        let raw: &'de RawValue = map.next_value()?;
                        let list = match records(
                            raw,
                            "ignored_warnings",
                            Limit::IgnoredWarnings,
                            &mut st.ctx,
                            whole,
                        ) {
                            Ok(l) => l,
                            Err(e) => return Err(st.ctx.fail(e)),
                        };
                        st.extras.ignored_warnings.reserve(list.len());
                        for (i, record) in list.into_iter().enumerate() {
                            match read_ignore(
                                record,
                                format!("ignored_warnings[{i}]"),
                                whole,
                                &mut st.ctx,
                            ) {
                                Ok(v) => st.extras.ignored_warnings.push(v),
                                Err(e) => return Err(st.ctx.fail(e)),
                            }
                        }
                    }
                    "imports" => {
                        let raw: &'de RawValue = map.next_value()?;
                        match read_imports(raw, whole, &mut st.ctx) {
                            Ok((fh, lh)) => {
                                st.file_hashes = fh;
                                st.line_hashes = lh;
                            }
                            Err(e) => return Err(st.ctx.fail(e)),
                        }
                    }
                    "history" => {
                        let raw: &'de RawValue = map.next_value()?;
                        match read_history(raw, &st.options.limits) {
                            Ok(history) => st.extras.history = history,
                            Err(reason) => {
                                tracing::warn!(
                                    reason = %reason,
                                    "Dropped an unreadable undo history from a .stalx file"
                                );
                                st.notes.push(DecodeNote::HistoryDropped { reason });
                            }
                        }
                    }
                    "end" => {
                        let raw: &'de RawValue = map.next_value()?;
                        let text = raw.get();
                        st.end = match serde_json::from_str::<bool>(text) {
                            Ok(v) => v,
                            Err(e) => return Err(st.ctx.fail(simple(e, "end", text))),
                        };
                        if !st.end {
                            return Err(st.ctx.fail(DecodeError::MissingEnd));
                        }
                    }
                    _ => {
                        let raw: &'de RawValue = map.next_value()?;
                        if let Err(e) = st.ctx.count_typed(Limit::Preserved, 1) {
                            return Err(st.ctx.fail(e));
                        }
                        let canonical = match canonical_checked(raw.get()) {
                            Ok(c) => c,
                            Err(CanonError::TooDeep) => {
                                return Err(st.ctx.fail(DecodeError::TooDeep {
                                    at: format!("the member {key:?}"),
                                }));
                            }
                            Err(CanonError::Invalid(message)) => {
                                return Err(st.ctx.fail(DecodeError::BadValue {
                                    at: format!("the member {key:?}"),
                                    message,
                                }));
                            }
                        };
                        let members = if st.seen_body {
                            &mut st.extras.preserved.top_body
                        } else {
                            &mut st.extras.preserved.top_header
                        };
                        members.push((key.into_owned(), RawJson::from_canonical(canonical)));
                    }
                }
            }
            Ok(())
        }
    }

    let mut state = TopState {
        whole,
        options,
        ctx: Ctx::new(&options.limits, options.max_file_bytes),
        notes: Vec::new(),
        extras: Extras {
            generator: String::new(),
            ..Extras::default()
        },
        meta: None,
        settings: ProjectSettings::default(),
        counters: RawCounters::default(),
        sections: Vec::new(),
        stations: Vec::new(),
        credits: Vec::new(),
        lines: Vec::new(),
        datums: Vec::new(),
        placements: Vec::new(),
        closures: Vec::new(),
        file_hashes: Vec::new(),
        line_hashes: Vec::new(),
        solver: false,
        conventions: false,
        end: false,
        seen_body: false,
        seen_requires: false,
        known_mask: 0,
        unknown_keys: BTreeSet::new(),
        member_count: 0,
        early_unknown_features: Vec::new(),
        invalid_format: false,
    };

    let mut de = serde_json::Deserializer::from_str(whole);
    let parse_res = de.deserialize_map(TopVisitor(&mut state));
    if let Err(e) = parse_res {
        let err = typed(e, &mut state.ctx, whole, whole);
        return Err(state.map_newer(err));
    }
    de.end()
        .map_err(|e| json_error(e, "the file", whole, whole))?;

    if !state.end {
        return Err(DecodeError::MissingEnd);
    }
    for (present, field) in [(state.solver, "solver"), (state.conventions, "conventions")] {
        if !present {
            return Err(state.map_newer(DecodeError::Missing {
                at: "the file".to_string(),
                field: field.to_string(),
            }));
        }
    }
    let meta = state.meta.take().ok_or_else(|| {
        state.map_newer(DecodeError::Missing {
            at: "the file".to_string(),
            field: "project".to_string(),
        })
    })?;

    let mut expanded_people = 0;
    let lines = std::mem::take(&mut state.lines)
        .into_iter()
        .map(|b| {
            b.finish(
                &state.credits,
                &mut expanded_people,
                options.limits.credit_people,
            )
        })
        .collect::<Result<_, _>>()
        .map_err(|e| state.map_newer(e))?;
    let earlier = state.ctx.seen_aliases;
    state.extras.requires.retain(|f| f != ARCHIVED_STATIONS);
    let unknown_features = std::mem::take(&mut state.early_unknown_features);
    if !unknown_features.is_empty() || state.ctx.unknown_total > 0 {
        state.extras.read_only = Some(ReadOnly {
            unknown_features,
            unknown_content: std::mem::take(&mut state.ctx.unknown),
            unknown_content_total: state.ctx.unknown_total,
        });
    }
    Ok(RawDoc {
        meta,
        settings: state.settings,
        counters: state.counters,
        sections: state.sections,
        stations: state.stations,
        lines,
        datums: state.datums,
        placements: state.placements,
        closures: state.closures,
        file_hashes: state.file_hashes,
        line_hashes: state.line_hashes,
        extras: state.extras,
        notes: state.notes,
        earlier,
    })
}

impl RawDoc {
    /// Assemble the model exactly as written. With `repairs` (salvage), a
    /// repeated station id keeps the first record and is reported; without,
    /// it refuses.
    pub(super) fn assemble(
        self,
        mut repairs: Option<&mut Vec<super::Repair>>,
    ) -> Result<(Project, Extras, Vec<DecodeNote>), DecodeError> {
        let Self {
            meta,
            settings,
            counters,
            sections,
            stations,
            lines,
            datums,
            placements,
            closures,
            file_hashes,
            line_hashes,
            mut extras,
            mut notes,
            earlier: _,
        } = self;
        let mut project = Project::new_at(meta.name, meta.location, meta.created);
        project.id = meta.id;
        project.modified_at = meta.modified;
        for station in stations {
            let id = station.id;
            match project.stations.entry(id) {
                std::collections::btree_map::Entry::Occupied(_) => match repairs.as_deref_mut() {
                    Some(list) => list.push(super::Repair::DroppedDuplicateStation { id }),
                    None => return Err(DecodeError::DuplicateStation { id }),
                },
                std::collections::btree_map::Entry::Vacant(slot) => {
                    slot.insert(station);
                }
            }
        }
        let target_lines = project.lines_mut();
        target_lines.reserve(lines.len());
        target_lines.extend(lines);
        project.assign_session_shot_ids();
        project.datums = datums;
        project.placements = placements;
        project.closures = closures;
        project.sections = sections;
        project.settings = settings;
        project.imported_file_hashes = file_hashes;
        project.imported_line_hashes = line_hashes;
        project.counters = counters_of(&project, &counters);

        let before = extras.ignored_warnings.len();
        extras.ignored_warnings = kept_ignores(
            &project,
            std::mem::take(&mut extras.ignored_warnings),
            &[
                extras.history.undo.as_slice(),
                extras.history.redo.as_slice(),
            ],
        );
        let dropped = before - extras.ignored_warnings.len();
        if dropped > 0 {
            notes.push(DecodeNote::IgnoresDropped { count: dropped });
        }
        Ok((project, extras, notes))
    }
}

/// The counters as written, or lazily derived (one above every id in use) only
/// where the file leaves one out (OPT-10).
fn counters_of(project: &Project, raw: &RawCounters) -> Counters {
    let defaults = Counters::default();
    let next_station_id = raw.station.unwrap_or_else(|| {
        project
            .stations
            .values()
            .flat_map(|s| std::iter::once(s.id).chain(s.archived.iter().map(|r| r.id)))
            .max()
            .map_or(defaults.next_station_id, |m| m.saturating_add(1))
    });
    let next_closure_id = raw.closure.unwrap_or_else(|| {
        project
            .closures
            .iter()
            .map(|c| c.id)
            .max()
            .map_or(defaults.next_closure_id, |m| m.saturating_add(1))
    });
    let next_section_id = raw.section.unwrap_or_else(|| {
        project
            .sections
            .iter()
            .map(|s| s.id)
            .max()
            .map_or(defaults.next_section_id, |m| m.saturating_add(1))
    });
    let next_line_id = raw.line.unwrap_or_else(|| {
        project
            .lines()
            .iter()
            .map(|l| l.id)
            .max()
            .map_or(defaults.next_line_id, |m| m.saturating_add(1))
    });
    Counters {
        next_station_id,
        next_line_id,
        next_closure_id,
        next_section_id,
    }
}

/// The ignores that name a shot of the project or one the file's history can
/// bring back ([`super::ignores`]), the first of each (shot, code) pair, in
/// file order (OPT-01: fast-path when empty, no per-item cloning).
fn kept_ignores(
    project: &Project,
    ignores: Vec<IgnoredWarning>,
    history: &[&[RawJson]],
) -> Vec<IgnoredWarning> {
    if ignores.is_empty() {
        return ignores;
    }
    let keep_ptrs: HashSet<*const IgnoredWarning> =
        super::ignores::reachable(project, &ignores, history)
            .into_iter()
            .map(std::ptr::from_ref)
            .collect();
    let keep_flags: Vec<bool> = ignores
        .iter()
        .map(|w| keep_ptrs.contains(&std::ptr::from_ref(w)))
        .collect();
    let mut seen: BTreeSet<(String, String)> = BTreeSet::new();
    ignores
        .into_iter()
        .zip(keep_flags)
        .filter_map(|(w, keep)| {
            (keep && seen.insert((w.shot.clone(), w.code.clone()))).then_some(w)
        })
        .collect()
}
