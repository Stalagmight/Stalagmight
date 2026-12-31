//! Readers for the small members and the record lists read one object at a
//! time: the header objects (`conventions`, `project`, `settings`, `counters`,
//! `speleodb`), the lenient `local` and `history`, and the `sections`,
//! `datums`, `placements`, `closures`, `ignored_warnings` and `imports`
//! records.

use std::fmt;

use chrono::{DateTime, Utc};
use serde::de::{self, DeserializeOwned, DeserializeSeed, Deserializer, SeqAccess, Visitor};
use serde_json::value::RawValue;

use crate::models::config::ValidationConfig;
use crate::models::survey::{
    ClosureEnd, ClosureStrategy, LoopClosure, Placement, ProjectSettings, ZeroDatum,
};
use crate::models::{GpsCoordinates, Section};

use super::canon::canonical_checked;
use super::decode_records::{AzimuthSeed, Ctx, Loc};
use super::error::DecodeError;
use super::scan::{json_error, members, Member, MAX_SMALL_MEMBERS};
use super::tokens;
use super::types::{
    CountLimits, DecodeNote, History, IgnoredWarning, Limit, LocalState, LocalSync, RawJson,
    SpeleoDbLink,
};
use super::write::parse_time;
use super::{CONVENTIONS, MAX_INTEGER};

/// Run `seed` over `raw`. Map a failure with [`typed`] once the seed (and its
/// borrow of the context) is gone.
pub(super) fn run<'a, S: DeserializeSeed<'a>>(
    raw: &'a str,
    seed: S,
) -> Result<S::Value, serde_json::Error> {
    let mut de = serde_json::Deserializer::from_str(raw);
    let value = seed.deserialize(&mut de)?;
    de.end()?;
    Ok(value)
}

/// The typed error of a failed [`run`]: the one a reader stashed in the
/// context, else serde's at the context's path (`raw` a slice of `whole`).
pub(super) fn typed(
    error: serde_json::Error,
    ctx: &mut Ctx<'_>,
    whole: &str,
    raw: &str,
) -> DecodeError {
    match ctx.fail.take() {
        Some(typed) => typed,
        None => json_error(error, &ctx.path(), whole, raw),
    }
}

/// An object's members, taken one by one; what is left is unknown.
pub(super) struct Fields<'a, 'w> {
    at: String,
    whole: &'w str,
    pairs: Vec<Option<Member<'a>>>,
}

impl<'a, 'w> Fields<'a, 'w> {
    pub(super) fn of(
        raw: &'a RawValue,
        at: impl Into<String>,
        whole: &'w str,
    ) -> Result<Self, DecodeError> {
        let at = at.into();
        let pairs = members(raw.get(), MAX_SMALL_MEMBERS)
            .map_err(|e| e.into_decode(&at, whole, raw.get()))?;
        Ok(Self {
            at,
            whole,
            pairs: pairs.into_iter().map(Some).collect(),
        })
    }

    pub(super) fn at(&self) -> &str {
        &self.at
    }

    pub(super) fn take(&mut self, key: &str) -> Option<&'a RawValue> {
        self.pairs
            .iter_mut()
            .find(|p| p.as_ref().is_some_and(|(k, _)| k == key))
            .and_then(Option::take)
            .map(|(_, v)| v)
    }

    pub(super) fn opt<T: DeserializeOwned>(&mut self, key: &str) -> Result<Option<T>, DecodeError> {
        let Some(raw) = self.take(key) else {
            return Ok(None);
        };
        serde_json::from_str(raw.get()).map(Some).map_err(|e| {
            json_error(
                e,
                &format!("{}, field {key}", self.at),
                self.whole,
                raw.get(),
            )
        })
    }

    pub(super) fn req<T: DeserializeOwned>(&mut self, key: &str) -> Result<T, DecodeError> {
        self.opt(key)?.ok_or_else(|| DecodeError::Missing {
            at: self.at.clone(),
            field: key.to_string(),
        })
    }

    pub(super) fn time(&mut self, key: &str) -> Result<Option<DateTime<Utc>>, DecodeError> {
        let Some(text) = self.opt::<String>(key)? else {
            return Ok(None);
        };
        parse_time(&text)
            .map(Some)
            .ok_or_else(|| DecodeError::BadValue {
                at: format!("{}, field {key}", self.at),
                message: format!("{text:?} is not an RFC 3339 time"),
            })
    }

    pub(super) fn req_time(&mut self, key: &str) -> Result<DateTime<Utc>, DecodeError> {
        self.time(key)?.ok_or_else(|| DecodeError::Missing {
            at: self.at.clone(),
            field: key.to_string(),
        })
    }

    /// An integer id or counter: at most [`MAX_INTEGER`].
    pub(super) fn big(&mut self, key: &str) -> Result<Option<u64>, DecodeError> {
        let value: Option<u64> = self.opt(key)?;
        match value {
            Some(v) if v > MAX_INTEGER => Err(DecodeError::BadValue {
                at: format!("{}, field {key}", self.at),
                message: format!("{v} is above {MAX_INTEGER}"),
            }),
            other => Ok(other),
        }
    }

    /// The members not taken, in file order.
    pub(super) fn rest(self) -> Vec<Member<'a>> {
        self.pairs.into_iter().flatten().collect()
    }

    /// Note every member not taken as unknown structural content (tier 1).
    /// Not held, so not counted against the preserved-content cap (review
    /// finding C-file-format-1): the object itself is bounded by
    /// [`MAX_SMALL_MEMBERS`] when it is split.
    pub(super) fn unknown_to(self, ctx: &mut Ctx<'_>) {
        let at = self.at.clone();
        for (key, _) in self.rest() {
            ctx.unknown(|_| format!("{at} key {key:?}"));
        }
    }
}

/// Canonical copies of unknown members (tier 2), counted against the
/// preserved-content cap.
pub(super) fn preserve(
    rest: Vec<Member<'_>>,
    at: &str,
    ctx: &mut Ctx<'_>,
) -> Result<Vec<(String, RawJson)>, DecodeError> {
    let mut out = Vec::with_capacity(rest.len());
    for (key, value) in rest {
        ctx.count_typed(Limit::Preserved, 1)?;
        let text = canonical_checked(value.get())
            .map_err(|e| e.into_decode(format!("{at}, member {key:?}")))?;
        out.push((key.into_owned(), RawJson::from_canonical(text)));
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Header members
// ---------------------------------------------------------------------------

pub(super) fn read_conventions(raw: &RawValue, whole: &str) -> Result<(), DecodeError> {
    let bounded = |text: &str| text[..text.floor_char_boundary(512)].to_string();
    let mut fields = Fields::of(raw, "the conventions member", whole)?;
    for (key, expected) in CONVENTIONS {
        let found: String = fields.req(key)?;
        if found != expected {
            return Err(DecodeError::Conventions {
                key: bounded(key),
                found: bounded(&found),
            });
        }
    }
    if let Some((key, value)) = fields.rest().into_iter().next() {
        return Err(DecodeError::Conventions {
            key: bounded(&key),
            found: bounded(value.get()),
        });
    }
    Ok(())
}

/// The `project` member's fields.
pub(super) struct ProjectMeta {
    pub(super) id: Option<String>,
    pub(super) name: String,
    pub(super) location: Option<String>,
    pub(super) created: DateTime<Utc>,
    pub(super) modified: DateTime<Utc>,
}

pub(super) fn read_project(
    raw: &RawValue,
    whole: &str,
    ctx: &mut Ctx<'_>,
) -> Result<(ProjectMeta, Vec<(String, RawJson)>), DecodeError> {
    let mut fields = Fields::of(raw, "the project member", whole)?;
    let meta = ProjectMeta {
        id: fields.opt("id")?,
        name: fields.req("name")?,
        location: fields.opt("location")?,
        created: fields.req_time("created")?,
        modified: fields.req_time("modified")?,
    };
    let at = fields.at().to_string();
    let preserved = preserve(fields.rest(), &at, ctx)?;
    Ok((meta, preserved))
}

/// `settings` plus its preserved unknown keys and those of `validation`.
pub(super) struct SettingsRead {
    pub(super) settings: ProjectSettings,
    pub(super) preserved: Vec<(String, RawJson)>,
    pub(super) validation: Vec<(String, RawJson)>,
}

pub(super) fn read_settings(
    raw: &RawValue,
    whole: &str,
    ctx: &mut Ctx<'_>,
) -> Result<SettingsRead, DecodeError> {
    let mut fields = Fields::of(raw, "the settings member", whole)?;
    let mut settings = ProjectSettings::default();
    let mut validation_preserved = Vec::new();
    if let Some(raw) = fields.take("validation") {
        let mut v = Fields::of(raw, "settings.validation", whole)?;
        let d = ValidationConfig::default();
        settings.validation = ValidationConfig {
            warn_shot_length_min: v
                .opt("warn_shot_length_min")?
                .unwrap_or(d.warn_shot_length_min),
            warn_shot_length_max: v
                .opt("warn_shot_length_max")?
                .unwrap_or(d.warn_shot_length_max),
            warn_depth_change_per_shot_max: v
                .opt("warn_depth_change_per_shot_max")?
                .unwrap_or(d.warn_depth_change_per_shot_max),
            warn_azimuth_deviation_max: v
                .opt("warn_azimuth_deviation_max")?
                .unwrap_or(d.warn_azimuth_deviation_max),
            azimuth_diff_threshold: v
                .opt("azimuth_diff_threshold")?
                .unwrap_or(d.azimuth_diff_threshold),
            pitch_diff_threshold: v
                .opt("pitch_diff_threshold")?
                .unwrap_or(d.pitch_diff_threshold),
            inclination_depth_diff_threshold: v
                .opt("inclination_depth_diff_threshold")?
                .unwrap_or(d.inclination_depth_diff_threshold),
        };
        validation_preserved = preserve(v.rest(), "settings.validation", ctx)?;
    }
    settings.surface_elevation = fields.opt("surface_elevation")?;
    if let Some(raw) = fields.take("azimuth") {
        ctx.loc = Loc::Member("settings.azimuth");
        ctx.field = "";
        let reference = run(raw.get(), AzimuthSeed { ctx: &mut *ctx })
            .map_err(|e| typed(e, ctx, whole, raw.get()))?;
        settings.default_azimuth_reference = Some(reference);
    }
    let preserved = preserve(fields.rest(), "the settings member", ctx)?;
    Ok(SettingsRead {
        settings,
        preserved,
        validation: validation_preserved,
    })
}

/// Explicit counters, each `None` when the file leaves it out.
#[derive(Debug, Default)]
pub(super) struct RawCounters {
    pub(super) station: Option<u32>,
    pub(super) line: Option<u32>,
    pub(super) closure: Option<u64>,
    pub(super) section: Option<u32>,
}

pub(super) fn read_counters(
    raw: &RawValue,
    whole: &str,
    ctx: &mut Ctx<'_>,
) -> Result<RawCounters, DecodeError> {
    let mut fields = Fields::of(raw, "the counters member", whole)?;
    let counters = RawCounters {
        station: fields.opt("station")?,
        line: fields.opt("line")?,
        closure: fields.big("closure")?,
        section: fields.opt("section")?,
    };
    // Their id-space bounds are `validate`'s (`CounterOutOfRange`).
    fields.unknown_to(ctx);
    Ok(counters)
}

pub(super) fn read_speleodb(
    raw: &RawValue,
    whole: &str,
    ctx: &mut Ctx<'_>,
) -> Result<(SpeleoDbLink, Vec<(String, RawJson)>), DecodeError> {
    let mut fields = Fields::of(raw, "the speleodb member", whole)?;
    let (undo_mode, undo_mode_raw) = match fields.opt::<String>("undo_mode")? {
        Some(token) => {
            let (mode, raw) = tokens::parse_undo_mode(&token);
            (Some(mode), raw)
        }
        None => (None, None),
    };
    let link = SpeleoDbLink {
        endpoint: fields.req("endpoint")?,
        project_id: fields.req("project")?,
        project_name: fields.req("name")?,
        undo_mode,
        undo_mode_raw,
    };
    let preserved = preserve(fields.rest(), "the speleodb member", ctx)?;
    Ok((link, preserved))
}

/// The lenient `local` member (tier 3): an unreadable value of a known key is
/// dropped with a note and a log line, never refused. An unknown key (a newer
/// build's per-machine state) is kept verbatim (`LocalState::preserved`,
/// `LocalSync::preserved`), at most `limits.preserved` of them; past that, or
/// nested too deeply, it is dropped like an unreadable value.
pub(super) fn read_local(raw: &RawValue, limits: &CountLimits) -> (LocalState, Vec<DecodeNote>) {
    let mut notes = Vec::new();
    let mut drop = |what: String| {
        tracing::info!(what = %what, "Dropped unreadable per-machine state from a .stalx file");
        notes.push(DecodeNote::LocalDropped { what });
    };
    let mut keep = Keep {
        left: limits.preserved,
    };
    let mut local = LocalState::default();
    let Ok(pairs) = members(raw.get(), MAX_SMALL_MEMBERS) else {
        drop("the local member (not an object)".to_string());
        local.speleodb.unpushed_edits = true;
        return (local, notes);
    };
    for (key, value) in pairs {
        match key.as_ref() {
            "display" => match members(value.get(), limits.display_settings) {
                Ok(settings) => {
                    // Unknown values stay borrowed and cannot crowd out a real preference.
                    let mut remaining = super::MAX_DISPLAY_FILE_BYTES;
                    if value.get().len() as u64 > remaining {
                        drop("oversized display settings".to_string());
                    }
                    for (k, v) in settings {
                        if !LocalState::is_display_key(&k) {
                            continue;
                        }
                        let size = (k.len() + v.get().len()) as u64;
                        if size > remaining {
                            continue;
                        }
                        remaining -= size;
                        match display_text(v) {
                            Some(text) => {
                                local.display.insert(k.into_owned(), text);
                            }
                            None => drop(format!("display setting {k:?}")),
                        }
                    }
                }
                Err(_) => drop("the display settings".to_string()),
            },
            "speleodb" => local.speleodb = read_local_sync(value, &mut keep, &mut drop),
            other => match keep.take(value) {
                Some(kept) => local.preserved.push((other.to_string(), kept)),
                None => drop(format!("local key {other:?}")),
            },
        }
    }
    (local, notes)
}

/// A display setting as the text the app stores: a string as it is, a
/// boolean (how a toggle is written, demo finding I-16) as `"true"` or
/// `"false"`; anything else is unreadable.
fn display_text(value: &RawValue) -> Option<String> {
    serde_json::from_str::<String>(value.get())
        .ok()
        .or_else(|| {
            serde_json::from_str::<bool>(value.get())
                .ok()
                .map(|b| b.to_string())
        })
}

/// The budget of unknown `local` keys kept verbatim.
struct Keep {
    left: usize,
}

impl Keep {
    /// The canonical copy of `value`, or `None` when the budget is spent or
    /// the value is nested too deeply.
    fn take(&mut self, value: &RawValue) -> Option<RawJson> {
        if self.left == 0 {
            return None;
        }
        let text = canonical_checked(value.get()).ok()?;
        self.left -= 1;
        Some(RawJson::from_canonical(text))
    }
}

fn read_local_sync(raw: &RawValue, keep: &mut Keep, drop: &mut impl FnMut(String)) -> LocalSync {
    let mut sync = LocalSync::default();
    let Ok(pairs) = members(raw.get(), MAX_SMALL_MEMBERS) else {
        drop("local.speleodb (not an object)".to_string());
        sync.unpushed_edits = true;
        return sync;
    };
    let mut invalid_mark = false;
    for (key, value) in pairs {
        let text = value.get();
        let ok = match key.as_ref() {
            "base" => serde_json::from_str(text)
                .map(|v| sync.base_commit = Some(v))
                .is_ok(),
            "base_survey" => serde_json::from_str(text)
                .map(|v| sync.base_survey = Some(v))
                .is_ok(),
            "base_survey_edit" => time_value(text)
                .map(|v| sync.base_survey_edit = Some(v))
                .is_some(),
            "unpushed" => serde_json::from_str(text)
                .map(|v| sync.unpushed_edits = v)
                .is_ok(),
            "last_edit" => time_value(text)
                .map(|v| sync.last_edit_at = Some(v))
                .is_some(),
            "last_verify" => time_value(text)
                .map(|v| sync.last_verify_at = Some(v))
                .is_some(),
            "unwound_from" => serde_json::from_str(text)
                .map(|v| sync.unwound_from = Some(v))
                .is_ok(),
            "inherited_through" => time_value(text)
                .map(|v| sync.inherited_through = Some(v))
                .is_some(),
            other => keep
                .take(value)
                .map(|kept| sync.preserved.push((other.to_string(), kept)))
                .is_some(),
        };
        if !ok {
            invalid_mark |= key == "unpushed";
            drop(format!("local.speleodb key {key:?}"));
        }
    }
    if invalid_mark {
        // Both the header probe and a full open must protect the copy, even
        // if a cached BASE digest would otherwise clear its dirty mark.
        sync.unpushed_edits = true;
        sync.base_survey = None;
    }
    sync
}

fn time_value(text: &str) -> Option<DateTime<Utc>> {
    serde_json::from_str::<String>(text)
        .ok()
        .and_then(|t| parse_time(&t))
}

/// The lenient `history` member (tier 3): `Err` drops it whole.
pub(super) fn read_history(raw: &RawValue, limits: &CountLimits) -> Result<History, String> {
    let pairs = members(raw.get(), MAX_SMALL_MEMBERS)
        .map_err(|_| "the history member is not an object".to_string())?;
    let mut history = History::default();
    let mut total = 0usize;
    for (key, value) in pairs {
        let list = match key.as_ref() {
            "undo" => &mut history.undo,
            "redo" => &mut history.redo,
            other => {
                // Unknown history keys indicate a newer history schema (FC-2):
                // fail leniently so `history_unread` stays true and local-only
                // rewrites preserve the raw `history` member verbatim on disk.
                let cut: String = other.chars().take(32).collect();
                return Err(format!("unknown history key {cut:?}"));
            }
        };
        let entries = collect_raw(value.get(), limits.history_entries.saturating_sub(total))
            .map_err(|e| format!("history.{key}: {e}"))?;
        total += entries.len();
        for (i, entry) in entries.into_iter().enumerate() {
            let text = canonical_checked(entry.get())
                .map_err(|e| format!("history.{key}[{i}]: {}", e.message()))?;
            list.push(RawJson::from_canonical(text));
        }
    }
    Ok(history)
}

/// The elements of an array, at most `max` (else an error).
fn collect_raw(text: &str, max: usize) -> Result<Vec<&RawValue>, String> {
    struct Collect {
        max: usize,
    }
    impl<'de> Visitor<'de> for Collect {
        type Value = Vec<&'de RawValue>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("an array")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut out = Vec::new();
            while let Some(v) = seq.next_element::<&'de RawValue>()? {
                if out.len() >= self.max {
                    return Err(de::Error::custom(format!("more than {} entries", self.max)));
                }
                out.push(v);
            }
            Ok(out)
        }
    }
    let mut de = serde_json::Deserializer::from_str(text);
    let out = de
        .deserialize_seq(Collect { max })
        .map_err(|e| e.to_string())?;
    de.end().map_err(|e| e.to_string())?;
    Ok(out)
}

// ---------------------------------------------------------------------------
// Record lists read one object at a time
// ---------------------------------------------------------------------------

/// The elements of a record list, counted against `limit` as they arrive.
pub(super) fn records<'a>(
    raw: &'a RawValue,
    member: &'static str,
    limit: Limit,
    ctx: &mut Ctx<'_>,
    whole: &str,
) -> Result<Vec<&'a RawValue>, DecodeError> {
    struct Collect<'c, 'l> {
        ctx: &'c mut Ctx<'l>,
        limit: Limit,
    }
    impl<'de> DeserializeSeed<'de> for Collect<'_, '_> {
        type Value = Vec<&'de RawValue>;
        fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
            d.deserialize_seq(self)
        }
    }
    impl<'de> Visitor<'de> for Collect<'_, '_> {
        type Value = Vec<&'de RawValue>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("an array of records")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut out = Vec::new();
            while let Some(v) = seq.next_element::<&'de RawValue>()? {
                self.ctx.count(self.limit, 1)?;
                out.push(v);
            }
            Ok(out)
        }
    }
    ctx.loc = Loc::Member(member);
    ctx.field = "";
    run(
        raw.get(),
        Collect {
            ctx: &mut *ctx,
            limit,
        },
    )
    .map_err(|e| typed(e, ctx, whole, raw.get()))
}

pub(super) fn read_section(
    raw: &RawValue,
    at: String,
    whole: &str,
    ctx: &mut Ctx<'_>,
) -> Result<Section, DecodeError> {
    let mut f = Fields::of(raw, at, whole)?;
    let section = Section {
        id: f.req("id")?,
        name: f.req("name")?,
        color: f.req("color")?,
    };
    f.unknown_to(ctx);
    Ok(section)
}

pub(super) fn read_datum(
    raw: &RawValue,
    at: String,
    whole: &str,
    ctx: &mut Ctx<'_>,
) -> Result<ZeroDatum, DecodeError> {
    let mut f = Fields::of(raw, at, whole)?;
    let datum = ZeroDatum {
        station: f.req("station")?,
        via: f.opt("via")?,
        gps: GpsCoordinates {
            latitude: f.req("lat")?,
            longitude: f.req("lon")?,
            depth_reference: f.opt("depth")?.unwrap_or(0.0),
        },
        accuracy_m: f.opt("accuracy")?,
        entrance: f.opt("entrance")?,
        correction: f.opt("correction")?,
    };
    f.unknown_to(ctx);
    Ok(datum)
}

pub(super) fn read_placement(
    raw: &RawValue,
    at: String,
    whole: &str,
    ctx: &mut Ctx<'_>,
) -> Result<Placement, DecodeError> {
    let mut f = Fields::of(raw, at, whole)?;
    let placement = Placement {
        station: f.req("station")?,
        x: f.req("x")?,
        y: f.req("y")?,
    };
    f.unknown_to(ctx);
    Ok(placement)
}

pub(super) fn read_closure(
    raw: &RawValue,
    at: String,
    whole: &str,
    ctx: &mut Ctx<'_>,
) -> Result<LoopClosure, DecodeError> {
    let mut f = Fields::of(raw, at, whole)?;
    let id = f.big("id")?.ok_or_else(|| DecodeError::Missing {
        at: f.at().to_string(),
        field: "id".to_string(),
    })?;
    let a = f.req("a")?;
    let a_via = f.opt("a_via")?;
    let b = f.req("b")?;
    let b_via = f.opt("b_via")?;
    let strategy = match f.opt::<String>("strategy")? {
        None => ClosureStrategy::Batch,
        Some(token) => tokens::parse_strategy(&token).unwrap_or_else(|| {
            let at = f.at().to_string();
            ctx.unknown(|_| format!("{at} strategy {token:?}"));
            ClosureStrategy::Batch
        }),
    };
    let archived = match f.opt::<String>("archived")?.as_deref() {
        None => None,
        Some("a") => Some(ClosureEnd::A),
        Some("b") => Some(ClosureEnd::B),
        Some(token) => {
            let at = f.at().to_string();
            ctx.unknown(|_| format!("{at} archived {token:?}"));
            None
        }
    };
    f.unknown_to(ctx);
    Ok(LoopClosure {
        id,
        a,
        a_via,
        b,
        b_via,
        strategy,
        archived,
    })
}

pub(super) fn read_ignore(
    raw: &RawValue,
    at: String,
    whole: &str,
    ctx: &mut Ctx<'_>,
) -> Result<IgnoredWarning, DecodeError> {
    let mut f = Fields::of(raw, at, whole)?;
    let warning = IgnoredWarning {
        shot: f.req("shot")?,
        code: f.req("code")?,
        at: f.req_time("at")?,
        comment: f.opt("comment")?,
    };
    f.unknown_to(ctx);
    Ok(warning)
}

pub(super) fn read_imports(
    raw: &RawValue,
    whole: &str,
    ctx: &mut Ctx<'_>,
) -> Result<(Vec<String>, Vec<String>), DecodeError> {
    let mut f = Fields::of(raw, "the imports member", whole)?;
    let mut lists = [Vec::new(), Vec::new()];
    for (key, list) in ["files", "lines"].into_iter().zip(&mut lists) {
        if let Some(value) = f.take(key) {
            // Persisted undo steps address hashes by their positions in this file.
            *list = read_strings(value, "imports", Limit::ImportHashes, ctx, whole)?;
        }
    }
    f.unknown_to(ctx);
    let [files, lines] = lists;
    Ok((files, lines))
}

/// An array of strings, counted against `limit` as the strings arrive (so a
/// hostile list is refused before it is held in memory).
pub(super) fn read_strings(
    raw: &RawValue,
    member: &'static str,
    limit: Limit,
    ctx: &mut Ctx<'_>,
    whole: &str,
) -> Result<Vec<String>, DecodeError> {
    struct Strings<'c, 'l> {
        ctx: &'c mut Ctx<'l>,
        limit: Limit,
    }
    impl<'de> DeserializeSeed<'de> for Strings<'_, '_> {
        type Value = Vec<String>;
        fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
            d.deserialize_seq(self)
        }
    }
    impl<'de> Visitor<'de> for Strings<'_, '_> {
        type Value = Vec<String>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("an array of strings")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut out = Vec::new();
            if self.limit == Limit::Preserved {
                while let Some(raw) = seq.next_element::<&RawValue>()? {
                    self.ctx.count(self.limit, 1)?;
                    out.push(super::probe::feature_name(raw).map_err(de::Error::custom)?);
                }
            } else {
                while let Some(v) = seq.next_element::<String>()? {
                    self.ctx.count(self.limit, 1)?;
                    out.push(v);
                }
            }
            Ok(out)
        }
    }
    ctx.loc = Loc::Member(member);
    ctx.field = "";
    run(
        raw.get(),
        Strings {
            ctx: &mut *ctx,
            limit,
        },
    )
    .map_err(|e| typed(e, ctx, whole, raw.get()))
}

#[cfg(test)]
#[expect(clippy::unwrap_used, reason = "test fixture")]
mod unknown_keys_tests {
    use serde_json::value::RawValue;

    use super::{read_history, CountLimits};

    /// FC-2: unknown `history` keys reject the history leniently (so
    /// `history_unread` stays true and local-only rewrites preserve it
    /// verbatim), and long hostile key names are truncated in the reason.
    #[test]
    fn unknown_history_keys_are_rejected_with_short_name() {
        let long = "k".repeat(1000);
        let text = format!(r#"{{"{long}":[]}}"#);
        let raw = RawValue::from_string(text).unwrap();
        let err = read_history(&raw, &CountLimits::default()).unwrap_err();
        assert!(err.contains("unknown history key"), "{err}");
        assert!(err.len() < 100, "long key should be truncated: {err}");
    }
}
