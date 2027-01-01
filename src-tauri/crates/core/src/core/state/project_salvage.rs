//! Salvage (plan 6.6): the recovery dialog's "Attempt Repair" and "Export
//! Salvageable Data" on a file the load refused.
//!
//! A version 2 file that parses but breaks the survey's invariants is refused
//! by the load ("cannot be opened normally") and the recovery dialog offers
//! salvage. [`stalx_v2::decode_salvage`] repairs a copy of the model in memory
//! (drop dangling references, give an anchorless piece a placement, break a
//! cycle into a `Batch` closure, ...), and lists the first repairs:
//!
//! - "Attempt Repair" keeps the damaged file as `<name>.stalx.backup` (the
//!   next free `.backup.N`; "Restore from Backup" lists it) and writes the
//!   repaired project in its place, guarded against a change since the read,
//!   so the dialog's "Open" opens the repaired project at the path Recents,
//!   a SpeleoDB link and the user already know (0.6.0 repaired in place after
//!   the same numbered backup). The history is dropped: its entries describe
//!   the survey before the repair. A SpeleoDB-managed copy is marked as having
//!   unpushed edits: it no longer matches the revision it was based on.
//! - "Export Salvageable Data" writes nothing: it returns the repaired project
//!   as canonical version 2 JSON (a file that opens once renamed to `.stalx`),
//!   with the repairs listed as warnings.
//!
//! A legacy SQLite file keeps 0.6.0's SQLite repair (`recovery::repair_copy`),
//! run on a private copy and only on a file the open refuses for damage: never
//! on one that opens, on one this build cannot convert (it is not damaged), or
//! on one whose schema is not known to be harmless. The repaired copy takes the
//! original's place only when the open accepts it and the original has not
//! changed meanwhile; otherwise nothing is written. Its export rebuilds what
//! can be read into a new project and returns that as version 2 JSON too. It is
//! only ever exported: what is missing cannot always be named, so it must not
//! take the project's place.
//!
//! The open project needs neither: the load refuses an invalid file and every
//! edit validates before it commits, so there is nothing to repair in it (0.6.0's
//! integrity banner and its Repair are gone).

use std::path::Path;
use std::sync::MutexGuard;
use std::time::{Duration, Instant};

use super::conversion_notice::ConversionNotice;
use super::project_io::{generator, same_file};
use super::project_load::{decode_error, legacy_timed_out, sniff_error};
use super::project_restore::name;
use super::AppState;
use crate::core::loading::clamp_quoted_error;
use crate::models::survey::Project;
use crate::persistence::legacy_copy::PrivateCopy;
use crate::persistence::migrate::{LegacyError, MigrateError};
use crate::persistence::recovery::CopyRepair;
use crate::persistence::schema_verdict::{describe_refused, SchemaVerdict};
use crate::persistence::stalx_v2::{
    self, decode_salvage_with_options, encode, read_v2_or_sniff, write_atomic_keeping_temps,
    DecodeOptions, Extras, Fingerprint, Guard, Mode, SalvageReport, SniffedRead,
    MAX_PROJECT_FILE_BYTES,
};
use crate::persistence::{recovery, RepairResult, SalvagedData};

/// How many repairs a message lists before it says how many more there are.
const LISTED: usize = 5;

fn salvage_options() -> DecodeOptions {
    DecodeOptions {
        deadline: Some(Instant::now() + Duration::from_mins(1)),
        ..DecodeOptions::default()
    }
}

impl AppState {
    /// The recovery dialog's "Attempt Repair" on the file at `path` (see the
    /// module docs). `Err` means nothing was written and says why; an `Ok`
    /// with `success: false` means the file could not be rebuilt (nothing
    /// written either, unless the legacy SQLite repair ran).
    pub fn repair_project_file(&self, path: &Path) -> Result<RepairResult, String> {
        if self
            .open_file_path()
            .is_some_and(|open| same_file(&open, path))
        {
            return Err(format!(
                "Not repaired: {} is open in Stalagmight. Close it, then repair.",
                name(path)
            ));
        }
        match read_v2_or_sniff(path, MAX_PROJECT_FILE_BYTES)
            .map_err(|e| format!("Repair failed: {}", sniff_error(path, &e).message))?
        {
            SniffedRead::V2 { bytes, modified } => {
                let fingerprint = Fingerprint::of(&bytes, modified);
                let _not_open = self.hold_closed(path)?;
                repair_v2(
                    path,
                    &bytes,
                    &fingerprint,
                    &salvage_options(),
                    &self.display_persist,
                )
            }
            SniffedRead::Legacy => self.repair_legacy(path),
            SniffedRead::InvalidVersion { found } => Err(format!(
                "Repair failed: {}",
                decode_error(path, &stalx_v2::DecodeError::UnsupportedVersion { found }).message
            )),
            SniffedRead::Unknown { .. } => {
                Err("Repair failed: this is not a Stalagmight project file".to_string())
            }
        }
    }

    /// Keep the file at `path` from being opened while the guard is held, or
    /// refuse when it is open or a load is running.
    fn hold_closed(&self, path: &Path) -> Result<MutexGuard<'_, Option<Project>>, String> {
        let project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let is_open = project
            .as_ref()
            .and_then(|p| p.file_path.as_deref())
            .is_some_and(|open| same_file(open, path));
        let is_loading = self
            .active_loading
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some();
        if is_open || is_loading {
            return Err(format!(
                "Not repaired: {} is open in Stalagmight. Close it, then repair.",
                name(path)
            ));
        }
        Ok(project)
    }

    /// 0.6.0's SQLite repair on a private copy of the file at `path`, judged by
    /// the open: see the module docs for when it runs and what it may write.
    fn repair_legacy(&self, path: &Path) -> Result<RepairResult, String> {
        let adjustment = self.get_config().closure_adjustment;
        let open = |file: &Path| {
            crate::persistence::migrate::migrate_path_for_app(file, &adjustment).map(|_| ())
        };
        let copy = match recovery::copy_for_repair(path) {
            Ok(copy) => copy,
            Err(verdict) => return Ok(schema_refusal(&verdict)),
        };
        if let Some(unrepaired) = legacy_without_repair(open(&copy.path()).as_ref()) {
            return Ok(unrepaired);
        }
        let original = match recovery::repair_copy(&copy) {
            CopyRepair::Repaired { original } => original,
            CopyRepair::Newer(newer) => return Err(format!("Repair failed: {newer}")),
            CopyRepair::Refused(verdict) => return Ok(schema_refusal(&verdict)),
            CopyRepair::Failed(why) => {
                return Ok(unwritten(&format!(
                    "The file is too damaged to repair in place ({}).",
                    clamp_quoted_error(&why)
                )))
            }
        };
        if let Err(e) = open(&copy.path()) {
            tracing::warn!(
                class = e.class(),
                "The repaired legacy copy still does not open"
            );
            return Ok(unwritten(&format!(
                "A repair was tried on a copy, but the project still cannot be opened ({}).",
                clamp_quoted_error(&e.to_string())
            )));
        }
        let _not_open = self.hold_closed(path)?;
        install_repaired(path, &copy, &original)
    }

    /// The recovery dialog's "Export Salvageable Data" for the file at `path`:
    /// whatever can be read, never written back.
    pub fn salvage_project_file(path: &Path) -> Result<SalvagedData, String> {
        // Bounded like every other read of a project: a larger file is refused
        // before it is read into memory, and legacy/unknown files never buffer
        // the whole file.
        match read_v2_or_sniff(path, MAX_PROJECT_FILE_BYTES)
            .map_err(|e| format!("Salvage failed: {}", sniff_error(path, &e).message))?
        {
            SniffedRead::V2 { bytes, .. } => salvage_v2(path, &bytes),
            SniffedRead::Legacy => salvage_legacy(path),
            SniffedRead::InvalidVersion { found } => Err(format!(
                "Salvage failed: {}",
                decode_error(path, &stalx_v2::DecodeError::UnsupportedVersion { found }).message
            )),
            SniffedRead::Unknown { .. } => {
                Err("Salvage failed: this is not a Stalagmight project file".to_string())
            }
        }
    }
}

/// The repaired project's file content: the file's own extras, this build as
/// the generator, no history (it describes the survey before the repair).
fn repaired_bytes(project: &Project, report: &SalvageReport) -> Result<Vec<u8>, String> {
    let mut extras: Extras = report.extras.clone().unwrap_or_default();
    extras.generator = generator();
    extras.read_only = None;
    if report.recycled_ids {
        extras.local.display.clear();
    } else if report.renumbered_sections {
        extras.local.display.remove("hiddenSections");
    }
    // The first writable open will migrate these preferences into app data.
    extras.local.keep_legacy_display = !extras.local.display.is_empty();
    if extras.speleodb.is_some() {
        extras.local.speleodb.unwound_from = None;
        extras.local.speleodb.unpushed_edits = true;
        extras.local.speleodb.last_edit_at = Some(chrono::Utc::now());
    }
    encode(project, &extras, Mode::Normal).map_err(|e| e.to_string())
}

/// The repairs, in words, `LISTED` at most.
fn repairs_text(report: &SalvageReport) -> String {
    let mut text = report
        .repairs
        .iter()
        .take(LISTED)
        .map(|repair| clamp_quoted_error(&repair.to_string()))
        .collect::<Vec<_>>()
        .join("; ");
    if let Some(more) = report.repair_count().checked_sub(LISTED).filter(|n| *n > 0) {
        text.push_str(" (and ");
        text.push_str(&more.to_string());
        text.push_str(" more)");
    }
    text
}

/// The sentence a repair adds when the damaged file was one an earlier build
/// of version 2 wrote: the repaired survey is also upgraded to kept stations
/// (plan 2026-11-23 RS 8.2), which shows some stations differently.
fn upgrade_text(report: &SalvageReport) -> Option<String> {
    let upgrade = report.upgrade.as_ref().filter(|u| !u.is_empty())?;
    let shown = upgrade.changes.names.len();
    Some(if shown == 0 {
        "It was also upgraded from an earlier version 2 file.".to_string()
    } else {
        format!(
            "It was also upgraded from an earlier version 2 file: {shown} station name(s) are \
             shown differently; Detach Line from Station or Remove Closure brings a station \
             back."
        )
    })
}

/// Why salvage could not rebuild the project.
fn unrepairable(report: &SalvageReport) -> String {
    if let Some(error) = &report.error {
        return clamp_quoted_error(&error.to_string());
    }
    let mut text = format!(
        "{} problem(s) could not be repaired",
        report.remaining.len()
    );
    for (i, violation) in report.remaining.iter().take(LISTED).enumerate() {
        text.push_str(if i == 0 { ": " } else { "; " });
        text.push_str(&violation.to_string());
    }
    clamp_quoted_error(&text)
}

fn repair_v2(
    path: &Path,
    bytes: &[u8],
    fingerprint: &Fingerprint,
    options: &DecodeOptions,
    display: &super::display_persist::DisplayPersistHandle,
) -> Result<RepairResult, String> {
    let (project, report) = decode_salvage_with_options(bytes, options);
    if report
        .extras
        .as_ref()
        .is_some_and(|extras| extras.read_only.is_some())
    {
        return Err(
            "Repair failed: the file was made with a newer Stalagmight, which can repair it \
             without losing what this version does not understand"
                .to_string(),
        );
    }
    if let Some(error) = &report.error {
        // A direct repair request must respect the same limits as an open.
        let refusal = decode_error(path, error);
        if refusal.code != "CORRUPT" {
            return Err(format!(
                "Repair failed: {} Nothing was changed.",
                refusal.message
            ));
        }
    }
    let Some(mut project) = project else {
        tracing::warn!(
            repairs = report.repair_count(),
            remaining = report.remaining.len(),
            "Salvage could not rebuild the project"
        );
        return Ok(RepairResult {
            success: false,
            backup_path: String::new(),
            message: format!(
                "Repair could not rebuild the project ({}). Nothing was changed. Try Restore \
                 from Backup or Export Salvageable Data instead.",
                unrepairable(&report)
            ),
        });
    };
    if report.repairs.is_empty() {
        return Ok(RepairResult {
            success: true,
            backup_path: String::new(),
            message: "The project opens normally: nothing needed repairing.".to_string(),
        });
    }
    let private = super::project_io::is_under_cache_root(path);
    if private {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            super::project_io::create_private_parent_dir(parent)
                .map_err(|e| format!("Repair failed: {e}"))?;
        }
    }
    let write = if private {
        stalx_v2::write_atomic_keeping_temps_private
    } else {
        write_atomic_keeping_temps
    };
    let mut result = install_repaired_v2(
        path,
        bytes,
        fingerprint,
        &mut project,
        &report,
        options.deadline,
        write,
    )?;
    if report.recycled_ids || report.renumbered_sections {
        let keys =
            super::display_store::DisplayKeys::for_project(project.id.as_deref(), Some(path));
        if let Err(error) = display.reset_after_repair(&keys, report.recycled_ids) {
            tracing::warn!(%error, "Could not reset view settings after repair");
            result
                .message
                .push_str(" Some saved view settings could not be reset.");
        }
    }
    Ok(result)
}

// A restored plan file identifies the survey by its creation instant alone.
fn rotate_identity(project: &mut Project) {
    project.id = Some(uuid::Uuid::new_v4().to_string());
    let now = chrono::Utc::now();
    project.created_at = if now == project.created_at {
        now + chrono::TimeDelta::nanoseconds(1)
    } else {
        now
    };
    project.modified_at = project.created_at;
}

/// Install only a complete repair, checking the deadline after encoding and
/// keeping the survey and its matching dive plans together on failure.
fn install_repaired_v2(
    path: &Path,
    bytes: &[u8],
    fingerprint: &Fingerprint,
    project: &mut Project,
    report: &SalvageReport,
    deadline: Option<Instant>,
    write: impl FnOnce(&Path, &[u8], Guard<'_>) -> Result<Fingerprint, stalx_v2::WriteError>,
) -> Result<RepairResult, String> {
    project.file_path = None;
    let old_owner = crate::persistence::plnx::PlanOwner::of(project);
    if report.recycled_ids {
        rotate_identity(project);
    } else {
        project.touch();
    }
    let repaired = repaired_bytes(project, report).map_err(|e| format!("Repair failed: {e}"))?;
    if deadline.is_some_and(|end| Instant::now() >= end) {
        return Err("Repair took too long. Nothing was changed.".into());
    }
    let backup = recovery::create_numbered_backup_from_bytes(path, bytes).map_err(|e| {
        format!(
            "Repair failed: could not keep a copy of {} before repairing it ({e})",
            name(path)
        )
    })?;
    let plans = if report.recycled_ids {
        let prepare = stalx_v2::check_unchanged(path, fingerprint)
            .map_err(|e| e.to_string())
            .and_then(|()| super::dive_plan::back_up_dive_plans(path, &old_owner));
        match prepare {
            Ok(plans) => plans,
            Err(error) => {
                let _ = std::fs::remove_file(&backup);
                return Err(format!("Repair failed: {error}"));
            }
        }
    } else {
        None
    };
    if let Err(e) = write(path, &repaired, Guard::Expect(fingerprint)) {
        if let Err(cleanup) = std::fs::remove_file(&backup) {
            tracing::warn!(error = %cleanup, path = ?backup, "could not remove the unused repair backup");
        }
        if let Some((original, saved)) = plans {
            if crate::persistence::plnx::PlnxStore::rollback_backup(&original, &saved).is_err() {
                return Err(format!(
                    "Repair failed: {e}. Your dive plans are backed up as {}.",
                    name(&saved)
                ));
            }
        }
        return Err(format!("Repair failed: {e}"));
    }
    tracing::info!(
        path = ?path,
        repairs = report.repair_count(),
        purpose = "repair a project the load refused",
        "Repaired the project in place; the damaged original is kept"
    );
    let mut message = format!(
        "Repair succeeded: {} fix(es): {}. The damaged original is kept as {}.",
        report.repair_count(),
        repairs_text(report),
        name(&backup)
    );
    if report.recycled_ids {
        use std::fmt::Write as _;
        message.push_str(" The new project ID resets view settings saved under the old ID.");
        if let Some((_, saved)) = plans {
            let _ = write!(
                message,
                " Your dive plans were backed up as {} to keep their pins from pointing to different stations.",
                name(&saved)
            );
        } else if let Some(saved) = super::dive_plan::previous_dive_plan_backup(path, &old_owner) {
            let _ = write!(
                message,
                " A matching dive plan backup already exists as {}.",
                name(&saved)
            );
        }
    }
    if let Some(upgraded) = upgrade_text(report) {
        message.push(' ');
        message.push_str(&upgraded);
    }
    Ok(RepairResult {
        success: true,
        backup_path: backup.display().to_string(),
        message,
    })
}

/// Put the repaired copy in the place of the file at `path`, whose damaged
/// content `original` holds whole and which is kept as a numbered backup.
pub(super) fn install_repaired(
    path: &Path,
    copy: &PrivateCopy,
    original: &Path,
) -> Result<RepairResult, String> {
    let failed = |why: String| format!("Repair failed: {why}. Nothing was changed.");
    let read = |file: &Path| {
        stalx_v2::read_capped(file, MAX_PROJECT_FILE_BYTES)
            .map_err(|e| failed(format!("could not read the repaired copy ({e})")))
    };
    let (whole, repaired) = (read(original)?, read(&copy.path())?);
    if !copy.source_unchanged() {
        return Err(failed(format!(
            "{} was changed by another program meanwhile",
            name(path)
        )));
    }
    let backup = recovery::create_numbered_backup_of(path, original).map_err(|e| {
        failed(format!(
            "could not keep a copy of {} before repairing it ({e})",
            name(path)
        ))
    })?;
    if let Err(failure) = super::legacy_upgrade::replace_legacy(path, &whole, copy, &repaired) {
        let e = failure.error;
        // Redundant when nothing was written; its bytes are the file's, or were
        // until another program replaced them.
        if failure.settled.is_none() {
            if let Err(cleanup) = std::fs::remove_file(&backup) {
                tracing::warn!(error = %cleanup, path = ?backup, "could not remove the unused repair backup");
            }
            return Err(failed(e.to_string()));
        }
        tracing::warn!(error = %e, backup = ?backup, "Could not install the repaired copy; the backup is kept");
        return Err(format!(
            "Repair failed: {e}. A copy of the damaged original is kept as {}.",
            name(&backup)
        ));
    }
    tracing::info!(
        path = ?path,
        purpose = "repair a legacy project the load refused",
        "Repaired the project in place; the damaged original is kept"
    );
    Ok(RepairResult {
        success: true,
        backup_path: backup.display().to_string(),
        message: format!(
            "The project opens again. The damaged original is kept as {}.",
            name(&backup)
        ),
    })
}

/// A repair that wrote nothing, because of `why` (a sentence).
fn unwritten(why: &str) -> RepairResult {
    RepairResult {
        success: false,
        backup_path: String::new(),
        message: format!(
            "{why} Your file was not changed. Try Restore from Backup, or Export Salvageable \
             Data to save what can still be read."
        ),
    }
}

/// The file could not be read: nothing is known about it.
fn not_read(why: &str) -> RepairResult {
    RepairResult {
        success: false,
        backup_path: String::new(),
        message: recovery::not_read(&clamp_quoted_error(why)),
    }
}

/// Why the repair ran nothing on a file with this schema.
fn schema_refusal(verdict: &SchemaVerdict) -> RepairResult {
    match verdict {
        SchemaVerdict::Hostile(refused) => {
            tracing::warn!(
                what = refused.what,
                "Not repairing a file with a refused schema"
            );
            RepairResult {
                success: false,
                backup_path: String::new(),
                message: format!(
                    "This file contains {}. Stalagmight never creates these, so another program \
                     changed the file, and repairing it could let it run its own database \
                     commands. The file was not changed. Try Restore from Backup.",
                    describe_refused(refused)
                ),
            }
        }
        SchemaVerdict::Unreadable(why) => {
            tracing::warn!(error = %why, "Not repairing a file whose schema cannot be read");
            unwritten(
                "The part of the file that lists its tables is damaged, so a repair is not safe.",
            )
        }
        SchemaVerdict::TryAgain(why) => not_read(why),
        // Never passed: a clean schema is repaired.
        SchemaVerdict::Clean => unwritten("The file could not be repaired."),
    }
}

/// The repair's answer without a repair, from what the open said: a file that
/// opens, that this build cannot convert, that it refuses as unsafe or that
/// could not be read is never repaired. `None`: the file is damaged.
pub(super) fn legacy_without_repair(open: Result<&(), &MigrateError>) -> Option<RepairResult> {
    match open {
        Ok(()) => Some(RepairResult {
            success: true,
            backup_path: String::new(),
            message: "Nothing to repair: the project opens as it is. Nothing was changed."
                .to_string(),
        }),
        Err(MigrateError::Legacy(LegacyError::RefusedSchema(refused))) => {
            Some(schema_refusal(&SchemaVerdict::Hostile(refused.clone())))
        }
        Err(MigrateError::Legacy(LegacyError::Io(e))) => Some(not_read(&e.to_string())),
        Err(MigrateError::Legacy(LegacyError::Corrupt(detail))) if legacy_timed_out(detail) => {
            Some(not_read("reading the project took too long"))
        }
        Err(e) if e.is_conversion_refusal() => {
            tracing::warn!(
                class = e.class(),
                purpose = "never rewrite a healthy original",
                "Not repairing a legacy file this build cannot convert"
            );
            Some(RepairResult {
                success: false,
                backup_path: String::new(),
                message: format!(
                    "Not repaired: the file is not damaged. It needs converting from the \
                     Stalagmight 0.6.0 file format, and this version cannot convert it: {}. \
                     Nothing was changed, and Stalagmight 0.6.0 still opens it.",
                    clamp_quoted_error(&super::project_load::conversion_refusal_reason(e))
                ),
            })
        }
        Err(_) => None,
    }
}

/// The salvage of a legacy file: what was recovered, as a version 2 project
/// that opens once the JSON is renamed to `.stalx`. It carries no SpeleoDB
/// link: a partial copy must not be uploaded over the whole one.
fn salvage_legacy(path: &Path) -> Result<SalvagedData, String> {
    let salvage = recovery::export_salvageable(path).map_err(|e| e.to_string())?;
    let mut data = salvage.data;
    let Some(file) = &salvage.project_file else {
        return Ok(data);
    };
    let json = crate::persistence::migrate::migrate_path(file)
        .map_err(|e| e.to_string())
        .and_then(|migrated| {
            let notes = conversion_notes(&migrated);
            let extras = Extras {
                generator: generator(),
                ignored_warnings: migrated.extras.ignored_warnings,
                ..Extras::default()
            };
            let bytes =
                encode(&migrated.project, &extras, Mode::Normal).map_err(|e| e.to_string())?;
            let json = String::from_utf8(bytes).map_err(|e| e.to_string())?;
            Ok((json, notes, migrated.project.lines().len()))
        });
    match json {
        Ok((json, notes, line_count)) => {
            data.line_count = line_count;
            data.full_project_json = Some(json);
            data.errors.extend(notes);
        }
        Err(e) => data.errors.push(format!(
            "The project could not be put together ({}): only the list of lines is saved, \
             without shots.",
            clamp_quoted_error(&e)
        )),
    }
    Ok(data)
}

/// What an ordinary open of the converted file would tell the user, and the
/// exported copy cannot: it is already converted when it opens.
fn conversion_notes(migrated: &crate::persistence::migrate::Migrated) -> Vec<String> {
    let kinds = &migrated.extras.unrecognised_shot_kinds;
    let mut notes: Vec<String> = kinds
        .iter()
        .take(LISTED)
        .map(|shot| {
            let line = shot
                .line_name
                .clone()
                .unwrap_or_else(|| format!("Line {}", shot.line_id));
            format!(
                "The kind of shot {} of \"{line}\" could not be read, so it is marked as a \
                 reference, which is not counted as passage.",
                shot.shot_number
            )
        })
        .collect();
    if let Some(more) = kinds.len().checked_sub(LISTED).filter(|n| *n > 0) {
        notes.push(format!(
            "The kind of {more} more shot(s) could not be read either."
        ));
    }
    let changes = ConversionNotice::of_migration(&migrated.report, &migrated.extras)
        .map(|notice| notice.counts())
        .unwrap_or_default();
    notes.extend(
        changes
            .into_iter()
            .map(|change| format!("Changed by converting the old file: {change}.")),
    );
    notes
}

fn salvage_v2(path: &Path, bytes: &[u8]) -> Result<SalvagedData, String> {
    let (project, report) = decode_salvage_with_options(bytes, &salvage_options());
    let mut salvaged = SalvagedData::default();
    let Some(mut project) = project else {
        // Nothing rebuilt: say why, and what the header still tells.
        salvaged.errors.push(format!(
            "The project could not be rebuilt: {}",
            unrepairable(&report)
        ));
        if report
            .error
            .as_ref()
            .is_some_and(|error| decode_error(path, error).code != "CORRUPT")
            || report
                .extras
                .as_ref()
                .is_some_and(|extras| extras.read_only.is_some())
        {
            return Ok(salvaged);
        }
        let header = stalx_v2::probe_bytes(bytes);
        if let Some(info) = header.project {
            salvaged.project_name = Some(clamp_quoted_error(&info.name));
            salvaged.project_location = info.location.as_deref().map(clamp_quoted_error);
        }
        if let Some(summary) = header.summary {
            salvaged.line_count = usize::try_from(summary.lines).unwrap_or(usize::MAX);
            salvaged.shot_count = usize::try_from(summary.shots).unwrap_or(usize::MAX);
        }
        return Ok(salvaged);
    };
    if report.recycled_ids {
        rotate_identity(&mut project);
        salvaged.errors.push(
            "Station or line IDs may be reused. Old dive plans cannot be used with this exported copy.".into(),
        );
    } else if report.renumbered_sections {
        // A copy must not inherit hidden sections cached under the original id.
        project.id = Some(uuid::Uuid::new_v4().to_string());
    }
    salvaged.project_name = Some(clamp_quoted_error(&project.name));
    salvaged.project_location = project.location.as_deref().map(clamp_quoted_error);
    salvaged.shot_count = project.lines().iter().map(|l| l.shots.len()).sum();
    let topology = project.topology();
    salvaged.merge_count = project
        .stations
        .keys()
        .filter(|id| topology.is_junction(**id))
        .count();
    #[derive(serde::Serialize)]
    struct LineInfo<'a> {
        id: crate::models::LineId,
        name: Option<&'a str>,
        color: &'a str,
        shots: usize,
    }
    let mut lines = recovery::LineSummary::default();
    for line in project.lines() {
        lines
            .push(&LineInfo {
                id: line.id,
                name: line.name.as_deref(),
                color: &line.color,
                shots: line.shots.len(),
            })
            .map_err(|e| e.to_string())?;
    }
    lines.finish(&mut salvaged).map_err(|e| e.to_string())?;
    match repaired_bytes(&project, &report).map(String::from_utf8) {
        Ok(Ok(text)) => {
            salvaged.line_count = project.lines().len();
            salvaged.full_project_json = Some(text);
        }
        Ok(Err(e)) => salvaged
            .errors
            .push(format!("Failed to write the project: {e}")),
        Err(e) => salvaged
            .errors
            .push(format!("Failed to write the project: {e}")),
    }
    salvaged.errors.extend(
        report
            .repairs
            .iter()
            .take(LISTED)
            .map(|repair| clamp_quoted_error(&format!("Repaired: {repair}"))),
    );
    let more = report.repair_count().saturating_sub(LISTED);
    if more > 0 {
        salvaged.errors.push(format!("and {more} more repairs"));
    }
    salvaged.errors.extend(upgrade_text(&report));
    Ok(salvaged)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::survey::Violation;
    use stalx_v2::Repair;

    #[test]
    fn repair_messages_clamp_file_controlled_text() {
        let name = "a".repeat(500);
        let mut report = SalvageReport::default();
        report.repairs.push(Repair::RenamedStation {
            id: 1,
            name: name.clone(),
        });
        report
            .remaining
            .push(Violation::InvalidProjectId { id: name });
        for text in [repairs_text(&report), unrepairable(&report)] {
            assert!(text.ends_with("..."));
            assert!(text.chars().count() <= crate::core::loading::MAX_QUOTED_ERROR_CHARS + 3);
        }
    }

    #[test]
    fn long_repair_list_keeps_five_entries_and_the_remaining_count() {
        let mut report = SalvageReport::default();
        for archived in 1..=7 {
            report.repairs.push(Repair::DroppedArchived {
                station: 0,
                archived,
            });
        }
        let text = repairs_text(&report);
        assert!(text.ends_with(" (and 2 more)"));
        for repair in &report.repairs[..5] {
            assert!(text.contains(&repair.to_string()));
        }
        assert_eq!(text.matches("dropped archived").count(), 5);
    }

    #[test]
    fn expired_repair_leaves_the_original_alone() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = super::super::project_salvage_tests::damaged_file(dir.path());
        let bytes = std::fs::read(&path)?;
        let fingerprint = Fingerprint::of(&bytes, None);
        let (project, report) = decode_salvage_with_options(&bytes, &salvage_options());
        let mut project = project.ok_or("salvage should succeed before the deadline")?;
        assert!(!report.repairs.is_empty());
        let expired = Instant::now();
        let result = install_repaired_v2(
            &path,
            &bytes,
            &fingerprint,
            &mut project,
            &report,
            Some(expired),
            write_atomic_keeping_temps,
        );
        assert!(result.is_err_and(|e| e == "Repair took too long. Nothing was changed."));
        assert_eq!(std::fs::read(&path)?, bytes);
        assert_eq!(std::fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }

    #[test]
    fn repair_backs_up_only_the_bytes_it_decoded() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = super::super::project_salvage_tests::damaged_file(dir.path());
        let (bytes, fingerprint) = Fingerprint::read(&path, MAX_PROJECT_FILE_BYTES)?;
        let (project, report) = decode_salvage_with_options(&bytes, &salvage_options());
        std::fs::write(&path, b"concurrent edit")?;
        let backup = dir.path().join("cave.stalx.backup");
        let result = install_repaired_v2(
            &path,
            &bytes,
            &fingerprint,
            &mut project.ok_or("salvage failed")?,
            &report,
            None,
            |dest, contents, guard| {
                assert!(std::fs::read(&backup).is_ok_and(|saved| saved == bytes));
                write_atomic_keeping_temps(dest, contents, guard)
            },
        );
        assert!(result.is_err_and(|e| e.contains("changed by another program")));
        assert_eq!(std::fs::read(&path)?, b"concurrent edit");
        assert!(!backup.exists());
        Ok(())
    }

    #[test]
    fn concurrent_survey_change_restores_the_original_dive_plans(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("pins.stalx");
        let plans = path.with_extension("plnx");
        let saved = dir.path().join("pins.plnx.backup");
        super::super::project_salvage_tests::recycled_with_plans(&path);
        let before = std::fs::read(&plans)?;
        let (bytes, fingerprint) = Fingerprint::read(&path, MAX_PROJECT_FILE_BYTES)?;
        let (project, report) = decode_salvage_with_options(&bytes, &salvage_options());
        assert!(report.recycled_ids);
        let result = install_repaired_v2(
            &path,
            &bytes,
            &fingerprint,
            &mut project.ok_or("salvage failed")?,
            &report,
            None,
            |dest, contents, guard| {
                assert!(saved.exists() && !plans.exists());
                std::fs::write(dest, b"concurrent edit").map_err(|error| {
                    stalx_v2::WriteError::Io {
                        path: dest.to_path_buf(),
                        stage: stalx_v2::Stage::WriteTemp,
                        error,
                    }
                })?;
                write_atomic_keeping_temps(dest, contents, guard)
            },
        );
        assert!(result.is_err_and(|e| e.contains("changed by another program")));
        assert_eq!(std::fs::read(&path)?, b"concurrent edit");
        assert_eq!(std::fs::read(&plans)?, before);
        assert!(!saved.exists() && !dir.path().join("pins.stalx.backup").exists());
        Ok(())
    }
}
