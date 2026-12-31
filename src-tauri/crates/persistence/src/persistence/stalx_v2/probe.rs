//! Read header metadata for Recents and project link checks without
//! decoding the survey. Header members precede all survey records, so
//! probing stops at the first body member. Invalid project or link fields
//! invalidate the metadata without hiding a newer format version.

use std::fmt;
use std::io::Read as _;
use std::path::Path;

use chrono::{DateTime, Utc};
use serde::de::{self, DeserializeSeed, Deserializer as _, IgnoredAny, MapAccess, Visitor};
use serde_json::value::RawValue;

use super::decode::{sniff_detail, Sniffed};
use super::decode_meta::read_local;
use super::scan::{members, Key, MAX_SMALL_MEMBERS};
use super::summary::Summary;
use super::tokens;
use super::types::{CountLimits, LocalState, SpeleoDbLink};
use super::write::parse_time;
use crate::models::survey::MAX_SHOT_UUID_CHARS;

/// Maximum length in bytes of a single feature slug in `requires` (H4).
pub(super) const MAX_FEATURE_NAME_BYTES: usize = 256;

/// What a file is, from its first bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    /// A legacy SQLite `.stalx` (read its header through the legacy reader).
    Legacy,
    /// A version 2 (or newer) JSON `.stalx`.
    V2,
    /// Not a Stalagmight project (or too short to tell).
    Unknown,
}

/// Sniff the first bytes (plan 6.1).
pub fn sniff(bytes: &[u8]) -> Format {
    match sniff_detail(bytes) {
        Sniffed::Legacy => Format::Legacy,
        Sniffed::V2(_) => Format::V2,
        Sniffed::InvalidVersion(_)
        | Sniffed::ByteOrderMark
        | Sniffed::Incomplete(_)
        | Sniffed::NotStalx => Format::Unknown,
    }
}

/// The `project` member, as the header read gives it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectInfo {
    pub id: Option<String>,
    pub name: String,
    pub location: Option<String>,
    pub created: Option<DateTime<Utc>>,
    pub modified: Option<DateTime<Utc>>,
}

/// The cheap header of a file.
#[derive(Debug, Clone, PartialEq)]
pub struct Header {
    pub format: Format,
    /// The major version, when the bytes reach it.
    pub version: Option<u64>,
    pub requires: Vec<String>,
    pub generator: Option<String>,
    pub summary: Option<Summary>,
    pub project: Option<ProjectInfo>,
    pub speleodb: Option<SpeleoDbLink>,
    pub local: Option<LocalState>,
    /// Every header member the file has was seen: the read reached the first
    /// survey body member (`sections` onwards) or the end of the file without
    /// hitting a fatal header error. Unreadable local preferences are dropped.
    pub complete: bool,
}

impl Header {
    fn empty(format: Format) -> Self {
        Self {
            format,
            version: None,
            requires: Vec::new(),
            generator: None,
            summary: None,
            project: None,
            speleodb: None,
            local: None,
            complete: false,
        }
    }

    fn keep_declarations_only(&mut self) {
        *self = Self {
            version: self.version,
            requires: std::mem::take(&mut self.requires),
            ..Self::empty(self.format)
        };
    }
}

/// Tri-state result of probing a byte buffer: lets [`probe_path_with`] tell
/// truncation (`NeedMore`) apart from a fatal header defect (`Fatal`, e.g.
/// duplicate top-level key or malformed `speleodb`/`requires`) so it never
/// loops up to 256 MiB or leaks partial fields (H7 / DOS-06 / SEC-01).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeStatus {
    Complete,
    NeedMore,
    Fatal,
}

/// The header of the bytes given, which may be only a prefix of the file.
/// Never fails: what cannot be read is left unset. Stops at the first body
/// member (`docs/file-format.md` section 4).
pub fn probe_bytes(bytes: &[u8]) -> Header {
    probe_bytes_status(bytes).0
}

/// Only the feature declaration can explain an unreadable header field.
/// Keep the ordinary probe strict so it never returns partial project data.
pub(super) fn required_features(bytes: &[u8]) -> Vec<String> {
    match scan_header(bytes, true) {
        (header, ProbeStatus::Complete) => header.requires,
        _ => Vec::new(),
    }
}

fn probe_bytes_status(bytes: &[u8]) -> (Header, ProbeStatus) {
    scan_header(bytes, false)
}

fn scan_header(bytes: &[u8], features_only: bool) -> (Header, ProbeStatus) {
    let mut header = match sniff_detail(bytes) {
        Sniffed::Incomplete(_) => return (Header::empty(Format::Unknown), ProbeStatus::NeedMore),
        Sniffed::Legacy => return (Header::empty(Format::Legacy), ProbeStatus::Complete),
        Sniffed::V2(_) => Header::empty(Format::V2),
        _ => return (Header::empty(Format::Unknown), ProbeStatus::Complete),
    };
    let mut de = serde_json::Deserializer::from_slice(bytes);
    let mut stopped = false;
    let mut invalid_shape = false;
    let result = de.deserialize_map(HeaderVisitor {
        header: &mut header,
        features_only,
        stopped: &mut stopped,
        invalid_shape: &mut invalid_shape,
        seen_keys: std::collections::HashSet::new(),
    });
    let result = result.and_then(|()| de.end());
    if !stopped && result.as_ref().is_err_and(serde_json::Error::is_eof) {
        return (header, ProbeStatus::NeedMore);
    }
    if !stopped && result.is_err() {
        return (Header::empty(Format::V2), ProbeStatus::Fatal);
    }
    if invalid_shape {
        return (header, ProbeStatus::Fatal);
    }
    header.complete = true;
    (header, ProbeStatus::Complete)
}

/// The header of the file at `path`, reading as few bytes as it can (64 KiB
/// first, doubling while the header is not complete, up to the decoder's
/// size cap). Because every header member precedes the survey body
/// (`docs/file-format.md` section 4), any valid file is read from its header
/// prefix alone.
pub fn probe_path(path: &Path) -> std::io::Result<Header> {
    probe_path_with(path).map(|(header, _)| header)
}

/// [`probe_path`], with how many bytes of the file it read.
#[cfg(test)]
pub(super) fn probe_path_counting(path: &Path) -> std::io::Result<(Header, usize)> {
    probe_path_with(path)
}

/// Display-only listing probe (Recents). Identical to [`probe_path`] now that
/// header-before-body is enforced by both spec and decoder.
pub fn probe_path_listing(path: &Path) -> std::io::Result<Header> {
    probe_path(path)
}

/// The header, and how many bytes of the file the read took.
fn probe_path_with(path: &Path) -> std::io::Result<(Header, usize)> {
    const FIRST: usize = 64 * 1024;
    // The decoder's own cap: a larger file opens nowhere.
    const MOST: usize = super::MAX_V2_FILE_BYTES as usize;
    let (mut file, metadata) = crate::persistence::open_regular(path)?;
    let file_len = metadata.len();
    let oversized = file_len > super::MAX_V2_FILE_BYTES;
    let mut bytes = Vec::with_capacity(usize::try_from(file_len).unwrap_or(FIRST).min(FIRST));
    let mut skipped = 0;
    let mut want = FIRST;
    loop {
        let have = bytes.len();
        let read = (&mut file)
            .take((want - have) as u64)
            .read_to_end(&mut bytes)?;
        let at_end = read < want - have || skipped + bytes.len() >= MOST;
        if have == 0 && (skipped != 0 || !bytes.starts_with(super::SQLITE_MAGIC)) {
            let leading = bytes
                .iter()
                .take_while(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r'))
                .count();
            if leading == bytes.len() && !at_end {
                // A whitespace-only chunk needs neither retaining nor reparsing.
                skipped += leading;
                bytes.clear();
                want = FIRST.min(MOST - skipped);
                continue;
            }
            if bytes.get(leading) != Some(&b'{') {
                return Ok((Header::empty(Format::Unknown), skipped + bytes.len()));
            }
            bytes.drain(..leading);
            skipped += leading;
        }
        let (mut header, status) = probe_bytes_status(&bytes);
        // Oversized files get one header chunk after leading whitespace.
        let limit = if oversized { FIRST } else { MOST - skipped };
        if status != ProbeStatus::NeedMore || at_end || bytes.len() >= limit {
            if oversized && status == ProbeStatus::NeedMore {
                header.keep_declarations_only();
            }
            return Ok((header, skipped + bytes.len()));
        }
        want = want.saturating_mul(2).min(limit);
    }
}

struct HeaderVisitor<'h, 'b> {
    header: &'h mut Header,
    features_only: bool,
    stopped: &'h mut bool,
    invalid_shape: &'h mut bool,
    /// Every top-level key met so far, to fail closed on duplicate keys (SEC-01).
    seen_keys: std::collections::HashSet<std::borrow::Cow<'b, str>>,
}

impl HeaderVisitor<'_, '_> {
    // Discard partial metadata even on a torn file. Restore still needs
    // the format declarations if a future writer changed the other fields.
    fn keep_declarations_only(&mut self) {
        *self.invalid_shape = true;
        self.features_only = true;
        self.header.keep_declarations_only();
    }
}

impl<'de> Visitor<'de> for HeaderVisitor<'_, 'de> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a stalx file")
    }

    fn visit_map<A: MapAccess<'de>>(mut self, mut map: A) -> Result<(), A::Error> {
        while let Some(key) = map.next_key::<Key<'de>>()? {
            let key = key.0;
            if self.seen_keys.len() >= MAX_SMALL_MEMBERS {
                // A larger future header still protects the file from restore.
                // A second version at the boundary makes the declaration ambiguous.
                if key != "version" && self.header.version.is_some_and(|v| v > super::VERSION) {
                    self.keep_declarations_only();
                    *self.stopped = true;
                }
                return Err(de::Error::custom("excessive top-level keys"));
            }
            if !self.seen_keys.insert(key.clone()) {
                return Err(de::Error::custom("duplicate top-level key"));
            }
            if super::local::is_body(&key) {
                // Header-before-body contract (H7): any known header member
                // appearing after this point is rejected by `decode.rs`, so
                // the header is complete right here.
                *self.stopped = true;
                return Err(de::Error::custom("header complete"));
            }
            if self.features_only && !matches!(key.as_ref(), "requires" | "version") {
                map.next_value::<IgnoredAny>()?;
                continue;
            }
            match key.as_ref() {
                "version" => {
                    let raw: &RawValue = map.next_value()?;
                    self.header.version = Some(
                        raw.get()
                            .parse::<u64>()
                            .map_err(|_| de::Error::custom("invalid version"))?,
                    );
                }
                "requires" => {
                    let raw: &RawValue = map.next_value()?;
                    let Ok(list) =
                        capped_feature_names(raw.get(), CountLimits::default().preserved)
                    else {
                        // A newer major version can redefine this field. Keep
                        // scanning so a second version still invalidates it.
                        if self.header.version.is_some_and(|v| v > super::VERSION) {
                            self.keep_declarations_only();
                            continue;
                        }
                        return Err(de::Error::custom("invalid or oversized requires"));
                    };
                    self.header.requires = list;
                }
                "generator" => {
                    let raw: &RawValue = map.next_value()?;
                    self.header.generator = serde_json::from_str(raw.get()).ok();
                }
                "summary" => {
                    let raw: &RawValue = map.next_value()?;
                    self.header.summary = Summary::read(raw.get());
                }
                "project" => {
                    let raw: &RawValue = map.next_value()?;
                    let Some(project) = project_info(raw.get()) else {
                        self.keep_declarations_only();
                        continue;
                    };
                    self.header.project = Some(project);
                }
                "speleodb" => {
                    let raw: &RawValue = map.next_value()?;
                    let Some(link) = speleodb(raw.get()) else {
                        self.keep_declarations_only();
                        continue;
                    };
                    self.header.speleodb = Some(link);
                }
                "local" => {
                    let raw: &RawValue = map.next_value()?;
                    // The decoder drops unreadable preferences independently of the link.
                    let (local, _) = read_local(raw, &CountLimits::default());
                    self.header.local = Some(local);
                }
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(())
    }
}

impl<'de> DeserializeSeed<'de> for HeaderVisitor<'_, 'de> {
    type Value = ();

    fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_map(self)
    }
}

/// Refuse an oversized raw token before serde can grow its escape buffer.
/// One decoded byte takes at most six bytes in a JSON string.
pub(super) fn feature_name(raw: &RawValue) -> Result<String, String> {
    let text = raw.get();
    let too_long = || format!("feature name exceeds {MAX_FEATURE_NAME_BYTES} bytes");
    if text.len() > 6 * MAX_FEATURE_NAME_BYTES + 2 {
        return Err(too_long());
    }
    let key: Key<'_> = serde_json::from_str(text).map_err(|e| e.to_string())?;
    if key.0.len() > MAX_FEATURE_NAME_BYTES {
        return Err(too_long());
    }
    Ok(key.0.into_owned())
}

pub(super) fn capped_feature_names(text: &str, max: usize) -> Result<Vec<String>, String> {
    struct Capped(usize);
    impl<'de> Visitor<'de> for Capped {
        type Value = Vec<String>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a string array")
        }
        fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut out = Vec::new();
            while let Some(raw) = seq.next_element::<&RawValue>()? {
                if out.len() >= self.0 {
                    return Err(de::Error::custom(format!("more than {} entries", self.0)));
                }
                out.push(feature_name(raw).map_err(de::Error::custom)?);
            }
            Ok(out)
        }
    }
    let mut de = serde_json::Deserializer::from_str(text);
    let out = de.deserialize_seq(Capped(max)).map_err(|e| e.to_string())?;
    de.end().map_err(|e| e.to_string())?;
    Ok(out)
}

fn project_info(text: &str) -> Option<ProjectInfo> {
    let mut info = ProjectInfo {
        id: None,
        name: String::new(),
        location: None,
        created: None,
        modified: None,
    };
    let mut named = false;
    for (key, value) in members(text, MAX_SMALL_MEMBERS).ok()? {
        let raw = value.get();
        match key.as_ref() {
            "id" => {
                let id: String = serde_json::from_str(raw).ok()?;
                if id.is_empty() || id.chars().count() > MAX_SHOT_UUID_CHARS {
                    return None;
                }
                info.id = Some(id);
            }
            "name" => {
                info.name = serde_json::from_str(raw).ok()?;
                named = true;
            }
            "location" => info.location = Some(serde_json::from_str(raw).ok()?),
            "created" => info.created = time(raw),
            "modified" => info.modified = time(raw),
            _ => {}
        }
    }
    (named && info.created.is_some() && info.modified.is_some()).then_some(info)
}

fn time(raw: &str) -> Option<DateTime<Utc>> {
    serde_json::from_str::<String>(raw)
        .ok()
        .and_then(|t| parse_time(&t))
}

fn speleodb(text: &str) -> Option<SpeleoDbLink> {
    let mut endpoint = None;
    let mut project_id = None;
    let mut project_name = None;
    let mut undo_mode = None;
    let mut undo_mode_raw = None;
    for (key, value) in members(text, MAX_SMALL_MEMBERS).ok()? {
        let raw = value.get();
        match key.as_ref() {
            "endpoint" => endpoint = serde_json::from_str(raw).ok(),
            "project" => project_id = serde_json::from_str(raw).ok(),
            "name" => project_name = serde_json::from_str(raw).ok(),
            "undo_mode" => {
                let token = serde_json::from_str::<String>(raw).ok()?;
                let (mode, unknown) = tokens::parse_undo_mode(&token);
                undo_mode = Some(mode);
                undo_mode_raw = unknown;
            }
            _ => {}
        }
    }
    Some(SpeleoDbLink {
        endpoint: endpoint?,
        project_id: project_id?,
        project_name: project_name?,
        undo_mode,
        undo_mode_raw,
    })
}
