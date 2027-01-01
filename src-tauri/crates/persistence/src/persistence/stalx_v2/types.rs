//! The in-memory side of the format: what a file holds beside the survey
//! model ([`Extras`]), the serializer [`Mode`]s, decode options and limits,
//! and what a decode returns ([`Decoded`]).

use std::collections::BTreeMap;
use std::fmt;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use chrono::{DateTime, Utc};

use crate::models::survey::changeset::{encode_entry, EntryError};
use crate::models::survey::{HistoryEntry, Project};
use crate::models::UndoMode;
use crate::persistence::undo_limits::MAX_PERSISTED_HISTORY_ROWS;

use super::canon::canonical;
use super::upgrade::UpgradeReport;
use super::{DEFAULT_GENERATOR, PUSH_BYTE_CAP};

struct RawJsonInner {
    text: String,
    /// Cached result of parsing a history entry's top-level `"t"` field:
    /// `None` = absent/null/unparseable, `Some(Ok(t))` = valid RFC 3339,
    /// `Some(Err(raw))` = malformed timestamp string.
    time: OnceLock<Option<Result<DateTime<Utc>, String>>>,
}

/// A JSON value in canonical text: no insignificant whitespace, strings
/// escaped the format's way, numbers and key order as written. Holds
/// preserved unknown content and opaque history entries.
///
/// Backed by `Arc` so cloning an entry between the file state, the undo stack,
/// and save snapshots is O(1) instead of copying megabytes of JSON text.
#[derive(Clone)]
pub struct RawJson(Arc<RawJsonInner>);

impl fmt::Debug for RawJson {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("RawJson").field(&self.0.text).finish()
    }
}

impl PartialEq for RawJson {
    fn eq(&self, other: &Self) -> bool {
        self.0.text == other.0.text
    }
}

impl Eq for RawJson {}

impl Hash for RawJson {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.text.hash(state);
    }
}

impl RawJson {
    /// Canonicalise `text`, which must be one well-formed JSON value at most
    /// [`super::MAX_DEPTH`] deep.
    pub fn parse(text: &str) -> Result<Self, String> {
        let value: &serde_json::value::RawValue =
            serde_json::from_str(text).map_err(|e| e.to_string())?;
        canonical(value.get()).map(Self::from_canonical)
    }

    /// Encode a [`HistoryEntry`] directly into canonical [`RawJson`] without
    /// re-parsing the freshly encoded JSON text.
    ///
    /// [`encode_entry`] serializes a fixed, non-recursive wire schema (depth
    /// well below [`super::MAX_DEPTH`]) with compact `serde_json::to_string`,
    /// whose escaping matches [`super::canon::canonical`] byte for byte after
    /// rejecting non-finite floats and malformed changesets.
    pub fn encode_history_entry(entry: &HistoryEntry) -> Result<Self, EntryError> {
        let text = encode_entry(entry)?;
        Ok(Self::from_canonical(text))
    }

    /// The canonical text.
    pub fn as_str(&self) -> &str {
        self.0.text.as_str()
    }

    /// Cached top-level `"t"` timestamp for history entries.
    pub(super) fn history_time(&self) -> Option<Result<DateTime<Utc>, &str>> {
        self.0
            .time
            .get_or_init(|| super::encode::parse_top_level_time(&self.0.text))
            .as_ref()
            .map(|res| match res {
                Ok(at) => Ok(*at),
                Err(raw) => Err(raw.as_str()),
            })
    }

    /// Wrap text already in canonical form (the canonicaliser's output).
    pub(super) fn from_canonical(text: String) -> Self {
        Self(Arc::new(RawJsonInner {
            text,
            time: OnceLock::new(),
        }))
    }
}

impl fmt::Display for RawJson {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0.text)
    }
}

/// The shared SpeleoDB link identity (the `speleodb` member). It rides every
/// push; the per-machine sync state is in [`LocalSync`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpeleoDbLink {
    pub endpoint: String,
    pub project_id: String,
    pub project_name: String,
    /// Whether undo history rides pushes (#303). `None` is the legacy
    /// "not yet initialised" value. A project property, so it is shared.
    pub undo_mode: Option<UndoMode>,
    /// Unrecognized wire token retained while the effective mode stays disabled.
    pub undo_mode_raw: Option<String>,
}

/// Per-machine SpeleoDB sync state (`local.speleodb`). Never pushed, never in
/// a detached copy.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LocalSync {
    /// The server revision this copy is based on; `None` is an empty repo.
    pub base_commit: Option<String>,
    /// The digest of that revision's survey ([`super::survey_digest`]),
    /// recorded when the copy is known to hold it (an install of the
    /// revision, a confirmed upload of it). A copy marked
    /// [`Self::unpushed_edits`] whose own survey has this digest holds no
    /// un-uploaded work: the mark outlived the edits it stood for (a crash
    /// or "Don't save" after an edit). `None`: not known, and the mark is
    /// taken at its word.
    pub base_survey: Option<String>,
    /// The [`Self::last_edit_at`] the digest's writer vouched for: the time of
    /// the last edit a build that keeps the digest recorded since the digest
    /// was. The digest counts only while `last_edit_at` still equals it. A
    /// writer that does not know the digest keeps both keys as they are, and an
    /// edit it makes changes `last_edit_at` alone, so the digest stops counting
    /// from there (F2-digest-2): such a writer may also have uploaded, which
    /// the digest cannot know of.
    pub base_survey_edit: Option<DateTime<Utc>>,
    /// Set by the first accepted edit; cleared only by a confirmed push.
    pub unpushed_edits: bool,
    pub last_edit_at: Option<DateTime<Utc>>,
    pub last_verify_at: Option<DateTime<Utc>>,
    /// The revision an Unwind walked back from (the chain pointer).
    pub unwound_from: Option<String>,
    /// The inherited-history watermark: undo entries at or before this instant
    /// came with a pulled revision.
    pub inherited_through: Option<DateTime<Utc>>,
    /// Keys of `local.speleodb` this build does not know (a newer build's
    /// sync state), kept verbatim in file order and written after the known
    /// keys (review finding H-frontend-wire-2). Cleared with the rest of the
    /// sync state when the link goes or changes project.
    pub preserved: Vec<(String, RawJson)>,
}

impl LocalSync {
    /// Whether every field is unset (the member is then omitted).
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// The `local` member: per-machine state. Lenient on read (tier 3): an
/// unreadable value of a known key is dropped, an unknown key is kept.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LocalState {
    /// Legacy preferences for one-time migration into app data.
    pub display: BTreeMap<String, String>,
    /// Retain the legacy preferences on disk while the store is unavailable.
    pub keep_legacy_display: bool,
    pub speleodb: LocalSync,
    /// Keys of `local` this build does not know (a newer build's per-machine
    /// state), kept verbatim in file order and written after the known keys,
    /// so a local-only rewrite by this build never erases them. Not in a
    /// detached copy, like `local.speleodb`.
    pub preserved: Vec<(String, RawJson)>,
}

impl LocalState {
    /// Only preferences the app reads may consume space in the local store.
    pub fn is_display_key(key: &str) -> bool {
        matches!(
            key,
            "showStations"
                | "showShots"
                | "showSectionNames"
                | "showStationLabels"
                | "showStationNames"
                | "showShotData"
                | "showShotErrors"
                | "showReferenceShots"
                | "showVirtualShots"
                | "showJumps"
                | "showZeroDatum"
                | "showGrid"
                | "showSatellite"
                | "showDepthGradient"
                | "showStationComments"
                | "showShotComments"
                | "gridSpacing"
                | "geometryMode"
                | "hiddenSections"
        )
    }

    /// Whether there is no writable per-machine state to emit, excluding
    /// legacy migration input.
    pub fn is_empty(&self) -> bool {
        self.speleodb.is_empty() && self.preserved.is_empty()
    }
}

/// One ignored warning, keyed by the shot's persistent uuid.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct IgnoredWarning {
    pub shot: String,
    pub code: String,
    pub at: DateTime<Utc>,
    pub comment: Option<String>,
}

/// The persisted undo history. Entries are opaque to the format (stream U
/// defines them) beyond two rules: each is one JSON value, and an undo entry
/// that carries a `"t"` member holds its RFC 3339 time there (the watermark
/// cut reads it). Each list is a stack: its last element is the next step.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct History {
    pub undo: Vec<RawJson>,
    pub redo: Vec<RawJson>,
}

impl History {
    pub fn is_empty(&self) -> bool {
        self.undo.is_empty() && self.redo.is_empty()
    }
}

/// Unknown content a newer writer added where this build keeps it verbatim
/// (tier 2): `(key, value)` pairs in file order, written after the known keys.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Preserved {
    /// Unknown members before the first known body member.
    pub top_header: Vec<(String, RawJson)>,
    /// Unknown members after the survey body has begun.
    pub top_body: Vec<(String, RawJson)>,
    pub project: Vec<(String, RawJson)>,
    pub settings: Vec<(String, RawJson)>,
    /// Unknown keys of `settings.validation`.
    pub validation: Vec<(String, RawJson)>,
    pub speleodb: Vec<(String, RawJson)>,
    pub summary: Vec<(String, RawJson)>,
}

impl Preserved {
    pub fn is_empty(&self) -> bool {
        self.top_header.is_empty()
            && self.top_body.is_empty()
            && self.project.is_empty()
            && self.settings.is_empty()
            && self.validation.is_empty()
            && self.speleodb.is_empty()
            && self.summary.is_empty()
    }
}

/// Why a file opens read-only (plan 6.4). Saving the body is refused; a
/// local-only rewrite ([`super::rewrite_local`]) still works.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReadOnly {
    /// `requires` names this build does not know.
    pub unknown_features: Vec<String>,
    /// Where unknown structural content was found (the first few paths).
    pub unknown_content: Vec<String>,
    /// How many unknown keys or values were found in all.
    pub unknown_content_total: usize,
}

impl fmt::Display for ReadOnly {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("made with a newer Stalagmight")?;
        if !self.unknown_features.is_empty() {
            write!(
                f,
                "; it requires features this version does not know: {}",
                self.unknown_features.join(", ")
            )?;
        }
        if self.unknown_content_total > 0 {
            write!(
                f,
                "; it holds {} unknown survey field(s), e.g. {}",
                self.unknown_content_total,
                self.unknown_content.join(", ")
            )?;
        }
        Ok(())
    }
}

/// Everything a file holds that is not the survey model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Extras {
    /// Who wrote the body, e.g. `Stalagmight 0.6.0`. The app sets its own
    /// version before every save; empty writes [`DEFAULT_GENERATOR`].
    pub generator: String,
    /// Required features, excluding the redundant archived-stations marker.
    /// A save refuses names this build does not know.
    pub requires: Vec<String>,
    pub speleodb: Option<SpeleoDbLink>,
    pub local: LocalState,
    /// Survey content: rides every save and push.
    pub ignored_warnings: Vec<IgnoredWarning>,
    pub history: History,
    pub preserved: Preserved,
    /// Set by a decode that met unknown features or structural content. Every
    /// encode mode refuses while it is set.
    pub read_only: Option<ReadOnly>,
}

impl Default for Extras {
    fn default() -> Self {
        Self {
            generator: DEFAULT_GENERATOR.to_string(),
            requires: Vec::new(),
            speleodb: None,
            local: LocalState::default(),
            ignored_warnings: Vec::new(),
            history: History::default(),
            preserved: Preserved::default(),
            read_only: None,
        }
    }
}

/// Options of a push serialization (plan 6.5 mode 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PushOptions {
    /// Keep the undo history (the project's undo mode is Full).
    pub keep_undo: bool,
    /// Undo entries at or before this instant are inherited and cut.
    pub watermark: Option<DateTime<Utc>>,
    /// The whole file must fit this many bytes; the oldest undo entries go
    /// first, then the push is refused ([`super::EncodeError::TooLarge`]).
    pub byte_cap: usize,
}

impl Default for PushOptions {
    fn default() -> Self {
        Self {
            keep_undo: false,
            watermark: None,
            byte_cap: PUSH_BYTE_CAP,
        }
    }
}

/// The serializer modes (plan 6.5). The local-only rewrite is its own
/// function, [`super::rewrite_local`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Mode {
    /// Everything: survey, link, local state, undo and redo.
    #[default]
    Normal,
    /// For a SpeleoDB push: no `local`, no redo, undo only when kept, cut at
    /// the watermark and then by bytes.
    ForPush(PushOptions),
    /// Save a Copy of a managed project: no `speleodb`, no SpeleoDB keys in
    /// `local`, no undo inherited from the link.
    DetachedCopy,
}

pub(super) use crate::models::MAX_PEOPLE_PER_CREDIT;

/// Caps on what a file may contain, refused with
/// [`super::DecodeError::TooComplex`]. Checked while parsing, so they also
/// bound the memory a hostile file can make the reader allocate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CountLimits {
    pub stations: usize,
    /// Archived stations over all stations, each counted once plus once per
    /// line it names (an earlier build's U1 alias rows count the same).
    pub archived: usize,
    pub lines: usize,
    pub shots: usize,
    /// Hand moves over all lines.
    pub hand_moves: usize,
    pub datums: usize,
    pub placements: usize,
    pub closures: usize,
    pub sections: usize,
    pub ignored_warnings: usize,
    /// File and line import hashes together.
    pub import_hashes: usize,
    /// Independent caps on dictionary entries, people read and people expanded per line across the project.
    pub credit_people: usize,
    /// Undo and redo entries together. A history over the cap is dropped
    /// (tier 3), not refused.
    pub history_entries: usize,
    /// Unknown members and keys preserved verbatim.
    pub preserved: usize,
    /// Display settings in `local` (over the cap: dropped, tier 3).
    pub display_settings: usize,
}

impl Default for CountLimits {
    fn default() -> Self {
        Self {
            stations: 2_100_000,
            archived: 2_100_000,
            lines: 100_000,
            shots: 2_000_000,
            hand_moves: 2_100_000,
            datums: 2_100_000,
            placements: 100_000,
            closures: 50_000,
            sections: crate::models::MAX_SECTIONS,
            ignored_warnings: 2_000_000,
            import_hashes: 2_000_000,
            credit_people: crate::models::MAX_CREDIT_PEOPLE,
            history_entries: MAX_PERSISTED_HISTORY_ROWS,
            preserved: 10_000,
            display_settings: 10_000,
        }
    }
}

/// Which count or expansion limit a file exceeded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    Stations,
    Archived,
    Lines,
    Shots,
    HandMoves,
    Datums,
    Placements,
    Closures,
    Sections,
    IgnoredWarnings,
    ImportHashes,
    CreditPeople,
    CreditBytes,
    Preserved,
}

impl Limit {
    pub(super) fn cap(self, limits: &CountLimits, max_file_bytes: u64) -> usize {
        match self {
            Self::Stations => limits.stations,
            Self::Archived => limits.archived,
            Self::Lines => limits.lines,
            Self::Shots => limits.shots,
            Self::HandMoves => limits.hand_moves,
            Self::Datums => limits.datums,
            Self::Placements => limits.placements,
            Self::Closures => limits.closures,
            Self::Sections => limits.sections,
            Self::IgnoredWarnings => limits.ignored_warnings,
            Self::ImportHashes => limits.import_hashes,
            Self::CreditPeople => limits.credit_people,
            Self::CreditBytes => max_file_bytes
                .saturating_mul(4)
                .clamp(1024 * 1024, crate::models::MAX_CREDIT_BYTES as u64)
                as usize,
            Self::Preserved => limits.preserved,
        }
    }

    pub(super) const ALL: [Limit; 14] = [
        Self::Stations,
        Self::Archived,
        Self::Lines,
        Self::Shots,
        Self::HandMoves,
        Self::Datums,
        Self::Placements,
        Self::Closures,
        Self::Sections,
        Self::IgnoredWarnings,
        Self::ImportHashes,
        Self::CreditPeople,
        Self::CreditBytes,
        Self::Preserved,
    ];
}

impl fmt::Display for Limit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Stations => "stations",
            Self::Archived => "archived stations",
            Self::Lines => "lines",
            Self::Shots => "shots",
            Self::HandMoves => "hand moves",
            Self::Datums => "datums",
            Self::Placements => "placements",
            Self::Closures => "loop closures",
            Self::Sections => "Sections",
            Self::IgnoredWarnings => "ignored warnings",
            Self::ImportHashes => "import hashes",
            Self::CreditPeople => "credited people",
            Self::CreditBytes => "bytes of expanded credit text",
            Self::Preserved => "preserved unknown members",
        })
    }
}

/// Maximum size of legacy display settings and of one app-data store file.
pub const MAX_DISPLAY_FILE_BYTES: u64 = 1024 * 1024;

/// The version 2 decoder's default size cap ([`DecodeOptions::max_file_bytes`]).
pub const MAX_V2_FILE_BYTES: u64 = 256 * 1024 * 1024;

/// The most bytes a project file is read into memory before its format is
/// known: the larger of the version 2 decoder's cap and the frozen 0.6.0
/// reader's (0.6.0 itself had no cap; the frozen reader allows 1 GiB). Each
/// format's own cap still applies after the sniff, so a version 2 file over
/// [`MAX_V2_FILE_BYTES`] is refused by the decoder, while a 0.6.0 file of the
/// same size opens as it did in 0.6.0.
pub const MAX_PROJECT_FILE_BYTES: u64 =
    if stalagmight_legacy::DEFAULT_MAX_FILE_BYTES > MAX_V2_FILE_BYTES {
        stalagmight_legacy::DEFAULT_MAX_FILE_BYTES
    } else {
        MAX_V2_FILE_BYTES
    };

/// Decode options.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DecodeOptions {
    /// Inputs larger than this are refused before parsing.
    pub max_file_bytes: u64,
    pub limits: CountLimits,
    /// Stop with [`super::DecodeError::DeadlinePassed`] after this instant.
    /// Checked between phases and during long validation, upgrade, repair
    /// and output measurement passes.
    pub deadline: Option<Instant>,
    /// Skip allocating `local`, `history`, and `ignored_warnings` values while
    /// still enforcing JSON syntax, schema, count limits, and unknown-key
    /// checks. Intended for read-only consumers that only read survey data.
    pub skip_non_survey: bool,
}

impl Default for DecodeOptions {
    fn default() -> Self {
        Self {
            max_file_bytes: MAX_V2_FILE_BYTES,
            limits: CountLimits::default(),
            deadline: None,
            skip_non_survey: false,
        }
    }
}

impl DecodeOptions {
    /// Share a polling interval across nested loops, including long runs
    /// of records that each have very few children.
    pub(super) fn record_poll(&self) -> impl Fn() -> Result<(), super::DecodeError> + '_ {
        let count = std::cell::Cell::new(0usize);
        move || {
            if self.deadline.is_none() {
                return Ok(());
            }
            let i = count.get();
            count.set(i.wrapping_add(1));
            if i.is_multiple_of(1024) {
                self.in_time()?;
            }
            Ok(())
        }
    }

    /// [`super::DecodeError::DeadlinePassed`] once [`Self::deadline`] has
    /// passed.
    pub(super) fn in_time(&self) -> Result<(), super::DecodeError> {
        match self.deadline {
            Some(deadline) if Instant::now() >= deadline => Err(super::DecodeError::DeadlinePassed),
            _ => Ok(()),
        }
    }
}

/// Something a decode noticed and tolerated (tiers 2 and 3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeNote {
    /// The file was written by another solver version; positions are derived
    /// with this build's solver.
    OtherSolver { found: u64 },
    /// Part of `local` was unreadable or unknown and was dropped.
    LocalDropped { what: String },
    /// The history was unreadable and was dropped whole.
    HistoryDropped { reason: String },
    /// Ignored warnings with missing or ambiguous shot identities or
    /// repeated (shot, code) pairs were dropped.
    IgnoresDropped { count: usize },
}

/// A decoded file.
#[derive(Debug, Clone, PartialEq)]
pub struct Decoded {
    /// The survey, exactly as the file holds it (load never mutates). In a
    /// file an earlier build of version 2 wrote, U1 alias rows are records
    /// naming their lines (see [`Self::earlier`]).
    pub project: Project,
    pub extras: Extras,
    pub notes: Vec<DecodeNote>,
    /// Set when the file contains legacy station aliases. The decoder checks
    /// the upgraded project and leaves it for [`Self::upgrade`] to apply.
    pub earlier: Option<Earlier>,
}

/// The upgraded survey of a file an earlier build of version 2 wrote, with
/// what the upgrade did ([`Decoded::earlier`]).
#[derive(Debug, Clone, PartialEq)]
pub struct Earlier {
    pub(super) project: Project,
    pub(super) report: UpgradeReport,
}

impl Earlier {
    /// What the upgrade does.
    pub fn report(&self) -> &UpgradeReport {
        &self.report
    }
}

impl Decoded {
    /// Why the project must open read-only, if it must.
    pub fn read_only(&self) -> Option<&ReadOnly> {
        self.extras.read_only.as_ref()
    }

    /// Apply the load-time upgrade of a file an earlier build of version 2
    /// wrote (RS 8.2): [`Self::project`] becomes the upgraded survey, and
    /// what the upgrade did is returned (an empty report: the file reads
    /// the same under both rules). `None` for a file this build's rules
    /// wrote, or once applied. The history and the extras are left as they
    /// are: the caller decides what to keep.
    pub fn upgrade(&mut self) -> Option<UpgradeReport> {
        let earlier = self.earlier.take()?;
        let mut project = earlier.project;
        project.file_path = self.project.file_path.take();
        self.project = project;
        Some(earlier.report)
    }
}

#[cfg(test)]
mod tests {
    use super::ReadOnly;

    #[test]
    fn read_only_reasons_share_the_prefix_removed_by_the_banner() {
        for reason in [
            ReadOnly {
                unknown_features: vec!["future".into()],
                ..Default::default()
            },
            ReadOnly {
                unknown_content: vec!["project.future".into()],
                unknown_content_total: 1,
                ..Default::default()
            },
        ] {
            assert!(reason
                .to_string()
                .starts_with("made with a newer Stalagmight; "));
        }
    }
}
