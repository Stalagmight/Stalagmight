//! The writer: a survey project plus its [`Extras`] to canonical bytes.
//!
//! Hand-written rather than derived: the format fixes the key order, puts one
//! record per physical line, leaves out what is unset and spells every scalar
//! one way (`write.rs`), none of which a derived `Serialize` gives.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::Arc;

use chrono::{DateTime, Utc};

use crate::models::survey::{Line, Project, Shot, Station, Violation};
use crate::models::{AzimuthReference, Person, SurveyCredit};

use super::error::EncodeError;
use super::summary::Summary;
use super::tokens;
use super::types::{Extras, History, IgnoredWarning, LocalState, Mode, PushOptions, RawJson};
use super::write::{
    boolean, date, float, integer, quoted as string, signed, small, time, Obj, Output,
};
use super::{
    DecodeOptions, Limit, CONVENTIONS, DEFAULT_GENERATOR, KNOWN_FEATURES, MAX_V2_FILE_BYTES,
    PREFIX, SOLVER, VERSION,
};
use crate::models::UndoMode;

fn encode_poll(options: &DecodeOptions) -> impl Fn() -> Result<(), EncodeError> + '_ {
    let poll = options.record_poll();
    move || poll().map_err(EncodeError::Original)
}

fn check_count(limit: Limit, count: usize, options: &DecodeOptions) -> Result<(), EncodeError> {
    let max = limit.cap(&options.limits, options.max_file_bytes);
    if count > max {
        return Err(EncodeError::TooComplex { limit, max });
    }
    Ok(())
}

/// Header extensions and body extensions share the top-level namespace.
fn check_keys<'a>(
    at: &'static str,
    known: &[&str],
    members: impl IntoIterator<Item = &'a (String, RawJson)>,
) -> Result<(), EncodeError> {
    let mut seen = HashSet::new();
    for (key, _) in members {
        if known.contains(&key.as_str()) || !seen.insert(key.as_str()) {
            return Err(EncodeError::DuplicateKey {
                at,
                key: key[..key.floor_char_boundary(128)].to_owned(),
            });
        }
    }
    Ok(())
}

fn checked_requires<'a>(
    extras: &'a Extras,
    link: Option<&super::SpeleoDbLink>,
    options: &DecodeOptions,
) -> Result<Vec<&'a str>, EncodeError> {
    let mut requires: Vec<&str> = extras.requires.iter().map(String::as_str).collect();
    requires.sort_unstable();
    requires.dedup();
    let preserved = &extras.preserved;
    let count = requires.len()
        + preserved.top_header.len()
        + preserved.top_body.len()
        + preserved.summary.len()
        + preserved.project.len()
        + preserved.settings.len()
        + preserved.validation.len()
        + link.map_or(0, |_| preserved.speleodb.len());
    check_count(Limit::Preserved, count, options)?;
    check_keys(
        "the file",
        &super::local::KNOWN_TOP_KEYS,
        preserved.top_header.iter().chain(&preserved.top_body),
    )?;
    check_keys("summary", &super::summary::SUMMARY_KEYS, &preserved.summary)?;
    check_keys(
        "project",
        &["id", "name", "location", "created", "modified"],
        &preserved.project,
    )?;
    check_keys(
        "settings",
        &["validation", "surface_elevation", "azimuth"],
        &preserved.settings,
    )?;
    check_keys(
        "settings.validation",
        &[
            "warn_shot_length_min",
            "warn_shot_length_max",
            "warn_depth_change_per_shot_max",
            "warn_azimuth_deviation_max",
            "azimuth_diff_threshold",
            "pitch_diff_threshold",
            "inclination_depth_diff_threshold",
        ],
        &preserved.validation,
    )?;
    check_keys(
        "speleodb",
        &["endpoint", "project", "name", "undo_mode"],
        &preserved.speleodb,
    )?;
    Ok(requires)
}

fn check_local_counts(local: &LocalState, options: &DecodeOptions) -> Result<(), EncodeError> {
    check_count(
        Limit::Preserved,
        local.preserved.len() + local.speleodb.preserved.len(),
        options,
    )?;
    check_keys("local", &["display", "speleodb"], &local.preserved)?;
    check_keys(
        "local.speleodb",
        &[
            "base",
            "base_survey",
            "base_survey_edit",
            "unpushed",
            "last_edit",
            "last_verify",
            "unwound_from",
            "inherited_through",
        ],
        &local.speleodb.preserved,
    )?;
    let max = options.limits.display_settings;
    if local.keep_legacy_display && local.display.len() > max {
        return Err(EncodeError::MetadataLimit {
            what: "display settings",
            max,
        });
    }
    Ok(())
}

fn check_history_count(
    undo: &[RawJson],
    redo: &[RawJson],
    options: &DecodeOptions,
) -> Result<(), EncodeError> {
    let max = options.limits.history_entries;
    if undo.len() + redo.len() > max {
        return Err(EncodeError::MetadataLimit {
            what: "history entries",
            max,
        });
    }
    Ok(())
}

/// A verbatim history may be unreadable by this build. Only count replacement rows.
pub(super) fn check_rewrite_counts(extras: &Extras, keep_history: bool) -> Result<(), EncodeError> {
    let options = DecodeOptions::default();
    checked_requires(extras, extras.speleodb.as_ref(), &options)?;
    check_local_counts(&extras.local, &options)?;
    if !keep_history {
        check_history_count(&extras.history.undo, &extras.history.redo, &options)?;
    }
    Ok(())
}

/// Both import lists draw from the same limit when the file is opened.
pub fn check_import_hashes(project: &Project) -> Result<(), EncodeError> {
    check_count(
        Limit::ImportHashes,
        import_hash_count(project),
        &DecodeOptions::default(),
    )
}

fn import_hash_count(project: &Project) -> usize {
    project
        .imported_file_hashes
        .len()
        .saturating_add(project.imported_line_hashes.len())
}

/// A valid graph can still be too large to reopen after a merge.
/// Validation already bounds expanded credit people and bytes.
pub fn check_record_counts(project: &Project) -> Result<(), EncodeError> {
    check_record_counts_with_limits(project, &DecodeOptions::default())
}

/// Apply the same record budgets to an in-memory survey as to its version 2 file.
pub fn check_record_counts_with_limits(
    project: &Project,
    options: &DecodeOptions,
) -> Result<(), EncodeError> {
    let poll = encode_poll(options);
    let check = |limit, count| check_count(limit, count, options);
    check(Limit::Stations, project.stations.len())?;
    check(Limit::Lines, project.lines().len())?;
    check(Limit::Datums, project.datums.len())?;
    check(Limit::Placements, project.placements.len())?;
    check(Limit::Closures, project.closures.len())?;
    check(Limit::Sections, project.sections.len())?;
    check(Limit::ImportHashes, import_hash_count(project))?;
    let mut shots = 0usize;
    let mut hand_moves = 0usize;
    for line in project.lines() {
        poll()?;
        shots = shots.saturating_add(line.shots.len());
        hand_moves = hand_moves.saturating_add(line.hand_moves.len());
    }
    check(Limit::Shots, shots)?;
    check(Limit::HandMoves, hand_moves)?;
    // The reader charges both an archived record and every line it names.
    let mut archived = 0usize;
    for station in project.stations.values() {
        poll()?;
        archived = archived.saturating_add(station.archived.len());
        for record in &station.archived {
            poll()?;
            archived = archived.saturating_add(record.lines.len());
        }
    }
    check(Limit::Archived, archived)
}

/// What an encode did beside writing the survey.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EncodeReport {
    /// The size of the bytes returned.
    pub size: usize,
    pub history: HistoryCut,
    /// Ignored warnings left out: they name no shot of the project, or repeat
    /// a (shot, code) pair.
    pub ignores_dropped: usize,
}

/// How the history was cut for the mode.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistoryCut {
    pub undo_kept: usize,
    /// Undo entries at or before the watermark (inherited from the link).
    pub inherited_cut: usize,
    /// The oldest undo entries left out to fit a push's byte cap.
    pub size_cut: usize,
    /// The whole undo history was left out (the mode, or fail closed).
    pub undo_dropped: bool,
    pub redo_dropped: usize,
}

/// Proof that `project` passed [`Project::validate`] with zero violations, so
/// callers that already validated before encoding (`save_with`, project create)
/// do not validate the entire survey a second time inside [`encode`].
#[derive(Clone, Copy)]
pub struct ValidatedProject<'a>(&'a Project);

impl<'a> ValidatedProject<'a> {
    /// Validate `project` once and return a proof token for [`encode_validated`].
    pub fn validate(project: &'a Project) -> Result<Self, Vec<Violation>> {
        let violations = project.validate();
        if violations.is_empty() {
            Ok(Self(project))
        } else {
            Err(violations)
        }
    }

    pub(super) fn validate_with_deadline(
        project: &'a Project,
        deadline: Option<std::time::Instant>,
    ) -> Result<Self, super::DecodeError> {
        let violations = project
            .validate_with_deadline(deadline, |_| true)
            .ok_or(super::DecodeError::DeadlinePassed)?;
        if violations.is_empty() {
            Ok(Self(project))
        } else {
            Err(super::DecodeError::Invalid { violations })
        }
    }

    pub(crate) const fn project(self) -> &'a Project {
        self.0
    }
}

/// Byte spans recorded during a canonical [`encode`] pass so the caller can
/// construct a [`super::CachedV2`] in O(1) without scanning or copying the body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedLayout {
    pub(super) header_end: usize,
    pub(super) summary_value: Range<usize>,
    pub(super) project_value: Range<usize>,
    pub(super) speleodb_local: Range<usize>,
    pub(super) legacy_display: Option<Range<usize>>,
    pub(super) body: Range<usize>,
    pub(super) has_ignores: bool,
    pub(super) history: Option<Range<usize>>,
}

/// Encode `project` and `extras` as a version 2 file in `mode`.
pub fn encode(project: &Project, extras: &Extras, mode: Mode) -> Result<Vec<u8>, EncodeError> {
    encode_with_report(project, extras, mode).map(|(bytes, _)| bytes)
}

/// [`encode`], also reporting what was left out.
pub fn encode_with_report(
    project: &Project,
    extras: &Extras,
    mode: Mode,
) -> Result<(Vec<u8>, EncodeReport), EncodeError> {
    if let Some(reason) = &extras.read_only {
        return Err(EncodeError::ReadOnly(reason.clone()));
    }
    if let Some(name) = extras
        .requires
        .iter()
        .find(|name| !KNOWN_FEATURES.contains(&name.as_str()))
    {
        return Err(EncodeError::UnknownFeature { name: name.clone() });
    }
    let validated =
        ValidatedProject::validate(project).map_err(|violations| match violations.as_slice() {
            [Violation::ExpandedCreditLimit(error)] => {
                let (limit, max) = super::credit_budget::file_limit(*error);
                EncodeError::TooComplex { limit, max }
            }
            _ => EncodeError::Invalid { violations },
        })?;
    encode_validated_with_report(validated, extras, mode)
}

/// Encode an already-validated project without running [`Project::validate`] a
/// second time.
pub fn encode_validated(
    validated: ValidatedProject<'_>,
    extras: &Extras,
    mode: Mode,
) -> Result<Vec<u8>, EncodeError> {
    encode_validated_with_report(validated, extras, mode).map(|(bytes, _)| bytes)
}

/// [`encode_validated`], also returning the byte-span [`EncodedLayout`] so the
/// caller can cache the written bytes for zero-copy local rewrites.
pub fn encode_validated_with_layout(
    validated: ValidatedProject<'_>,
    extras: &Extras,
    mode: Mode,
) -> Result<(Vec<u8>, EncodeReport, EncodedLayout), EncodeError> {
    encode_validated_with_cap(validated, extras, mode, MAX_V2_FILE_BYTES as usize)
}

pub(super) fn check_file_size(size: usize, byte_cap: usize) -> Result<(), EncodeError> {
    let cap = byte_cap.min(MAX_V2_FILE_BYTES as usize);
    if size > cap {
        return Err(EncodeError::TooLarge { size, cap });
    }
    Ok(())
}

/// Encode within the caller's byte limit. A push may impose a tighter
/// limit and trim history to fit.
pub fn encode_validated_with_cap(
    validated: ValidatedProject<'_>,
    extras: &Extras,
    mode: Mode,
    byte_cap: usize,
) -> Result<(Vec<u8>, EncodeReport, EncodedLayout), EncodeError> {
    let cap = match mode {
        Mode::ForPush(options) => options.byte_cap.min(byte_cap),
        Mode::Normal | Mode::DetachedCopy => byte_cap,
    }
    .min(MAX_V2_FILE_BYTES as usize);
    let mut bytes = Vec::new();
    let options = DecodeOptions::default();
    let (report, layout) =
        match write_validated(validated, extras, mode, cap, &options, Some(&mut bytes)) {
            Err(EncodeError::TooLarge { .. }) if matches!(mode, Mode::ForPush(_)) => {
                // Report the smallest upload, including its link and framing but
                // excluding history. Count the whole file without buffering it.
                drop(bytes);
                let bare = Mode::ForPush(PushOptions {
                    keep_undo: false,
                    ..Default::default()
                });
                let (report, _) =
                    write_validated(validated, extras, bare, usize::MAX, &options, None)?;
                return Err(EncodeError::TooLarge {
                    size: report.size,
                    cap,
                });
            }
            result => result?,
        };
    Ok((bytes, report, layout))
}

/// Run the normal save checks and count the exact output without storing it.
pub fn check_validated_with_cap(
    validated: ValidatedProject<'_>,
    extras: &Extras,
    byte_cap: usize,
) -> Result<EncodeReport, EncodeError> {
    let cap = byte_cap.min(MAX_V2_FILE_BYTES as usize);
    let (report, _) = write_validated(
        validated,
        extras,
        Mode::Normal,
        cap,
        &DecodeOptions::default(),
        None,
    )?;
    Ok(report)
}

/// Salvage must prove the repaired survey fits without retaining a second
/// copy of the file just to measure it.
pub(super) fn check_salvage_output(
    validated: ValidatedProject<'_>,
    extras: &Extras,
    options: &DecodeOptions,
) -> Result<(), EncodeError> {
    // Model validation covers the default expansion limits. A caller can
    // also bound expanded credit text through the input byte allowance.
    if options.limits.credit_people < crate::models::MAX_CREDIT_PEOPLE
        || options.max_file_bytes < MAX_V2_FILE_BYTES
    {
        super::credit_budget::for_decode(options)
            .check_project(validated.project())
            .map_err(|error| {
                let (limit, max) = super::credit_budget::file_limit(error);
                EncodeError::TooComplex { limit, max }
            })?;
    }
    let cap = options.max_file_bytes.min(MAX_V2_FILE_BYTES) as usize;
    write_validated(validated, extras, Mode::Normal, cap, options, None)?;
    Ok(())
}

fn write_validated(
    validated: ValidatedProject<'_>,
    extras: &Extras,
    mode: Mode,
    cap: usize,
    options: &DecodeOptions,
    bytes: Option<&mut Vec<u8>>,
) -> Result<(EncodeReport, EncodedLayout), EncodeError> {
    if let Some(reason) = &extras.read_only {
        return Err(EncodeError::ReadOnly(reason.clone()));
    }
    if let Some(name) = extras
        .requires
        .iter()
        .find(|name| !KNOWN_FEATURES.contains(&name.as_str()))
    {
        return Err(EncodeError::UnknownFeature { name: name.clone() });
    }
    options.in_time().map_err(EncodeError::Original)?;
    let project = validated.project();
    check_record_counts_with_limits(project, options)?;
    let link = match mode {
        Mode::DetachedCopy => None,
        Mode::Normal | Mode::ForPush(_) => extras.speleodb.as_ref(),
    };
    let mut report = EncodeReport::default();
    // Compute history slices upfront so we can pre-size a single output buffer
    // once and avoid double-buffering `head` + `body` or reallocating on
    // `write_history`/`END` (OPT-04).
    let (undo, redo) = history_for(mode, extras, &mut report.history);
    const END: &[u8] = b"\"end\":true}\n";
    let mut out = if let Some(bytes) = bytes {
        bytes.reserve_exact(estimate_total(project, extras, undo, redo, mode).min(cap));
        Output::new(bytes, cap)
    } else {
        Output::counting(cap)
    };
    let (summary_value, project_value) = write_head(&mut out, project, extras, link, options)?;
    let header_end = out.len();
    if let Some(link) = link {
        write_speleodb(&mut out, link, &extras.preserved.speleodb)?;
    }
    let legacy_display = match mode {
        Mode::Normal => {
            let local = &extras.local;
            check_local_counts(local, options)?;
            let display = local.keep_legacy_display.then_some(Display::Settings);
            write_local(&mut out, local, display)?
        }
        Mode::ForPush(_) | Mode::DetachedCopy => None,
    };
    let body_start = out.len();
    write_preserved(&mut out, &extras.preserved.top_header)?;
    let records_start = out.len();
    let tail_start = write_body_records(&mut out, project, options)?;
    options.in_time().map_err(EncodeError::Original)?;
    let write_tail = |out: &mut Output<'_>, history: &[&[RawJson]]| {
        write_body_tail(out, records_start, project, extras, options, history)
    };
    let tail = write_tail(&mut out, &[undo, redo]).and_then(|dropped| {
        out.check_additional(END.len())?;
        Ok(dropped)
    });
    let undo = match mode {
        Mode::ForPush(_) => {
            let retry = !extras.ignored_warnings.is_empty() && !undo.is_empty();
            if retry && matches!(tail, Err(EncodeError::TooLarge { .. })) {
                // Dead ignores kept alive only by undo entries that would be
                // trimmed must not cause a spurious `TooLarge` refusal.
                out.truncate(tail_start);
                report.ignores_dropped = write_tail(&mut out, &[&[], &[]])?;
                report.history.size_cut = undo.len();
                &[]
            } else {
                report.ignores_dropped = tail?;
                let base = out.len() + END.len();
                let kept = fit_newest(undo, cap - base);
                report.history.size_cut = undo.len() - kept.len();
                // COR-1 / SIZE-09 / SDB-SYN-5: if byte-cap trimming dropped undo
                // entries, re-filter `ignored_warnings` against the kept undo slice
                // so dead ignores never leak into the pushed file or break fixpoint.
                if report.history.size_cut > 0
                    && (!extras.ignored_warnings.is_empty()
                        || !project.imported_file_hashes.is_sorted()
                        || !project.imported_line_hashes.is_sorted())
                {
                    out.truncate(tail_start);
                    report.ignores_dropped = write_tail(&mut out, &[kept, &[]])?;
                }
                kept
            }
        }
        Mode::Normal | Mode::DetachedCopy => {
            report.ignores_dropped = tail?;
            undo
        }
    };
    let body_end = out.len();
    report.history.undo_kept = undo.len();

    // Count only the entries this mode will emit, including any push trimming.
    check_history_count(undo, redo, options)?;
    let history_start = out.len();
    write_history(&mut out, undo, redo)?;
    let history_end = out.len();
    out.extend_from_slice(END)?;
    report.size = out.len();
    let layout = EncodedLayout {
        header_end,
        summary_value,
        project_value,
        speleodb_local: header_end..body_start,
        legacy_display,
        body: body_start..body_end,
        has_ignores: extras.ignored_warnings.len() > report.ignores_dropped,
        history: (history_end > history_start).then_some(history_start..history_end),
    };
    Ok((report, layout))
}

/// [`encode_validated`], also reporting what was left out.
pub fn encode_validated_with_report(
    validated: ValidatedProject<'_>,
    extras: &Extras,
    mode: Mode,
) -> Result<(Vec<u8>, EncodeReport), EncodeError> {
    encode_validated_with_layout(validated, extras, mode).map(|(bytes, report, _)| (bytes, report))
}

/// Estimate total encoded bytes to allocate once without reallocations (OPT-04).
fn estimate_total(
    project: &Project,
    extras: &Extras,
    undo: &[RawJson],
    redo: &[RawJson],
    mode: Mode,
) -> usize {
    let shots: usize = project.lines().iter().map(|l| l.shots.len()).sum();
    let hist_bytes: usize = undo
        .iter()
        .chain(redo.iter())
        .map(|e| e.as_str().len() + 2)
        .sum();
    let hist_est = match mode {
        Mode::ForPush(PushOptions { byte_cap, .. }) => hist_bytes.min(byte_cap),
        Mode::Normal | Mode::DetachedCopy => hist_bytes,
    };
    4096 + project.lines().len() * 128
        + project.stations.len() * 24
        + shots * 140
        + project.datums.len() * 96
        + project.closures.len() * 72
        + extras.ignored_warnings.len() * 96
        + hist_est
}

// ---------------------------------------------------------------------------
// Header members
// ---------------------------------------------------------------------------

fn write_head(
    out: &mut Output<'_>,
    project: &Project,
    extras: &Extras,
    link: Option<&super::SpeleoDbLink>,
    options: &DecodeOptions,
) -> Result<(Range<usize>, Range<usize>), EncodeError> {
    out.extend_from_slice(PREFIX.as_bytes())?;
    small(out, VERSION)?;
    out.extend_from_slice(b",\"solver\":")?;
    small(out, SOLVER)?;
    out.extend_from_slice(b",\"requires\":")?;
    strings(out, checked_requires(extras, link, options)?)?;
    out.extend_from_slice(b",\n")?;

    string(out, "conventions")?;
    out.push(b':')?;
    let mut o = Obj::open(out)?;
    for (key, value) in CONVENTIONS {
        string(o.key(key)?, value)?;
    }
    o.close()?;
    out.extend_from_slice(b",\n")?;

    string(out, "generator")?;
    out.push(b':')?;
    let generator = if extras.generator.is_empty() {
        DEFAULT_GENERATOR
    } else {
        extras.generator.as_str()
    };
    string(out, generator)?;
    out.extend_from_slice(b",\n")?;

    let summary_start = out.len() + "\"summary\":".len();
    Summary::of(project, link).write(out, &extras.preserved.summary)?;
    let summary_end = out.len();
    out.extend_from_slice(b",\n")?;

    string(out, "project")?;
    out.push(b':')?;
    let project_start = out.len();
    let mut o = Obj::open(out)?;
    if let Some(id) = &project.id {
        string(o.key("id")?, id)?;
    }
    string(o.key("name")?, &project.name)?;
    if let Some(location) = &project.location {
        string(o.key("location")?, location)?;
    }
    time(o.key("created")?, project.created_at)?;
    time(o.key("modified")?, project.modified_at)?;
    o.preserved(&extras.preserved.project)?;
    o.close()?;
    let project_end = out.len();
    out.extend_from_slice(b",\n")?;

    write_settings(out, project, extras)?;

    string(out, "counters")?;
    out.push(b':')?;
    let mut o = Obj::open(out)?;
    small(
        o.key("station")?,
        u64::from(project.counters.next_station_id),
    )?;
    small(o.key("line")?, u64::from(project.counters.next_line_id))?;
    integer(o.key("closure")?, project.counters.next_closure_id, || {
        "the closure counter".to_string()
    })?;
    small(
        o.key("section")?,
        u64::from(project.counters.next_section_id),
    )?;
    o.close()?;
    out.extend_from_slice(b",\n")?;
    Ok((summary_start..summary_end, project_start..project_end))
}

fn write_settings(
    out: &mut Output<'_>,
    project: &Project,
    extras: &Extras,
) -> Result<(), EncodeError> {
    let settings = &project.settings;
    string(out, "settings")?;
    out.push(b':')?;
    let mut o = Obj::open(out)?;
    {
        let v = &settings.validation;
        let mut vo = Obj::open(o.key("validation")?)?;
        for (key, value) in [
            ("warn_shot_length_min", v.warn_shot_length_min),
            ("warn_shot_length_max", v.warn_shot_length_max),
            (
                "warn_depth_change_per_shot_max",
                v.warn_depth_change_per_shot_max,
            ),
            ("warn_azimuth_deviation_max", v.warn_azimuth_deviation_max),
            ("azimuth_diff_threshold", v.azimuth_diff_threshold),
            ("pitch_diff_threshold", v.pitch_diff_threshold),
            (
                "inclination_depth_diff_threshold",
                v.inclination_depth_diff_threshold,
            ),
        ] {
            float(vo.key(key)?, value, || {
                format!("validation threshold {key}")
            })?;
        }
        vo.preserved(&extras.preserved.validation)?;
        vo.close()?;
    }
    if let Some(elevation) = settings.surface_elevation {
        float(o.key("surface_elevation")?, elevation, || {
            "the surface elevation".to_string()
        })?;
    }
    if let Some(reference) = &settings.default_azimuth_reference {
        azimuth(
            o.key("azimuth")?,
            reference,
            "the default azimuth reference",
        )?;
    }
    o.preserved(&extras.preserved.settings)?;
    o.close()?;
    out.extend_from_slice(b",\n")?;
    Ok(())
}

pub(super) fn write_speleodb(
    out: &mut Output<'_>,
    link: &super::SpeleoDbLink,
    preserved: &[(String, RawJson)],
) -> Result<(), EncodeError> {
    string(out, "speleodb")?;
    out.push(b':')?;
    let mut o = Obj::open(out)?;
    string(o.key("endpoint")?, &link.endpoint)?;
    string(o.key("project")?, &link.project_id)?;
    string(o.key("name")?, &link.project_name)?;
    if let Some(raw) = &link.undo_mode_raw {
        string(o.key("undo_mode")?, raw)?;
    } else if let Some(mode) = link.undo_mode {
        string(o.key("undo_mode")?, tokens::undo_mode(mode))?;
    }
    o.preserved(preserved)?;
    o.close()?;
    out.extend_from_slice(b",\n")?;
    Ok(())
}

pub(super) enum Display<'a> {
    Raw(&'a [u8]),
    Settings,
}

fn write_display(out: &mut Output<'_>, local: &LocalState) -> Result<(), EncodeError> {
    let mut obj = Obj::open(out)?;
    for (key, value) in &local.display {
        match value.as_str() {
            "true" => boolean(obj.key(key)?, true),
            "false" => boolean(obj.key(key)?, false),
            text => string(obj.key(key)?, text),
        }?;
    }
    obj.close()
}

pub(super) fn write_local(
    out: &mut Output<'_>,
    local: &LocalState,
    legacy_display: Option<Display<'_>>,
) -> Result<Option<Range<usize>>, EncodeError> {
    if local.is_empty() && legacy_display.is_none() {
        return Ok(None);
    }
    string(out, "local")?;
    out.push(b':')?;
    let mut o = Obj::open(out)?;
    let span = if let Some(display) = legacy_display {
        let bytes = o.key("display")?;
        let start = bytes.len();
        match display {
            Display::Raw(raw) => bytes.extend_from_slice(raw),
            Display::Settings => write_display(bytes, local),
        }?;
        Some(start..bytes.len())
    } else {
        None
    };
    let sync = &local.speleodb;
    if !sync.is_empty() {
        let mut s = Obj::open(o.key("speleodb")?)?;
        if let Some(base) = &sync.base_commit {
            string(s.key("base")?, base)?;
        }
        if let Some(digest) = &sync.base_survey {
            string(s.key("base_survey")?, digest)?;
        }
        if let Some(at) = sync.base_survey_edit {
            time(s.key("base_survey_edit")?, at)?;
        }
        if sync.unpushed_edits {
            boolean(s.key("unpushed")?, true)?;
        }
        if let Some(at) = sync.last_edit_at {
            time(s.key("last_edit")?, at)?;
        }
        if let Some(at) = sync.last_verify_at {
            time(s.key("last_verify")?, at)?;
        }
        if let Some(sha) = &sync.unwound_from {
            string(s.key("unwound_from")?, sha)?;
        }
        if let Some(at) = sync.inherited_through {
            time(s.key("inherited_through")?, at)?;
        }
        s.preserved(&sync.preserved)?;
        s.close()?;
    }
    o.preserved(&local.preserved)?;
    o.close()?;
    out.extend_from_slice(b",\n")?;
    Ok(span)
}

// ---------------------------------------------------------------------------
// Survey records
// ---------------------------------------------------------------------------

/// Write the survey members (`sections` through `closures`), returning the
/// offset where `ignored_warnings` and trailing members begin.
fn write_body_records(
    out: &mut Output<'_>,
    project: &Project,
    options: &DecodeOptions,
) -> Result<usize, EncodeError> {
    records(
        out,
        options,
        "sections",
        &project.sections,
        |out, section| {
            let mut o = Obj::open(out)?;
            small(o.key("id")?, u64::from(section.id))?;
            string(o.key("name")?, &section.name)?;
            string(o.key("color")?, &section.color)?;
            o.close()?;
            Ok(())
        },
    )?;
    records(
        out,
        options,
        "stations",
        project.stations.values(),
        |out, station| write_station(out, station, options),
    )?;
    write_lines(out, project, options)?;
    records(out, options, "datums", &project.datums, |out, datum| {
        let at = |what: &str| format!("datum at station {} {what}", datum.station);
        let mut o = Obj::open(out)?;
        small(o.key("station")?, u64::from(datum.station))?;
        if let Some(via) = datum.via {
            small(o.key("via")?, u64::from(via))?;
        }
        float(o.key("lat")?, datum.gps.latitude, || at("latitude"))?;
        float(o.key("lon")?, datum.gps.longitude, || at("longitude"))?;
        float(o.key("depth")?, datum.gps.depth_reference, || at("depth"))?;
        if let Some(accuracy) = datum.accuracy_m {
            float(o.key("accuracy")?, accuracy, || at("accuracy"))?;
        }
        if let Some(entrance) = datum.entrance {
            boolean(o.key("entrance")?, entrance)?;
        }
        if let Some([dx, dy]) = datum.correction {
            let b = o.key("correction")?;
            b.push(b'[')?;
            float(b, dx, || at("correction"))?;
            b.push(b',')?;
            float(b, dy, || at("correction"))?;
            b.push(b']')?;
        }
        o.close()?;
        Ok(())
    })?;
    records(
        out,
        options,
        "placements",
        &project.placements,
        |out, placement| {
            let at = || format!("placement at station {}", placement.station);
            let mut o = Obj::open(out)?;
            small(o.key("station")?, u64::from(placement.station))?;
            float(o.key("x")?, placement.x, at)?;
            float(o.key("y")?, placement.y, at)?;
            o.close()?;
            Ok(())
        },
    )?;
    records(
        out,
        options,
        "closures",
        &project.closures,
        |out, closure| {
            let mut o = Obj::open(out)?;
            integer(o.key("id")?, closure.id, || {
                format!("closure id {}", closure.id)
            })?;
            small(o.key("a")?, u64::from(closure.a))?;
            if let Some(via) = closure.a_via {
                small(o.key("a_via")?, u64::from(via))?;
            }
            small(o.key("b")?, u64::from(closure.b))?;
            if let Some(via) = closure.b_via {
                small(o.key("b_via")?, u64::from(via))?;
            }
            string(o.key("strategy")?, tokens::strategy(closure.strategy))?;
            if let Some(end) = closure.archived {
                string(o.key("archived")?, &end.to_string())?;
            }
            o.close()?;
            Ok(())
        },
    )?;
    Ok(out.len())
}

/// Import splices address hashes by position. Inspect only the two operation
/// keys so even large history entries need no changeset allocation.
fn history_touches_imports(history: &[&[RawJson]]) -> bool {
    #[derive(serde::Deserialize)]
    struct Entry {
        ops: Option<Ops>,
    }
    #[derive(serde::Deserialize)]
    struct Ops {
        file_hashes: Option<serde::de::IgnoredAny>,
        line_hashes: Option<serde::de::IgnoredAny>,
    }
    history.iter().flat_map(|entries| *entries).any(|entry| {
        serde_json::from_str::<Entry>(entry.as_str()).is_ok_and(|e| {
            e.ops
                .is_some_and(|ops| ops.file_hashes.is_some() || ops.line_hashes.is_some())
        })
    })
}

/// Write `ignored_warnings`, `imports`, and preserved unknown top-level
/// members. Returns how many ignores were left out.
fn write_body_tail(
    out: &mut Output<'_>,
    records_start: usize,
    project: &Project,
    extras: &Extras,
    options: &DecodeOptions,
    history: &[&[RawJson]],
) -> Result<usize, EncodeError> {
    let (ignores, dropped) = canonical_ignores(project, &extras.ignored_warnings, history);
    write_ignores(out, &ignores, options)?;
    if !project.imported_file_hashes.is_empty() || !project.imported_line_hashes.is_empty() {
        let preserve_order = (!project.imported_file_hashes.is_sorted()
            || !project.imported_line_hashes.is_sorted())
            && history_touches_imports(history);
        string(out, "imports")?;
        out.push(b':')?;
        let mut o = Obj::open(out)?;
        for (key, hashes) in [
            ("files", &project.imported_file_hashes),
            ("lines", &project.imported_line_hashes),
        ] {
            if hashes.is_empty() {
                continue;
            }
            let mut sorted: Vec<_> = hashes.iter().collect();
            if !preserve_order {
                sorted.sort_unstable();
            }
            let b = o.key(key)?;
            b.extend_from_slice(b"[\n")?;
            let poll = encode_poll(options);
            for (i, hash) in sorted.into_iter().enumerate() {
                poll()?;
                if i > 0 {
                    b.extend_from_slice(b",\n")?;
                }
                string(b, hash)?;
            }
            b.extend_from_slice(b"\n]")?;
        }
        o.close()?;
        out.extend_from_slice(b",\n")?;
    }
    // A known body member separates these extensions from header extensions.
    if out.len() == records_start && !extras.preserved.top_body.is_empty() {
        out.extend_from_slice(super::local::EMPTY_STATIONS)?;
    }
    write_preserved(out, &extras.preserved.top_body)?;
    Ok(dropped)
}

fn write_preserved(out: &mut Output<'_>, members: &[(String, RawJson)]) -> Result<(), EncodeError> {
    for (key, value) in members {
        string(out, key)?;
        out.push(b':')?;
        out.extend_from_slice(value.as_str().as_bytes())?;
        out.extend_from_slice(b",\n")?;
    }
    Ok(())
}

pub(super) fn write_ignores(
    out: &mut Output<'_>,
    ignores: &[&IgnoredWarning],
    options: &DecodeOptions,
) -> Result<(), EncodeError> {
    check_count(Limit::IgnoredWarnings, ignores.len(), options)?;
    records(out, options, "ignored_warnings", ignores, |out, warning| {
        let mut o = Obj::open(out)?;
        string(o.key("shot")?, &warning.shot)?;
        string(o.key("code")?, &warning.code)?;
        time(o.key("at")?, warning.at)?;
        if let Some(comment) = &warning.comment {
            string(o.key("comment")?, comment)?;
        }
        o.close()?;
        Ok(())
    })
}

/// The ignores the file holds: those naming a shot of the project or one
/// `history` can bring back ([`super::ignores`]), sorted by (shot, code,
/// time, comment), one per (shot, code).
pub(super) fn canonical_ignores<'a>(
    project: &Project,
    ignores: &'a [IgnoredWarning],
    history: &[&[RawJson]],
) -> (Vec<&'a IgnoredWarning>, usize) {
    let mut kept = super::ignores::reachable(project, ignores, history);
    kept.sort();
    kept.dedup_by(|b, a| a.shot == b.shot && a.code == b.code);
    let dropped = ignores.len() - kept.len();
    (kept, dropped)
}

/// `"key":[\n rec,\n rec\n],\n`, omitted when empty.
fn records<T>(
    out: &mut Output<'_>,
    options: &DecodeOptions,
    key: &str,
    items: impl IntoIterator<Item = T>,
    mut write: impl FnMut(&mut Output<'_>, T) -> Result<(), EncodeError>,
) -> Result<(), EncodeError> {
    let mut iter = items.into_iter().peekable();
    if iter.peek().is_none() {
        return Ok(());
    }
    string(out, key)?;
    out.extend_from_slice(b":[\n")?;
    let poll = encode_poll(options);
    for (i, item) in iter.enumerate() {
        poll()?;
        if i > 0 {
            out.extend_from_slice(b",\n")?;
        }
        write(out, item)?;
    }
    out.extend_from_slice(b"\n],\n")?;
    Ok(())
}

/// Charge existing survey records before any repair can multiply a name.
/// The final encode accounts for the complete header and remaining extras.
pub(super) fn survey_budget(
    project: &Project,
    options: &DecodeOptions,
) -> Result<Output<'static>, EncodeError> {
    let mut out = Output::counting(options.max_file_bytes.min(MAX_V2_FILE_BYTES) as usize);
    write_body_records(&mut out, project, options)?;
    Ok(out)
}

pub(super) fn station_prefix(
    out: &mut Output<'_>,
    id: crate::models::StationId,
    name: &str,
) -> Result<(), EncodeError> {
    out.push(b'[')?;
    small(out, u64::from(id))?;
    out.push(b',')?;
    string(out, name)
}

fn write_station(
    out: &mut Output<'_>,
    station: &Station,
    options: &DecodeOptions,
) -> Result<(), EncodeError> {
    station_prefix(out, station.id, &station.name)?;
    if station.comment.is_some() || station.external.is_some() || !station.archived.is_empty() {
        out.push(b',')?;
        let mut o = Obj::open(out)?;
        if let Some(comment) = &station.comment {
            string(o.key("comment")?, comment)?;
        }
        if let Some(external) = &station.external {
            string(o.key("external")?, external)?;
        }
        if !station.archived.is_empty() {
            let b = o.key("archived")?;
            b.push(b'[')?;
            let poll = encode_poll(options);
            for (i, record) in station.archived.iter().enumerate() {
                poll()?;
                if i > 0 {
                    b.push(b',')?;
                }
                let mut r = Obj::open(b)?;
                small(r.key("id")?, u64::from(record.id))?;
                string(r.key("name")?, &record.name)?;
                if let Some(comment) = &record.comment {
                    string(r.key("comment")?, comment)?;
                }
                if let Some(external) = &record.external {
                    string(r.key("external")?, external)?;
                }
                if let Some(into) = record.into {
                    small(r.key("into")?, u64::from(into))?;
                }
                if !record.lines.is_empty() {
                    let l = r.key("lines")?;
                    l.push(b'[')?;
                    for (j, line) in record.lines.iter().enumerate() {
                        poll()?;
                        if j > 0 {
                            l.push(b',')?;
                        }
                        small(l, u64::from(*line))?;
                    }
                    l.push(b']')?;
                }
                r.close()?;
            }
            b.push(b']')?;
        }
        o.close()?;
    }
    out.push(b']')?;
    Ok(())
}

fn write_lines(
    out: &mut Output<'_>,
    project: &Project,
    options: &DecodeOptions,
) -> Result<(), EncodeError> {
    if project.lines().is_empty() {
        return Ok(());
    }
    let credits = write_credits(out, project, options)?;
    string(out, "lines")?;
    out.extend_from_slice(b":[\n")?;
    let poll = encode_poll(options);
    for (i, line) in project.lines().iter().enumerate() {
        poll()?;
        if i > 0 {
            out.extend_from_slice(b",\n")?;
        }
        let shared = credits.line_default(line);
        write_line_header(out, line, shared, options)?;
        for (index, shot) in line.shots.iter().enumerate() {
            poll()?;
            out.extend_from_slice(b",\n")?;
            let credit = credits.index(shot);
            write_shot(out, line, index, shot, credit, shared)?;
        }
    }
    out.extend_from_slice(b"\n],\n")?;
    Ok(())
}

fn write_line_header(
    out: &mut Output<'_>,
    line: &Line,
    shared: Option<u64>,
    options: &DecodeOptions,
) -> Result<(), EncodeError> {
    let mut o = Obj::open(out)?;
    small(o.key("id")?, u64::from(line.id))?;
    if let Some(name) = &line.name {
        string(o.key("name")?, name)?;
    }
    string(o.key("color")?, &line.color)?;
    string(o.key("direction")?, tokens::direction(line.direction))?;
    float(o.key("sigma_scale")?, line.quality, || {
        format!("sigma_scale of line {}", line.id)
    })?;
    if let Some(section) = line.section_id {
        small(o.key("section")?, u64::from(section))?;
    }
    if let Some(reference) = &line.azimuth_reference {
        azimuth(
            o.key("azimuth")?,
            reference,
            &format!("azimuth reference of line {}", line.id),
        )?;
    }
    if let Some(surveyor) = &line.legacy_surveyor {
        string(o.key("surveyor")?, surveyor)?;
    }
    if let Some(day) = line.legacy_date {
        date(o.key("date")?, day)?;
    }
    if let Some(credit) = shared {
        small(o.key("credit")?, credit)?;
    }
    small(o.key("start")?, u64::from(line.start))?;
    if !line.hand_moves.is_empty() {
        let b = o.key("hand")?;
        b.push(b'[')?;
        let poll = encode_poll(options);
        for (i, (station, [dx, dy, dz])) in line.hand_moves.iter().enumerate() {
            poll()?;
            if i > 0 {
                b.push(b',')?;
            }
            b.push(b'[')?;
            small(b, u64::from(*station))?;
            for value in [dx, dy, dz] {
                b.push(b',')?;
                float(b, *value, || {
                    format!("hand move of line {} at station {station}", line.id)
                })?;
            }
            b.push(b']')?;
        }
        b.push(b']')?;
    }
    o.close()?;
    Ok(())
}

fn write_shot(
    out: &mut Output<'_>,
    line: &Line,
    index: usize,
    shot: &Shot,
    credit: Option<u64>,
    shared: Option<u64>,
) -> Result<(), EncodeError> {
    let at = |field: &str| format!("{field} of shot {index} of line {}", line.id);
    out.push(b'[')?;
    string(out, &shot.uuid)?;
    out.push(b',')?;
    small(out, u64::from(shot.to))?;
    for (field, value) in [
        ("length", shot.length),
        ("azimuth_in", shot.azimuth_in),
        ("azimuth_out", shot.azimuth_out),
        ("depth_in", shot.depth_in),
        ("depth_out", shot.depth_out),
    ] {
        out.push(b',')?;
        float(out, value, || at(field))?;
    }
    let lrud = [shot.left, shot.right, shot.up, shot.down];
    let keep = lrud.iter().rposition(Option::is_some).map_or(0, |p| p + 1);
    for (field, value) in ["left", "right", "up", "down"].iter().zip(&lrud[..keep]) {
        out.push(b',')?;
        match value {
            Some(v) => float(out, *v, || at(field))?,
            None => out.extend_from_slice(b"null")?,
        }
    }
    let credit_differs = credit != shared;
    if tokens::kind(shot.kind).is_some()
        || shot.pitch_in.is_some()
        || shot.pitch_out.is_some()
        || shot.temperature.is_some()
        || shot.marker_index.is_some()
        || shot.comment.is_some()
        || credit_differs
    {
        out.push(b',')?;
        let mut o = Obj::open(out)?;
        if let Some(token) = tokens::kind(shot.kind) {
            string(o.key("kind")?, token)?;
        }
        if let Some(v) = shot.pitch_in {
            float(o.key("pitch_in")?, v, || at("pitch_in"))?;
        }
        if let Some(v) = shot.pitch_out {
            float(o.key("pitch_out")?, v, || at("pitch_out"))?;
        }
        if let Some(v) = shot.temperature {
            float(o.key("temperature")?, v, || at("temperature"))?;
        }
        if let Some(marker) = shot.marker_index {
            small(o.key("marker")?, u64::from(marker))?;
        }
        if let Some(comment) = &shot.comment {
            string(o.key("comment")?, comment)?;
        }
        if credit_differs {
            match credit {
                Some(credit) => small(o.key("credit")?, credit)?,
                None => o.key("credit")?.extend_from_slice(b"null")?,
            }
        }
        o.close()?;
    }
    out.push(b']')?;
    Ok(())
}

/// All shot credits stay alive for the entire write. Reusing an allocation
/// only requires a pointer lookup, even for a large team shared across lines.
#[derive(Default)]
struct CreditIndex(HashMap<*const SurveyCredit, u64>);

impl CreditIndex {
    fn index(&self, shot: &Shot) -> Option<u64> {
        shot.credit.as_ref().map(|c| self.0[&Arc::as_ptr(c)])
    }

    /// Absence counts as a value. Break ties by the first shot carrying it.
    fn line_default(&self, line: &Line) -> Option<u64> {
        let first = self.index(line.shots.first()?);
        if line.shots.iter().all(|shot| self.index(shot) == first) {
            return first;
        }
        let mut counts = HashMap::new();
        for (i, shot) in line.shots.iter().enumerate() {
            let entry = counts
                .entry(self.index(shot))
                .or_insert((0usize, std::cmp::Reverse(i)));
            entry.0 += 1;
        }
        counts
            .into_iter()
            .max_by_key(|(_, rank)| *rank)
            .and_then(|(id, _)| id)
    }
}

/// Assign indices before choosing line defaults so a later, more common
/// team cannot displace the team on the first shot.
fn write_credits(
    out: &mut Output<'_>,
    project: &Project,
    options: &DecodeOptions,
) -> Result<CreditIndex, EncodeError> {
    let mut index = CreditIndex::default();
    let mut values = HashMap::new();
    let mut ordered = Vec::new();
    let poll = encode_poll(options);
    for line in project.lines() {
        poll()?;
        for shot in &line.shots {
            poll()?;
            let Some(credit) = &shot.credit else { continue };
            index.0.entry(Arc::as_ptr(credit)).or_insert_with(|| {
                *values.entry(credit.storage_key()).or_insert_with(|| {
                    let id = ordered.len() as u64;
                    ordered.push(credit.as_ref());
                    id
                })
            });
        }
    }
    check_count(Limit::CreditPeople, ordered.len(), options)?;
    records(out, options, "credits", ordered, |out, credit| {
        write_credit(out, credit, options)
    })?;
    Ok(index)
}

fn write_credit(
    out: &mut Output<'_>,
    credit: &SurveyCredit,
    options: &DecodeOptions,
) -> Result<(), EncodeError> {
    let mut o = Obj::open(out)?;
    for (key, people) in [
        ("surveyors", &credit.surveyors),
        ("explorers", &credit.explorers),
    ] {
        if people.is_empty() {
            continue;
        }
        let b = o.key(key)?;
        b.push(b'[')?;
        let poll = encode_poll(options);
        for (i, person) in people.iter().enumerate() {
            poll()?;
            if i > 0 {
                b.push(b',')?;
            }
            write_person(b, person)?;
        }
        b.push(b']')?;
    }
    if let Some(day) = credit.date {
        date(o.key("date")?, day)?;
    }
    o.close()?;
    Ok(())
}

fn write_person(out: &mut Output<'_>, person: &Person) -> Result<(), EncodeError> {
    let mut o = Obj::open(out)?;
    string(o.key("name")?, &person.name)?;
    if let Some(email) = &person.email {
        string(o.key("email")?, email)?;
    }
    o.close()?;
    Ok(())
}

fn azimuth(
    out: &mut Output<'_>,
    reference: &AzimuthReference,
    what: &str,
) -> Result<(), EncodeError> {
    let mut o = Obj::open(out)?;
    string(o.key("north")?, tokens::north(reference.north))?;
    float(o.key("correction")?, reference.correction, || {
        format!("correction of {what}")
    })?;
    let (source, epoch) = tokens::source(reference.source);
    string(o.key("source")?, source)?;
    if let Some(epoch) = epoch {
        signed(o.key("epoch")?, i64::from(epoch))?;
    }
    o.close()?;
    Ok(())
}

fn strings<'a>(
    out: &mut Output<'_>,
    items: impl IntoIterator<Item = &'a str>,
) -> Result<(), EncodeError> {
    out.push(b'[')?;
    for (i, item) in items.into_iter().enumerate() {
        if i > 0 {
            out.push(b',')?;
        }
        string(out, item)?;
    }
    out.push(b']')?;
    Ok(())
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

/// The undo and redo entries `mode` writes (before a push's byte cut).
fn history_for<'a>(
    mode: Mode,
    extras: &'a Extras,
    cut: &mut HistoryCut,
) -> (&'a [RawJson], &'a [RawJson]) {
    let History { undo, redo } = &extras.history;
    let sync = &extras.local.speleodb;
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
            let prefix = match watermark {
                Some(at) => inherited_prefix(undo, at).ok(),
                None => sync.unwound_from.is_none().then_some(0),
            };
            // An ambiguous boundary cannot safely identify any local entries.
            let Some(inherited) = prefix.filter(|_| options.keep_undo && allowed) else {
                cut.undo_dropped = !undo.is_empty();
                return (&[], &[]);
            };
            cut.inherited_cut = inherited;
            (&undo[inherited..], &[])
        }
        Mode::DetachedCopy => {
            let inherited = match (sync.inherited_through, &sync.unwound_from) {
                (Some(watermark), _) => inherited_prefix(undo, watermark).ok(),
                (None, Some(_)) => None,
                (None, None) => Some(0),
            };
            if let Some(n) = inherited {
                cut.inherited_cut = n;
                // PRIV-01 / H1: `redo` is a LIFO stack where `redo.last()` is
                // the next redo step applied to the current state. Keep only a
                // contiguous suffix anchored at `redo.last()` so an inherited
                // prerequisite step is never dropped while keeping steps built
                // on top of it.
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
                // An ambiguous extent: the copy keeps no undo or redo (fail closed, PRIV-01).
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
            .filter_map(|entry| {
                extract_top_level_time(entry.as_str())
                    .and_then(|text| super::write::parse_time(&text))
            })
            .max()
    }
}

/// True when `entry` carries a valid `"t"` timestamp strictly after `watermark`.
fn entry_after_watermark(entry: &RawJson, watermark: DateTime<Utc>) -> bool {
    extract_top_level_time(entry.as_str())
        .and_then(|text| super::write::parse_time(&text))
        .is_some_and(|at| at > watermark)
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
pub(super) fn inherited_prefix(
    undo: &[RawJson],
    watermark: DateTime<Utc>,
) -> Result<usize, String> {
    let mut previous: Option<DateTime<Utc>> = None;
    let mut inherited = 0;
    for (index, entry) in undo.iter().enumerate() {
        let stamp = extract_top_level_time(entry.as_str());
        let is_inherited = match stamp {
            None if previous.is_some() => {
                return Err(format!(
                    "undo entry {index} has no time after a timed entry"
                ))
            }
            None => true,
            Some(text) => {
                let Some(at) = super::write::parse_time(&text) else {
                    return Err(format!("undo entry {index} has a malformed time {text:?}"));
                };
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
fn fit_newest(undo: &[RawJson], room: usize) -> &[RawJson] {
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

pub(super) fn write_history(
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
