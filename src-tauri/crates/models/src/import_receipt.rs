use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Backend-authoritative summary of what an import command actually did, so the
/// frontend can show a receipt without re-deriving counts the backend already
/// computed (and, for the converter-level warnings below, cannot derive at all).
///
/// These warnings are DISTINCT from `CommandResult::warnings` and must never be
/// pushed through `CommandResult::with_warning`: that path stamps `code:
/// "SYSTEM"`, which the frontend's deferred-save-failure handling
/// (`saveFeedback.ts`) keys on exactly - mixing receipt warnings into it would
/// make an unrelated import-quality note look like the deferred-save failure the
/// #92/#104 contract exists to surface.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ImportReceipt {
    pub source_format: String,
    pub file_name: String,
    pub lines_found: u32,
    pub lines_imported: u32,
    pub shot_count: u32,
    pub closures_requested: u32,
    pub closures_created: u32,
    pub unit_conversion: Option<String>,
    pub warnings: Vec<String>,
    /// Notice-level lines, distinct from `warnings`: they never change the
    /// receipt's toast-vs-dialog routing (`presentImportReceipt`,
    /// `saveFeedback.ts`), unlike a non-empty `warnings`. Currently used for
    /// the "N lines are not connected to a zero datum" line the import
    /// dialogs add when the orphan-placement pass found nothing to suggest
    /// (#446). `#[serde(default)]` so an older cached/replayed payload
    /// without this field still deserializes instead of rejecting the whole
    /// receipt.
    #[serde(default)]
    pub info: Vec<String>,
    /// Name of the line a zero datum was created on during this import
    /// (F12c), or `None` if no zero datum was created. `#[serde(default)]`
    /// for the same replay/cache back-compat reason as `info`.
    #[serde(default)]
    pub zero_datum_created: Option<String>,
    /// One entry per line this import lost or could not connect (#814):
    /// lines the project refused and left out, and lines imported without
    /// their placement. Apart from `warnings` because they are what the user
    /// most needs to read: the receipt shows every one, above the warnings,
    /// and never folds them behind Details. `None` when there are none;
    /// optional on the wire so every existing receipt stays valid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line_problems: Option<Vec<String>>,
    /// GPS fixes of the file set on their stations, next to the zero datums
    /// that placed the survey (#765). Absent when there were none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub gps_fixes_restored: Option<u32>,
}

/// Make a file-controlled string fit to cross IPC and be rendered as UI text: drop
/// control characters and the Unicode bidi overrides (which can visually reorder the
/// sentence, or the dialog title, printed around them), then clamp to `max_chars` on
/// a char boundary - never a raw byte slice.
///
/// Every string this guards comes from a file this app was handed, and one of them
/// (the adoption's receipt `file_name`) comes from a zip entry inside an archive
/// downloaded from a server, so "untrusted" is literal rather than theoretical.
///
/// Lives here, beside [`ImportReceipt`], because the fields it guards are that
/// struct's: `parsers::tml::sanitize_unit_label` is one caller with its own clamp,
/// `decorate_receipt` (every importer, not just Ariane) is the other.
pub fn sanitize_display_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{200e}' | '\u{200f}')
        })
        .take(max_chars)
        .collect()
}

impl ImportReceipt {
    /// The receipt for an import that landed NOTHING: zero lines, zero
    /// shots, no closures. Every text field is a placeholder the importer's
    /// `decorate_receipt` fills in, including the warnings that say why the
    /// file produced nothing - which is the entire reason an empty import
    /// still carries a receipt.
    pub fn empty() -> Self {
        Self {
            source_format: String::new(),
            file_name: String::new(),
            lines_found: 0,
            lines_imported: 0,
            shot_count: 0,
            closures_requested: 0,
            closures_created: 0,
            unit_conversion: None,
            warnings: Vec::new(),
            info: Vec::new(),
            zero_datum_created: None,
            line_problems: None,
            gps_fixes_restored: None,
        }
    }

    /// Keep at most this many individual warnings before folding the rest
    /// into a single summary entry.
    pub const MAX_WARNINGS: usize = 50;
    /// Clamp each warning string to this many characters.
    pub const MAX_WARNING_LEN: usize = 300;

    /// Cap, sanitize, and clamp `warnings`, `line_problems`, and `info` so a
    /// hostile or malformed import file can neither inflate the receipt into an
    /// unbounded IPC payload nor smuggle control characters / Unicode bidi
    /// overrides into rendered UI text.
    pub fn cap_warnings(&mut self) {
        cap_entries(&mut self.warnings, "warning");
        if let Some(problems) = self.line_problems.as_mut() {
            cap_entries(problems, "line");
        }
        cap_entries(&mut self.info, "note");
    }

    /// Push a warning into a bounded per-line buffer (at most `MAX_WARNINGS`
    /// distinct entries plus an optional `"... and N more warning(s)"` tail).
    /// Keeps parser memory O(MAX_WARNINGS) on large hostile files while
    /// preserving exact overflow totals when buffers are merged into a receipt.
    pub fn push_capped_warning(entries: &mut Vec<String>, warning: String) {
        let kept = entries.len().min(Self::MAX_WARNINGS);
        if entries[..kept].iter().any(|existing| existing == &warning) {
            return;
        }
        if entries.len() < Self::MAX_WARNINGS {
            entries.push(warning);
            return;
        }
        let prior = entries
            .get(Self::MAX_WARNINGS)
            .and_then(|tail| parse_overflow_tail(tail, "warning"))
            .unwrap_or(0);
        let next = prior.saturating_add(1);
        let tail = format!(
            "... and {next} more warning{}",
            if next == 1 { "" } else { "s" }
        );
        if entries.len() > Self::MAX_WARNINGS {
            entries[Self::MAX_WARNINGS] = tail;
        } else {
            entries.push(tail);
        }
    }

    /// Recognize a trailing `"... and N more warning(s)"` entry emitted by
    /// [`Self::push_capped_warning`] or [`Self::cap_warnings`].
    pub fn parse_warning_overflow_tail(entry: &str) -> Option<usize> {
        parse_overflow_tail(entry, "warning")
    }
}

/// Recognize an overflow tail previously emitted by [`cap_entries`] so a second
/// cap (for example `decorate_receipt` prepending converter warnings after
/// `receipt_of` already capped execute warnings) preserves the true total of
/// omitted entries instead of dropping the earlier count.
fn parse_overflow_tail(entry: &str, noun: &str) -> Option<usize> {
    let rest = entry.strip_prefix("... and ")?;
    let (digits, suffix) = rest.split_once(" more ")?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let count: usize = digits.parse().ok()?;
    if count == 0 {
        return None;
    }
    let expected = if count == 1 {
        noun.to_string()
    } else {
        format!("{noun}s")
    };
    (suffix == expected).then_some(count)
}

/// At most [`ImportReceipt::MAX_WARNINGS`] of `entries` (the rest folded into
/// one "... and N more {noun}s" entry), each sanitized against control chars
/// and Unicode bidi overrides and clamped to [`ImportReceipt::MAX_WARNING_LEN`]
/// chars on a char boundary.
fn cap_entries(entries: &mut Vec<String>, noun: &str) {
    let prior_overflow = entries
        .last()
        .and_then(|last| parse_overflow_tail(last, noun))
        .unwrap_or(0);
    if prior_overflow > 0 {
        entries.pop();
    }
    if entries.len() > ImportReceipt::MAX_WARNINGS || prior_overflow > 0 {
        let truncated = entries.len().saturating_sub(ImportReceipt::MAX_WARNINGS);
        let overflow = truncated.saturating_add(prior_overflow);
        entries.truncate(ImportReceipt::MAX_WARNINGS);
        entries.push(format!(
            "... and {overflow} more {noun}{}",
            if overflow == 1 { "" } else { "s" }
        ));
    }
    for entry in entries.iter_mut() {
        *entry = sanitize_display_text(entry, ImportReceipt::MAX_WARNING_LEN);
    }
}
