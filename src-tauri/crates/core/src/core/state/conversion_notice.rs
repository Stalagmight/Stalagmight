//! The conversion notice: what opening an older file changed that a line
//! shows, and the banner's view of it (demo issue I-5). What the frozen
//! 0.6.0 reader's own load changed counts too ([`LoadChanges`]): a merge torn
//! between two datum-placed pieces opened into a loop closure, a closure
//! merged, a line moved. Two routes raise the notice:
//! a 0.6.0 (SQLite) file converted to version 2 (plan 7.2.10, C4, UR2;
//! review findings UX-1, UX-3), and a version 2 file an earlier build wrote,
//! upgraded to kept and archived stations (plan 2026-11-23 RS 8.2).
//!
//! The banner is one short lead, the frontend's, chosen by
//! [`ConversionNoticeView::source`] ("Converted from the old file format.",
//! "Upgraded from an earlier version 2 file."), then only what applies, each a
//! short clause with its count ([`ConversionNoticeView::changes`]), then, when
//! the file now shows a station under another station's name or hides a
//! comment, the frontend's sentence that Detach Line from Station or Remove
//! Closure brings each back ([`ConversionNoticeView::brings_back`]), then ONE
//! sentence on saving that is true for the file's state ([`ConversionFile`]).
//! The frontend knows when a later save converts the file
//! (`CommandResult::legacy_converted`), so the banner never promises a save
//! that already happened. A long list goes behind a Details disclosure
//! ([`ConversionNoticeView::details`]), grouped by line.
//!
//! A notice that says the SURVEY changed (what the load changed, or a station
//! that moved, changed depth or lost its place; not a name or a comment) is
//! an unsaved change of the open project ([`ConversionNotice::changes_survey`],
//! `FileState::conversion_unsaved`), and a warning in an Add's receipt.
//!
//! A clause that names stations or lines carries the same words as prose
//! parts too ([`ConversionNoticeView::change_parts`],
//! [`ConversionNoticeView::detail_parts`], RS-PROSE): each clause is worded
//! with marked names (`prose::mark`, the parts' words bounded by the same
//! `text()` as the plain clause) and split when the view is built.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::core::command::MAX_FILE_NAME_LEN;
use crate::models::prose::{self, ProsePart, ProseStation};
use crate::models::{sanitize_display_text, LineId, StationId};
use crate::persistence::migrate::{
    IdentityChanges, LoadChanges, MigratedExtras, MigrationReport, NameChange, OpenedMerge,
    StationShown, Verification,
};
use crate::persistence::stalx_v2::UpgradeReport;

/// What a converted file's notice says about saving, and where the original
/// is (the banner's last sentence). Also what a save that converted the open
/// project reports (`CommandResult::legacy_converted`: `saved` or
/// `saved_as_new_file`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../bindings/")]
pub enum ConversionFile {
    /// Converted in memory only: the next save writes the new format and
    /// keeps the original (Recent Projects, Restore an earlier copy).
    NotYetSaved,
    /// The project file is in the new format, the original kept in the
    /// backups folder: this session's save, or a Recents rename or a SpeleoDB
    /// link strip of the closed file before this open.
    Saved,
    /// A Save As wrote the new format to another file; the older file is
    /// left as it was.
    SavedAsNewFile,
    /// A SpeleoDB revision converted on download: this computer's copy is
    /// already converted, and the original revision is unchanged on SpeleoDB
    /// (Revision history).
    Downloaded,
    /// A file open read-only (made with a newer Stalagmight) is shown
    /// converted, but never saved: the file itself stays as it is, local or
    /// downloaded.
    ReadOnly,
}

/// Which older file the notice is about (the banner's lead).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../bindings/")]
pub enum ConversionSource {
    /// A 0.6.0 (SQLite) file, converted to version 2 (plan 7.2).
    #[default]
    OldFormat,
    /// A version 2 file an earlier build wrote, upgraded to kept and archived
    /// stations (plan 2026-11-23 RS 8.2). Named explicitly: serde's
    /// `snake_case` puts no underscore before a digit (`earlier_version2`)
    /// while ts-rs's does, and the frontend reads the TS spelling (RS-FX6).
    #[serde(rename = "earlier_version_2")]
    EarlierVersion2,
}

/// The conversion notice as the banner shows it (`take_conversion_notice`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "../../bindings/")]
pub struct ConversionNoticeView {
    /// Which older file was converted: the banner's lead.
    pub source: ConversionSource,
    /// What the conversion changed that a line shows, one short clause each,
    /// worded with its count ("the merge of Main / 4 and Side / 3, 12.04 m
    /// apart, is now a loop closure", "1 station moved by 0.40 m", "3 stations
    /// moved by up to 2.50 m", "Side / 0 is now shown as Main / 12", "Side / 2
    /// is now shown as 2a", "the comment of Side / 0 is hidden"), in this
    /// order: what the load changed in the survey, moves, depth changes,
    /// stations not placed, then what lines show differently, by line. Never
    /// empty.
    pub changes: Vec<String>,
    /// Every change of the load's, every station shown differently, every
    /// hidden comment and every loop closure that keeps both names, grouped
    /// by line, when there are more than `changes` spells out (it then counts
    /// them), for a Details disclosure; empty otherwise.
    pub details: Vec<String>,
    /// `changes` as prose parts (RS-PROSE), index-aligned: entry `i` holds
    /// the parts of `changes[i]`, its words with each station and line it
    /// names as a part the banner draws as a pill (`prose::plain` of them is
    /// `changes[i]`, byte for byte), or is empty when that clause names
    /// nothing (a count, a move). The parts name the converted project by
    /// stable ids (line ids, Station IDs), never a slot.
    #[serde(default)]
    pub change_parts: Vec<Vec<ProsePart>>,
    /// `details` as prose parts, index-aligned the same way.
    #[serde(default)]
    pub detail_parts: Vec<Vec<ProsePart>>,
    /// Whether the banner says that Detach Line from Station or Remove
    /// Closure brings back each station now shown under another station's
    /// name and each hidden comment.
    pub brings_back: bool,
    /// Whether a merge became a loop closure: the banner then says why, and
    /// that Remove Closure, then Merge Stations joins the two stations again
    /// (the Merge tool refuses a pair a closure still joins).
    #[serde(default)]
    pub merges_opened: bool,
    /// Whether the open project counts as modified because of this
    /// conversion ([`ConversionNotice::changes_survey`]) and no save has
    /// written it yet: the status bar says so and every exit asks.
    #[serde(default)]
    pub unsaved: bool,
    /// Whether the new format is on disk yet, and where the original is.
    pub file: ConversionFile,
}

/// The notice an upgrade shows when it changed what the user sees (plan
/// 7.2.10, G4, C4; RS 8.2 and 8.3): what the 0.6.0 load itself changed in the
/// survey (a merge opened, a closure merged, a line moved), stations moved in
/// plan (a torn legacy
/// merge collapsed, or an unexplained raw difference), stations whose depth
/// changed (a snap's derived alignment changed a depth tie, or an
/// unexplained one), stations the conversion could not place, or what a line
/// shows (a junction's kept station, a loop closure's kept end, a letter, a
/// hidden comment, a closure left showing both names). Computed View
/// differences never raise it (C4).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ConversionNotice {
    pub(crate) source: ConversionSource,
    pub(crate) slots_moved: usize,
    pub(crate) max_displacement_m: f64,
    /// Slots whose depth changed beyond the 1e-9 m tolerance, and by how much
    /// at most (review finding D-migration-upgrade-6).
    pub(crate) depth_changed: usize,
    pub(crate) max_depth_change_m: f64,
    /// Slots with no finite migrated position.
    pub(crate) unplaced: usize,
    pub(crate) unexplained: usize,
    credit_fields_truncated: usize,
    datums_dropped_invalid: usize,
    /// What the 0.6.0 load changed before the conversion (survey content:
    /// shown, never logged).
    pub(crate) load: LoadChanges,
    /// What lines show differently (survey content: shown, never logged).
    pub(crate) changes: IdentityChanges,
    /// Where the unconverted original is, which the notice tells the user.
    pub(crate) original: ConversionOriginal,
}

/// Where the original of a converted file is kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum ConversionOriginal {
    /// A local file: converted in memory, written by its first save, which
    /// keeps the original in the backups folder (Recent Projects: Restore an
    /// earlier copy).
    #[default]
    LocalFile,
    /// A SpeleoDB revision downloaded into the cache: the cache copy is
    /// already converted when it opens, and no local backup is made; the
    /// original is the revision itself, unchanged on the server (Revision
    /// history).
    SpeleoDbRevision,
}

/// How many entries of what lines show differently the banner lists in its
/// sentence; more are counted there and listed behind Details. What the load
/// changed comes first and takes one of the places. It is named only when it is
/// one change: each is a long clause with two stations.
pub(crate) const NAMES_INLINE: usize = 3;

/// The clause of a notice whose only difference is an unexplained one.
const SOMETHING_CHANGED: &str = "some stations are placed differently than in the old version";

/// `1 {one}` or `{n} {many}`.
fn count(n: usize, one: &str, many: &str) -> String {
    if n == 1 {
        format!("1 {one}")
    } else {
        format!("{n} {many}")
    }
}

/// "by 0.40 m" for one station, "by up to 2.50 m" for several.
fn by(n: usize, metres: f64) -> String {
    if n == 1 {
        format!("by {metres:.2} m")
    } else {
        format!("by up to {metres:.2} m")
    }
}

/// File text, bounded and stripped of bidi controls like every receipt
/// string.
fn text(s: &str) -> String {
    sanitize_display_text(s, MAX_FILE_NAME_LEN)
}

/// A station the notice names, marked (RS-PROSE): `line / name` when
/// `line` is given, else `name`, words already bounded ([`text`]), coloured
/// by `line_id`, with its Station ID.
fn station_marked(
    line_id: Option<LineId>,
    line: Option<String>,
    name: String,
    identity: StationId,
) -> String {
    prose::mark(&ProsePart::Station(ProseStation {
        text: match &line {
            Some(line) => format!("{line} / {name}"),
            None => name.clone(),
        },
        line_id,
        context: line,
        name,
        home_line: None,
        loop_end: None,
        station_id: Some(identity),
        slot: None,
    }))
}

/// "Side / 0 is now shown as Main / 12" (the slot shows another station, the
/// line it belongs to named first), "Side / 2 is now shown as 2a" (a letter):
/// the line as the converted project names it, the name the file showed
/// there, the name it shows now. Marked: both stations are parts.
fn rename_clause(change: &NameChange) -> String {
    let to = match (&change.kept_line, change.lettered) {
        (Some(line), false) => station_marked(
            change.kept_line_id,
            Some(text(line)),
            text(&change.to),
            change.to_identity,
        ),
        // A letter: the same station on the slot's line.
        (_, true) => station_marked(
            Some(change.line_id),
            None,
            text(&change.to),
            change.to_identity,
        ),
        _ => station_marked(None, None, text(&change.to), change.to_identity),
    };
    format!(
        "{} is now shown as {to}",
        station_marked(
            Some(change.line_id),
            Some(text(&change.line)),
            text(&change.from),
            change.from_identity,
        )
    )
}

/// A station the load changed something at, as the file named it. Marked.
fn shown_marked(station: &StationShown) -> String {
    station_marked(
        Some(station.line_id),
        Some(text(&station.line)),
        text(&station.name),
        station.identity,
    )
}

/// "the merge of Main / 4 and Side / 3, 12.04 m apart, is now a loop closure".
fn opened_clause(merge: &OpenedMerge) -> String {
    format!(
        "the merge of {} and {}, {:.2} m apart, is now a loop closure",
        shown_marked(&merge.a),
        shown_marked(&merge.b),
        merge.apart_m
    )
}

/// Every change of the load's, worded: the merges it opened, the closures it
/// merged, the lines it moved. Marked.
fn load_entries(load: &LoadChanges) -> Vec<String> {
    let opened = load.merges_opened.iter().map(opened_clause);
    let merged = load.closures_merged.iter().map(|(a, b)| {
        format!(
            "the loop closure between {} and {}, their only connection, is now a merge",
            shown_marked(a),
            shown_marked(b)
        )
    });
    let moved = load.lines_moved.iter().map(|line| {
        format!(
            "{} moved by {:.2} m to meet the station it is connected to",
            prose::mark(&prose::line_part(
                Some(line.line_id),
                &text(&line.line),
                false
            )),
            line.moved_m
        )
    });
    opened.chain(merged).chain(moved).collect()
}

/// `A`, `A and B`, `A, B and C`.
fn and_list(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [init @ .., last] => format!("{} and {last}", init.join(", ")),
    }
}

/// One station whose comment is hidden, with every line it showed it on
/// (RS-FX6: one station on two lines hides one comment, said once).
struct HiddenByIdentity<'a> {
    station: &'a str,
    identity: StationId,
    lines: Vec<(LineId, &'a str)>,
}

/// The hidden comments of `changes` by identity, in order of first
/// appearance (line order, then chain order).
fn hidden_by_identity(changes: &IdentityChanges) -> Vec<HiddenByIdentity<'_>> {
    let mut out: Vec<(StationId, HiddenByIdentity<'_>)> = Vec::new();
    for c in &changes.comments_hidden {
        match out.iter_mut().find(|(id, _)| *id == c.identity) {
            Some((_, entry)) => {
                if !entry.lines.iter().any(|(_, l)| *l == c.line.as_str()) {
                    entry.lines.push((c.line_id, &c.line));
                }
            }
            None => out.push((
                c.identity,
                HiddenByIdentity {
                    station: &c.station,
                    identity: c.identity,
                    lines: vec![(c.line_id, &c.line)],
                },
            )),
        }
    }
    out.into_iter().map(|(_, entry)| entry).collect()
}

/// "the comment of Side / 0 is hidden", or for a station shown on several
/// lines "the comment of M4 on Main and Annex is hidden". Marked: the
/// station and the lines are parts.
fn hidden_clause(hidden: &HiddenByIdentity<'_>) -> String {
    match hidden.lines.as_slice() {
        [(line_id, line)] => format!(
            "the comment of {} is hidden",
            station_marked(
                Some(*line_id),
                Some(text(line)),
                text(hidden.station),
                hidden.identity,
            )
        ),
        lines => format!(
            "the comment of {} on {} is hidden",
            station_marked(None, None, text(hidden.station), hidden.identity),
            and_list(
                &lines
                    .iter()
                    .map(|(id, l)| prose::mark(&prose::line_part(Some(*id), &text(l), false)))
                    .collect::<Vec<_>>()
            )
        ),
    }
}

/// A closure end as the notice names it: its words bounded ([`text`]), its
/// parts when they say exactly those words.
fn closure_end(words: &str, parts: &[ProsePart]) -> String {
    let bounded = text(words);
    if bounded == words && prose::plain(parts) == words && parts.iter().any(ProsePart::is_name) {
        parts
            .iter()
            .map(|part| {
                if part.is_name() {
                    prose::mark(part)
                } else {
                    part.text().to_owned()
                }
            })
            .collect()
    } else {
        bounded
    }
}

/// Every entry of `changes` worded, grouped by line (its names, then the
/// hidden comments first seen on it), then the closures that keep both
/// names. Marked (RS-PROSE): [`ConversionNotice::view`] splits them.
fn identity_entries(changes: &IdentityChanges) -> Vec<String> {
    let mut out = Vec::new();
    let hidden = hidden_by_identity(changes);
    for line in &changes.lines {
        out.extend(
            changes
                .names
                .iter()
                .filter(|c| &c.line == line)
                .map(rename_clause),
        );
        out.extend(
            hidden
                .iter()
                .filter(|h| h.lines.first().map(|(_, l)| *l) == Some(line.as_str()))
                .map(hidden_clause),
        );
    }
    out.extend(changes.closures_keep_both.iter().map(|c| {
        format!(
            "the loop closure between {} and {} keeps both names",
            closure_end(&c.a, &c.a_parts),
            closure_end(&c.b, &c.b_parts)
        )
    }));
    out
}

impl ConversionNotice {
    /// [`Self::of`] plus what the 0.6.0 load changed in the survey and what a
    /// 0.6.0 file's lines show differently (RS 8.3). A notice also when
    /// nothing moved but something visible changed (review finding UX-1,
    /// U-P1-2).
    pub(crate) fn of_migration(
        report: &MigrationReport,
        migrated: &MigratedExtras,
    ) -> Option<Self> {
        let (load, changes) = (&migrated.load_changes, &migrated.changes);
        Self::of(&report.verification)
            .or_else(|| {
                (!load.is_empty()
                    || !changes.is_empty()
                    || report.credit_fields_truncated > 0
                    || report.datums_dropped_invalid > 0)
                    .then(|| Self::nothing(ConversionSource::OldFormat))
            })
            .map(|notice| Self {
                credit_fields_truncated: report.credit_fields_truncated,
                datums_dropped_invalid: report.datums_dropped_invalid,
                load: load.clone(),
                changes: changes.clone(),
                ..notice
            })
    }

    /// Survey changes include lost credit text, changed connections and
    /// moved or missing stations. Display-only differences stay informational.
    pub(crate) fn changes_survey(&self) -> bool {
        !self.load.is_empty()
            || self.credit_fields_truncated > 0
            || self.datums_dropped_invalid > 0
            || self.slots_moved > 0
            || self.depth_changed > 0
            || self.unplaced > 0
            || self.unexplained > 0
    }

    /// The notice of an earlier version 2 file's upgrade (RS 8.2): what its
    /// lines show differently, if anything. Nothing moves.
    pub(crate) fn of_upgrade(report: &UpgradeReport) -> Option<Self> {
        (!report.changes.is_empty()).then(|| Self {
            changes: report.changes.clone(),
            ..Self::nothing(ConversionSource::EarlierVersion2)
        })
    }

    /// A notice with nothing to say yet.
    fn nothing(source: ConversionSource) -> Self {
        Self {
            source,
            slots_moved: 0,
            max_displacement_m: 0.0,
            depth_changed: 0,
            max_depth_change_m: 0.0,
            unplaced: 0,
            unexplained: 0,
            credit_fields_truncated: 0,
            datums_dropped_invalid: 0,
            load: LoadChanges::default(),
            changes: IdentityChanges::default(),
            original: ConversionOriginal::LocalFile,
        }
    }

    /// The same notice for a SpeleoDB revision the cache got converted.
    pub(crate) fn downloaded(self) -> Self {
        Self {
            original: ConversionOriginal::SpeleoDbRevision,
            ..self
        }
    }

    pub(crate) fn of(verification: &Verification) -> Option<Self> {
        let moved = verification.moved();
        let depth = verification.depth_changed();
        let notice = Self {
            slots_moved: moved.slots,
            max_displacement_m: moved.max_displacement_m,
            depth_changed: depth.slots,
            max_depth_change_m: depth.max_displacement_m,
            unplaced: verification.unplaced(),
            unexplained: verification.mismatches.len(),
            ..Self::nothing(ConversionSource::OldFormat)
        };
        (notice.slots_moved > 0
            || notice.depth_changed > 0
            || notice.unplaced > 0
            || notice.unexplained > 0)
            .then_some(notice)
    }

    /// What a source an Add .stalx or a Merge Projects read was converted
    /// with, counted and named nowhere (RS 8.2, 8.3): the copy renumbers its
    /// lines and Station IDs, so the banner's "Side / 0" would not match
    /// what the user then sees. The banner's order; never empty.
    pub(crate) fn counts(&self) -> Vec<String> {
        let mut out = self.load_counts();
        out.extend(self.split_clause());
        out.extend(self.datum_clause());
        out.extend(self.credit_clause());
        out.extend(self.geometry_clauses());
        out.extend(self.identity_counts());
        if out.is_empty() {
            out.push(SOMETHING_CHANGED.to_owned());
        }
        out
    }

    /// What the load changed, counted by kind. No commas: an Add's note joins
    /// its clauses with them.
    fn load_counts(&self) -> Vec<String> {
        let load = &self.load;
        let mut out = Vec::new();
        match load.merges_opened.len() {
            0 => {}
            1 => out.push(format!(
                "1 merge of stations {:.2} m apart is now a loop closure",
                load.max_apart_m()
            )),
            n => out.push(format!(
                "{n} merges of stations up to {:.2} m apart are now loop closures",
                load.max_apart_m()
            )),
        }
        match load.closures_merged.len() {
            0 => {}
            n => out.push(count(
                n,
                "loop closure that was the only connection between its stations is now a merge",
                "loop closures that were the only connection between their stations are now merges",
            )),
        }
        match load.lines_moved.len() {
            0 => {}
            n => out.push(format!(
                "{} moved {} to meet the {} connected to",
                count(n, "line", "lines"),
                by(n, load.max_moved_m()),
                if n == 1 {
                    "station it is"
                } else {
                    "stations they are"
                }
            )),
        }
        out
    }

    fn split_clause(&self) -> Vec<String> {
        let mut out = Vec::new();
        if self.load.split_lines > 0 {
            out.push(count(
                self.load.split_lines,
                "line was split where shots were missing",
                "lines were split where shots were missing",
            ));
        }
        if self.load.trimmed_lines > 0 {
            out.push(count(
                self.load.trimmed_lines,
                "line is missing its first shots",
                "lines are missing their first shots",
            ));
        }
        if self.load.dropped_station_rows > 0 {
            out.push(count(
                self.load.dropped_station_rows,
                "station record was dropped because its shot was missing",
                "station records were dropped because their shots were missing",
            ));
        }
        out
    }

    fn datum_clause(&self) -> Option<String> {
        (self.datums_dropped_invalid > 0).then(|| {
            count(
                self.datums_dropped_invalid,
                "GPS datum was dropped because its coordinates or depth reference were invalid",
                "GPS datums were dropped because their coordinates or depth references were invalid",
            )
        })
    }

    fn credit_clause(&self) -> Option<String> {
        (self.credit_fields_truncated > 0).then(|| {
            count(
                self.credit_fields_truncated,
                "name or email address in survey credits was shortened to fit the file format",
                "names or email addresses in survey credits were shortened to fit the file format",
            )
        })
    }

    /// The moves, depth changes and stations not placed, one clause each.
    fn geometry_clauses(&self) -> Vec<String> {
        let mut out = Vec::new();
        if self.slots_moved > 0 {
            out.push(format!(
                "{} moved {}",
                count(self.slots_moved, "station", "stations"),
                by(self.slots_moved, self.max_displacement_m)
            ));
        }
        if self.depth_changed > 0 {
            out.push(format!(
                "{} changed depth {}",
                count(self.depth_changed, "station", "stations"),
                by(self.depth_changed, self.max_depth_change_m)
            ));
        }
        if self.unplaced > 0 {
            out.push(format!(
                "{} could not be placed",
                count(self.unplaced, "station", "stations")
            ));
        }
        out
    }

    /// What lines show differently, counted by kind.
    fn identity_counts(&self) -> Vec<String> {
        let identity = &self.changes;
        [
            (
                identity.shown_as_other(),
                "station is now shown under another station's name",
                "stations are now shown under another station's name",
            ),
            (
                identity.lettered(),
                "station now has a letter suffix",
                "stations now have a letter suffix",
            ),
            (
                hidden_by_identity(identity).len(),
                "station's comment is now hidden",
                "stations' comments are now hidden",
            ),
            (
                identity.closures_keep_both.len(),
                "loop closure keeps both names",
                "loop closures keep both names",
            ),
        ]
        .into_iter()
        .filter(|(n, _, _)| *n > 0)
        .map(|(n, one, many)| count(n, one, many))
        .collect()
    }

    /// The banner's view. `saved`: the project file is already in the new
    /// format (a closed file's Recents rename or link strip upgraded it
    /// before this open); ignored for a downloaded revision.
    pub(crate) fn view(&self, saved: bool) -> ConversionNoticeView {
        let mut details = Vec::new();
        let load = load_entries(&self.load);
        let names_left = NAMES_INLINE - load.len().min(1);
        let mut changes = if load.len() > 1 {
            details.extend(load);
            self.load_counts()
        } else {
            load
        };
        changes.extend(self.split_clause());
        changes.extend(self.datum_clause());
        changes.extend(self.credit_clause());
        changes.extend(self.geometry_clauses());
        let entries = identity_entries(&self.changes);
        if entries.len() > names_left {
            changes.extend(self.identity_counts());
            details.extend(entries);
        } else {
            changes.extend(entries);
        }
        if changes.is_empty() {
            // `of`, `of_migration` and `of_upgrade` raise no notice without
            // one of the counts above; never "0 stations moved" all the same.
            changes.push(SOMETHING_CHANGED.to_owned());
        }
        let identity = &self.changes;
        let file = match (self.original, saved) {
            (ConversionOriginal::SpeleoDbRevision, _) => ConversionFile::Downloaded,
            (ConversionOriginal::LocalFile, false) => ConversionFile::NotYetSaved,
            (ConversionOriginal::LocalFile, true) => ConversionFile::Saved,
        };
        let (changes, change_parts) = split_clauses(&changes);
        let (details, detail_parts) = split_clauses(&details);
        ConversionNoticeView {
            source: self.source,
            changes,
            details,
            change_parts,
            detail_parts,
            brings_back: identity.shown_as_other() > 0 || !identity.comments_hidden.is_empty(),
            merges_opened: !self.load.merges_opened.is_empty(),
            unsaved: false,
            file,
        }
    }
}

/// Each (possibly marked) clause split into its plain words and its parts,
/// index-aligned; a clause that names nothing has none.
fn split_clauses(clauses: &[String]) -> (Vec<String>, Vec<Vec<ProsePart>>) {
    clauses.iter().map(|clause| prose::split(clause)).unzip()
}
