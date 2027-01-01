//! What is left of the SQLite `.stalx` layer: the recovery dialog's legacy
//! half and the payloads the app shares across both formats.
//!
//! Old SQLite files are read only through the frozen 0.6.0 reader
//! (`stalagmight-legacy`) and the migration ([`super::migrate`]); version 2
//! files through [`super::stalx_v2`]. What stays here:
//!
//! - "Attempt Repair" on a legacy file ([`repair_copy`]: REINDEX, VACUUM and a
//!   quick check, on a private copy and only once its schema is known to be
//!   harmless) and "Export Salvageable Data" ([`export_salvageable`]: the
//!   project through the frozen reader, from a copy rebuilt when it has to be);
//! - the dialog payloads ([`BackupInfo`], [`RepairResult`], [`SalvagedData`])
//!   and the raw-data view's page ([`RawTableData`]);
//! - [`ResolvedWarning`], an ignored warning as the app keeps it;
//! - [`same_file_on_disk`], what the backup list and a restore mean by "the
//!   project itself".

use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use chrono::Utc;
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, OptionalExtension as _};

use super::legacy_copy::PrivateCopy;
use super::legacy_rebuild::{rebuild, tampering_behind_damage, RebuildError};
use super::legacy_settle;
use super::schema_verdict::{bound, describe_refused, SchemaVerdict, MAX_SURVEY_VALUE_BYTES};
use super::stalx_v2::MAX_PROJECT_FILE_BYTES;
use crate::models::{sanitize_display_text, NewerSchema};

/// How much of an underlying error may be quoted into a user-facing message.
///
/// SQLite error text embeds the offending SQL and identifiers, which on a file
/// of unknown provenance is attacker-chosen and unbounded - it must not be
/// pasted whole into a dialog, a log line or a telemetry field.
pub const MAX_QUOTED_ERROR_CHARS: usize = 300;

/// [`MAX_QUOTED_ERROR_CHARS`] worth of `detail`, on a char boundary, with an
/// ellipsis when something was cut.
pub fn clamp_quoted_error(detail: &str) -> String {
    let mut clamped = sanitize_display_text(detail, MAX_QUOTED_ERROR_CHARS + 1);
    if clamped.chars().count() > MAX_QUOTED_ERROR_CHARS {
        clamped.pop();
        clamped.push_str("...");
    }
    clamped
}

/// The newest legacy SQLite schema: what the frozen 0.6.0 reader opens. A
/// legacy file stamped above it was written by a build this one cannot read.
pub const SCHEMA_VERSION: i32 = stalagmight_legacy::SUPPORTED_SCHEMA_VERSION;

pub use stalagmight_legacy::persistence::RefusedSchemaObject;

/// A stringified page of rows from a raw table.
#[derive(Debug, Clone, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "../../bindings/")]
pub struct RawTableData {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub total_rows: u32,
}

/// A backup the recovery dialog offers.
#[derive(Debug, Clone, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "../../bindings/")]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub path: String,
    pub size_bytes: u64,
    /// When the file was last written, in UTC with milliseconds
    /// (`2026-11-21T02:50:05.334Z`, one fixed width).
    pub modified_at: String,
    /// What the file is, so the dialog can say it in words.
    pub kind: BackupKind,
}

/// What a backup the recovery dialog offers is (`list_project_backups`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[ts(export, export_to = "../../bindings/")]
#[serde(rename_all = "snake_case")]
pub enum BackupKind {
    /// The 0.6.0 (SQLite) original the first version 2 write over it kept in
    /// the app-data backups folder.
    PreUpgrade,
    /// `<project>.stalx.pre-restore`: the file as it was before the last
    /// restore. Restoring it undoes that restore.
    PreRestore,
    /// `<project>.stalx.backup` or `.backup.N` beside the project: the copy
    /// Attempt Repair keeps of the damaged file (and 0.6.0 kept).
    Backup,
    /// `<project>.stalx.tmp`: a complete file a save wrote but never put in
    /// the project's place.
    InterruptedSave,
}

/// Result of attempting to repair a corrupt database.
#[derive(Debug, Clone, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "../../bindings/")]
#[serde(rename_all = "camelCase")]
pub struct RepairResult {
    pub success: bool,
    pub backup_path: String,
    pub message: String,
}

/// Data salvaged from a corrupt database.
#[derive(Debug, Clone, Default, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "../../bindings/")]
#[serde(rename_all = "camelCase")]
pub struct SalvagedData {
    pub project_name: Option<String>,
    pub project_location: Option<String>,
    pub line_count: usize,
    pub shot_count: usize,
    pub merge_count: usize,
    /// Lines as JSON (for display/re-import)
    pub lines_json: Option<String>,
    /// Full project as JSON (if loadable despite corruption)
    pub full_project_json: Option<String>,
    /// Errors encountered while reading individual tables
    pub errors: Vec<String>,
}

/// Minimal line info for salvage display.
#[derive(Debug, Clone, serde::Serialize)]
struct SalvagedLine {
    id: u32,
    name: Option<String>,
    surveyor: Option<String>,
    date: Option<String>,
    color: String,
}

/// An ignored ("resolved") warning: the shot it was raised against and when
/// the user ignored it. Matched by `(shot_uuid, warning_code)` when the shot
/// has a uuid (always, in a version 2 file), else by the legacy
/// `(line_id, shot_id, warning_code)` key. See
/// `AppState::compute_project_warnings`.
#[derive(Debug, Clone)]
pub struct ResolvedWarning {
    pub line_id: u32,
    pub shot_id: u32,
    pub warning_code: String,
    pub resolved_at: chrono::DateTime<Utc>,
    pub resolved_comment: Option<String>,
    /// Stable uuid of the suppressed shot (issue #57); `None` only for rows a
    /// pre-v8 legacy file stored without one.
    pub shot_uuid: Option<String>,
}

/// How long the SQLite statements of a repair may run.
const REPAIR_DEADLINE: Duration = Duration::from_mins(30);

/// What [`repair_copy`] made of a copy.
#[derive(Debug)]
pub enum CopyRepair {
    /// The copy passes SQLite's own check now. `original` is the damaged file
    /// as it was, whole: what its sidecars held is folded in.
    Repaired { original: PathBuf },
    /// Nothing was run: the schema is not known to be harmless.
    Refused(SchemaVerdict),
    /// A newer schema wrote it.
    Newer(NewerSchema),
    /// SQLite could not repair it.
    Failed(String),
}

/// The preliminary open that decides whether repair is needed also uses
/// the frozen reader. Only hand it a copy whose recovery files are settled.
pub fn copy_for_repair(path: &Path) -> Result<PrivateCopy, SchemaVerdict> {
    let copy = PrivateCopy::of(path).map_err(SchemaVerdict::TryAgain)?;
    if copy.snapshot_sidecars().next().is_some() {
        settle_for_repair(&copy.path())?;
    }
    Ok(copy)
}

fn settle_for_repair(path: &Path) -> Result<(), SchemaVerdict> {
    legacy_settle::settle(path).map_err(|e| explain(verdict_of_failure(&e), path))
}

/// 0.6.0's repair, on a private copy: fold in what an unfinished save left
/// beside the file, then REINDEX, VACUUM and a quick check.
///
/// REINDEX evaluates index expressions, the quick check evaluates CHECKs, and
/// VACUUM replays every definition in the schema, including ones an ordinary
/// open refuses to load. So they run only on [`SchemaVerdict::Clean`], and on
/// the connection that gave that verdict.
pub fn repair_copy(copy: &PrivateCopy) -> CopyRepair {
    match run_repair(copy, MAX_PROJECT_FILE_BYTES) {
        Ok(outcome) => outcome,
        Err(e) => {
            tracing::warn!(error = %format!("{e:#}"), "SQLite could not repair the copy");
            CopyRepair::Failed(format!("{e:#}"))
        }
    }
}

fn run_repair(copy: &PrivateCopy, max_bytes: u64) -> Result<CopyRepair> {
    let path = copy.path();
    if let Err(verdict) = settle_for_repair(&path) {
        return Ok(CopyRepair::Refused(verdict));
    }
    let original = copy.file("original.stalx");
    std::fs::copy(&path, &original).context("could not keep the original")?;

    let mut conn = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    bound(&mut conn, i32::MAX, REPAIR_DEADLINE)?;
    match SchemaVerdict::of(&conn) {
        SchemaVerdict::Clean => {}
        refused => return Ok(CopyRepair::Refused(explain(refused, &path))),
    }
    if let Err(newer) = check_not_newer(&conn, copy.source(), true) {
        return Ok(CopyRepair::Newer(newer));
    }
    // The repaired file must be whole without a sidecar.
    conn.query_row("PRAGMA journal_mode = DELETE", [], |_| Ok(()))?;
    legacy_settle::limit_pages(&conn, max_bytes)?;
    conn.execute_batch("REINDEX;")
        .context("its indexes could not be rebuilt")?;
    conn.execute_batch("VACUUM;")
        .context("its pages could not be read")?;
    let check: String = conn.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
    if check != "ok" {
        anyhow::bail!("SQLite still finds damage in it: {check}");
    }
    conn.close().map_err(|(_, e)| e)?;
    anyhow::ensure!(
        std::fs::metadata(&path)?.len() <= max_bytes,
        "The repaired database is too large"
    );
    Ok(CopyRepair::Repaired { original })
}

/// `verdict` on the copy at `path`, with the reason a person can act on: a
/// file made to look damaged is reported for what was put in it.
fn explain(verdict: SchemaVerdict, path: &Path) -> SchemaVerdict {
    match verdict {
        SchemaVerdict::Unreadable(why) => tampering_behind_damage(path)
            .map_or(SchemaVerdict::Unreadable(why), SchemaVerdict::Hostile),
        other => other,
    }
}

/// The verdict a failed SQLite step stands for.
fn verdict_of_failure(error: &anyhow::Error) -> SchemaVerdict {
    if let Some(refused) = error.downcast_ref::<RefusedSchemaObject>() {
        return SchemaVerdict::Hostile(refused.clone());
    }
    error
        .chain()
        .find_map(|cause| cause.downcast_ref::<rusqlite::Error>())
        .map_or_else(
            || SchemaVerdict::TryAgain(format!("{error:#}")),
            SchemaVerdict::of_error,
        )
}

/// What [`export_salvageable`] got out of a legacy file.
#[derive(Debug)]
pub struct LegacySalvage {
    /// The counts, the lines and what is missing. `full_project_json` is the
    /// caller's, from [`Self::project_file`].
    pub data: SalvagedData,
    /// A SQLite file the frozen reader opens, holding all that was recovered,
    /// when it could be put together. Removed with this value.
    pub project_file: Option<PathBuf>,
    _copy: PrivateCopy,
}

/// Read whatever can be read of a (possibly damaged) legacy SQLite file. Works
/// on a private copy: nothing is written beside the file, and no REINDEX or
/// VACUUM runs.
///
/// The frozen reader takes the copy as it is when it can. Otherwise the survey
/// tables are copied into a new database and it takes that; a schema SQLite
/// cannot read in full is no obstacle to it. Refuses a file whose schema could
/// run SQL the file chose, or that a newer build wrote.
pub fn export_salvageable(path: &Path) -> Result<LegacySalvage> {
    let copy = PrivateCopy::of(path).map_err(|why| anyhow::anyhow!(not_read(&why)))?;
    export_copy(copy, MAX_PROJECT_FILE_BYTES, Duration::from_mins(1))
}

fn export_copy(copy: PrivateCopy, max_bytes: u64, deadline: Duration) -> Result<LegacySalvage> {
    let started = Instant::now();
    export_with_budget(copy, max_bytes, || {
        deadline.saturating_sub(started.elapsed())
    })
}

fn export_with_budget(
    copy: PrivateCopy,
    max_bytes: u64,
    mut budget: impl FnMut() -> Duration,
) -> Result<LegacySalvage> {
    let mut remaining = || -> Result<Duration> {
        let left = budget();
        anyhow::ensure!(!left.is_zero(), "Exporting the survey took too long");
        Ok(left)
    };
    // Only damage permits a read-only rebuild. Never give an unsettled WAL
    // to the frozen reader, which opens its own copy read-write.
    let settled = match legacy_settle::settle_with_deadline(&copy.path(), remaining()?, max_bytes) {
        Ok(()) => true,
        Err(e) => match verdict_of_failure(&e) {
            SchemaVerdict::Unreadable(_) => false,
            SchemaVerdict::Hostile(refused) => return Err(e.context(unsafe_to_read(&refused))),
            SchemaVerdict::TryAgain(why) => return Err(e.context(not_read(&why))),
            SchemaVerdict::Clean => return Err(e),
        },
    };
    let whole_schema = {
        let mut conn = Connection::open_with_flags(copy.path(), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        bound(&mut conn, MAX_SURVEY_VALUE_BYTES, remaining()?)?;
        let whole = match SchemaVerdict::of(&conn) {
            SchemaVerdict::Clean => true,
            SchemaVerdict::Unreadable(why) => {
                tracing::warn!(error = %why, "Salvage: the schema cannot be read in full");
                false
            }
            SchemaVerdict::Hostile(refused) => anyhow::bail!(unsafe_to_read(&refused)),
            SchemaVerdict::TryAgain(why) => anyhow::bail!(not_read(&why)),
        };
        check_not_newer(&conn, copy.source(), whole)?;
        whole
    };

    let opens = |file: &Path, deadline| {
        let options = stalagmight_legacy::OpenOptions {
            max_file_bytes: max_bytes,
            sqlite_deadline: deadline,
            with_adjusted: false,
            ..Default::default()
        };
        stalagmight_legacy::open_path(file, &options).map(drop)
    };
    if settled && whole_schema && opens(&copy.path(), remaining()?).is_ok() {
        let file = copy.path();
        let data = summary_with_deadline(&file, remaining()?)?;
        remaining()?;
        return Ok(LegacySalvage {
            data,
            project_file: Some(file),
            _copy: copy,
        });
    }

    let rebuilt = copy.file("rebuilt.stalx");
    let mut notes = rebuild(
        &copy.path(),
        &rebuilt,
        whole_schema,
        max_bytes,
        remaining()?,
    )
    .map_err(|e| match e {
        RebuildError::Hostile(refused) => anyhow::anyhow!(unsafe_to_read(&refused)),
        RebuildError::Failed(why) => anyhow::anyhow!(not_read(&why)),
    })?;
    if !whole_schema {
        notes.insert(
            0,
            "The file's list of tables is damaged, so parts of the survey may be missing without \
             being named here. Compare it with your notes."
                .to_owned(),
        );
    }
    let mut data = summary_with_deadline(&rebuilt, remaining()?)?;
    let found_survey = data.lines_json.is_some();
    if !found_survey {
        notes.push("No survey lines could be read from this file.".to_owned());
    }
    let project_file = match opens(&rebuilt, remaining()?) {
        Ok(()) if found_survey => Some(rebuilt),
        Ok(()) => None,
        Err(e) => {
            notes.push(format!("The project could not be put together: {e}"));
            None
        }
    };
    remaining()?;
    notes.append(&mut data.errors);
    data.errors = notes;
    Ok(LegacySalvage {
        data,
        project_file,
        _copy: copy,
    })
}

/// Why nothing is read from a file whose schema was refused.
fn unsafe_to_read(refused: &RefusedSchemaObject) -> String {
    format!(
        "This file contains {}. Stalagmight never creates these, so another program changed the \
         file. Nothing was read from it, and it was not changed. Try Restore from Backup.",
        describe_refused(refused)
    )
}

/// The file could not be read; nothing is known about it.
pub fn not_read(why: &str) -> String {
    format!(
        "The file could not be read ({why}). It was not changed. If another program is using it, \
         close that program, then try again."
    )
}

/// The name, lines and counts in the SQLite project at `file`: one the frozen
/// reader accepted, or one [`rebuild`] made. Read loosely: a value that is not
/// what it should be is left out, never a reason to give up the rest.
fn summary_with_deadline(file: &Path, deadline: Duration) -> Result<SalvagedData> {
    let started = Instant::now();
    let mut conn = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    bound(
        &mut conn,
        MAX_SURVEY_VALUE_BYTES,
        deadline.saturating_sub(started.elapsed()),
    )?;
    SchemaVerdict::of(&conn).into_result()?;
    let count = |table: &str| -> usize {
        // COUNT(1) steps through the VM so the progress handler can interrupt it.
        conn.query_row(&format!("SELECT COUNT(1) FROM {table}"), [], |row| {
            row.get::<_, i64>(0)
        })
        .ok()
        .and_then(|count| usize::try_from(count).ok())
        .unwrap_or(0)
    };
    // `SELECT *`, so a column the file lacks is a missing value too.
    let mut stmt = conn.prepare("SELECT * FROM project LIMIT 1")?;
    let mut errors = Vec::new();
    let (name, location) = match stmt
        .query_row([], |row| {
            let label = |column: &str| match row.get_ref(column).ok()? {
                ValueRef::Text(text) => Some(clamp_quoted_error(&String::from_utf8_lossy(text))),
                _ => None,
            };
            Ok((label("name"), label("location")))
        })
        .optional()
    {
        Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::TooBig) => {
            errors.push("The project details were too large for the recovery summary.".into());
            (None, None)
        }
        result => result?.unwrap_or_default(),
    };
    let lines = read_lines(&conn, started, deadline)?;
    let shot_count = count("shots");
    let merge_count = count("station_merges");
    if started.elapsed() >= deadline {
        anyhow::bail!("Reading the recovery summary took too long");
    }
    let mut data = SalvagedData {
        project_name: name,
        project_location: location,
        shot_count,
        merge_count,
        errors,
        ..SalvagedData::default()
    };
    lines.finish(&mut data)?;
    Ok(data)
}

/// The text `row` holds in `column`, if it has the column and it holds text.
fn text_in(row: &rusqlite::Row<'_>, column: &str) -> Option<String> {
    match row.get_ref(column).ok()? {
        ValueRef::Text(text) => Some(String::from_utf8_lossy(text).into_owned()),
        _ => None,
    }
}

/// The same file on disk: the same canonical path, or (on Unix) the same inode,
/// which also catches a hard link under another name. What the backup list and
/// a restore (#720) mean by "the project itself".
pub fn same_file_on_disk(a: &Path, b: &Path) -> bool {
    if let (Ok(ca), Ok(cb)) = (a.canonicalize(), b.canonicalize()) {
        if ca == cb {
            return true;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        if let (Ok(ma), Ok(mb)) = (std::fs::metadata(a), std::fs::metadata(b)) {
            return ma.dev() == mb.dev() && ma.ino() == mb.ino();
        }
    }
    false
}

/// Refuse a legacy file a newer schema than [`SCHEMA_VERSION`] wrote. Named
/// after `source`, the file `conn` holds a copy of.
fn check_not_newer(
    conn: &Connection,
    source: &Path,
    whole: bool,
) -> std::result::Result<(), NewerSchema> {
    let found = file_schema_version(conn, whole);
    if found > SCHEMA_VERSION {
        return Err(NewerSchema {
            file: source
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            found,
            supported: SCHEMA_VERSION,
        });
    }
    Ok(())
}

/// The schema version a legacy file was written at: `PRAGMA user_version`,
/// or, when that is 0 (files from before the pragma), the
/// `project.schema_version` column. A value that cannot be read counts as 0.
/// Only a complete schema check rules out a shadowed `pragma_table_info`.
fn file_schema_version(conn: &Connection, whole: bool) -> i32 {
    let stamped: i32 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap_or(0);
    if stamped != 0 || !whole {
        return stamped;
    }
    let has_column = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('project') WHERE name = 'schema_version'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .is_ok_and(|count| count > 0);
    if !has_column {
        return 0;
    }
    conn.query_row("SELECT schema_version FROM project LIMIT 1", [], |row| {
        Ok(match row.get_ref(0)? {
            ValueRef::Integer(v) => i32::try_from(v).unwrap_or(0),
            _ => 0,
        })
    })
    .unwrap_or(0)
}

/// Copy `path` to `<path>.backup`, else the first free `<path>.backup.N`
/// (never overwrites a backup, preserves the exact filename and extension
/// casing so backup discovery always matches, and preserves Unix permission
/// bits atomically at creation time).
pub fn create_numbered_backup(path: &Path) -> Result<PathBuf> {
    create_numbered_backup_of(path, path)
}

/// [`create_numbered_backup`] of the file at `path` as `content` holds it: the
/// one file that is `path` together with what was in its sidecars.
pub fn create_numbered_backup_of(path: &Path, content: &Path) -> Result<PathBuf> {
    let (source, metadata) = super::open_regular(content)?;
    anyhow::ensure!(
        metadata.len() <= MAX_PROJECT_FILE_BYTES,
        "The backup source is too large"
    );
    numbered_backup(path, source, false)
}

/// The plan file must still be a regular file when inheriting its permissions.
pub(super) fn create_plan_backup(path: &Path, content: &Path) -> Result<PathBuf> {
    let (source, metadata) = super::open_regular_nofollow(content)?;
    anyhow::ensure!(
        metadata.len() <= super::plnx::MAX_PLNX_FILE_BYTES,
        "The dive-plan backup source is too large"
    );
    numbered_backup(path, source, true)
}

/// Keep the same snapshot the repair decoded and fingerprinted.
pub fn create_numbered_backup_from_bytes(path: &Path, bytes: &[u8]) -> Result<PathBuf> {
    numbered_backup(path, bytes, false)
}

pub(super) fn numbered_backup_paths(path: &Path) -> impl DoubleEndedIterator<Item = PathBuf> + '_ {
    (0..100).map(|i| {
        let mut candidate = path.as_os_str().to_os_string();
        candidate.push(if i == 0 {
            ".backup".to_string()
        } else {
            format!(".backup.{i}")
        });
        PathBuf::from(candidate)
    })
}

/// Keep the copy out of backup discovery until all its bytes are durable.
pub(super) fn stage_backup(
    path: &Path,
    source: impl Read,
    plans: bool,
) -> Result<tempfile::TempPath> {
    let metadata = if plans {
        std::fs::symlink_metadata(path)?
    } else {
        std::fs::metadata(path)?
    };
    anyhow::ensure!(metadata.is_file(), "Expected a regular file to back up");
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut builder = tempfile::Builder::new();
    builder.prefix(".backup-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        builder.permissions(std::fs::Permissions::from_mode(
            metadata.permissions().mode() & 0o777,
        ));
    }
    let mut staged = builder.tempfile_in(dir)?;
    let cap = if plans {
        super::plnx::MAX_PLNX_FILE_BYTES
    } else {
        MAX_PROJECT_FILE_BYTES
    };
    let copied = std::io::copy(&mut source.take(cap + 1), &mut staged)?;
    anyhow::ensure!(copied <= cap, "The backup source is too large");
    staged.as_file().sync_all()?;
    Ok(staged.into_temp_path())
}

fn numbered_backup(path: &Path, source: impl Read, plans: bool) -> Result<PathBuf> {
    let mut staged = stage_backup(path, source, plans)?;
    for candidate in numbered_backup_paths(path).filter(|p| legacy_settle::sidecars_absent(p)) {
        match std::fs::hard_link(&staged, &candidate) {
            Ok(()) => drop(staged),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            // Volumes without hard links may support an exclusive rename.
            Err(_) => match staged.persist_noclobber(&candidate) {
                Ok(()) => {}
                Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => {
                    staged = e.path;
                    continue;
                }
                Err(e) => return Err(e.error.into()),
            },
        }
        super::stalx_v2::sync_parent(&candidate);
        return Ok(candidate);
    }
    anyhow::bail!("Too many existing backups (max 100)")
}

/// Check the combined size as escaped text is written. SQLite's individual
/// value limit cannot bound the expansion of control characters in JSON.
struct SummaryJson(Vec<u8>);

impl std::io::Write for SummaryJson {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        const MAX_SUMMARY_BYTES: usize = 16 * 1024 * 1024;
        // Reserve the closing bracket even if a line has to be skipped.
        if self.0.len().saturating_add(bytes.len()) >= MAX_SUMMARY_BYTES {
            return Err(std::io::Error::other("The recovery summary is too large"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A line list for the recovery dialog, bounded after JSON escaping.
pub struct LineSummary {
    json: SummaryJson,
    written: usize,
    omitted: usize,
}

impl Default for LineSummary {
    fn default() -> Self {
        Self {
            json: SummaryJson(vec![b'[']),
            written: 0,
            omitted: 0,
        }
    }
}

impl LineSummary {
    pub fn push(&mut self, line: &impl serde::Serialize) -> Result<()> {
        let start = self.json.0.len();
        if self.written > 0 {
            self.json.0.push(b',');
        }
        if let Err(e) = serde_json::to_writer(&mut self.json, line) {
            if !e.is_io() {
                return Err(e.into());
            }
            self.json.0.truncate(start);
            self.omitted += 1;
        } else {
            self.written += 1;
        }
        Ok(())
    }

    /// The caller can still export the whole project when every row was oversized.
    pub fn finish(mut self, data: &mut SalvagedData) -> Result<()> {
        if self.omitted != 0 {
            data.errors.push(format!(
                "{} line(s) were too large for the recovery summary.",
                self.omitted
            ));
        }
        self.json.0.push(b']');
        data.line_count = self.written;
        if self.written > 0 || self.omitted > 0 {
            data.lines_json = Some(String::from_utf8(self.json.0)?);
        }
        Ok(())
    }
}

fn read_lines(conn: &Connection, started: Instant, deadline: Duration) -> Result<LineSummary> {
    // SQLITE_TOOBIG ends a statement. Read each record separately so the
    // rowid cursor can still reach the next line without lifting the limit.
    let mut ids = conn.prepare("SELECT rowid FROM sections ORDER BY rowid")?;
    let mut details = conn.prepare("SELECT * FROM sections WHERE rowid = ?1")?;
    let mut summary = LineSummary::default();
    for (visited, id) in ids.query_map([], |row| row.get::<_, i64>(0))?.enumerate() {
        if started.elapsed() >= deadline {
            anyhow::bail!("Reading the recovery summary took too long");
        }
        if visited >= stalagmight_legacy::models::MAX_LINES_IN_ID_SPACE {
            anyhow::bail!("Too many lines in the recovery summary");
        }
        let line = details.query_row([id?], |row| {
            Ok(row.get::<_, u32>("id").ok().map(|id| SalvagedLine {
                id,
                name: text_in(row, "name"),
                surveyor: text_in(row, "surveyor"),
                date: text_in(row, "date"),
                color: text_in(row, "color").unwrap_or_default(),
            }))
        });
        match line {
            Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::TooBig) => {
                summary.omitted += 1;
            }
            Ok(None) => {}
            Ok(Some(line)) => summary.push(&line)?,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(summary)
}

#[cfg(test)]
#[expect(clippy::unwrap_used, reason = "test fixtures and assertions")]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn summary(file: &Path) -> Result<SalvagedData> {
        summary_with_deadline(file, Duration::from_mins(1))
    }

    #[test]
    fn repair_enforces_the_page_cap_on_its_own_connection() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("survey.db");
        Connection::open(&path)
            .unwrap()
            .execute_batch("CREATE TABLE project (name); CREATE INDEX names ON project(name);")
            .unwrap();
        let size = std::fs::metadata(&path).unwrap().len();
        let copy = PrivateCopy::of(&path).unwrap();
        let error = run_repair(&copy, size - 1).unwrap_err();
        assert_eq!(error.to_string(), "The database is too large");
        assert!(matches!(
            run_repair(&copy, size).unwrap(),
            CopyRepair::Repaired { .. }
        ));
    }

    #[test]
    fn an_unreadable_schema_only_gets_the_header_version_check() {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};

        let dir = TempDir::new().unwrap();
        let path = dir.path().join("survey.db");
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "PRAGMA user_version = 0;
                 CREATE TABLE project (schema_version);
                 INSERT INTO project VALUES (999);
                 CREATE TABLE broken (id);
                 PRAGMA writable_schema = ON;
                 UPDATE sqlite_schema SET sql = 'CREATE TXBLE broken (id)' WHERE name = 'broken';",
            )
            .unwrap();
        let mut conn = Connection::open(&path).unwrap();
        assert!(matches!(
            SchemaVerdict::of(&conn),
            SchemaVerdict::Unreadable(_)
        ));
        // A failed SELECT would also return zero, so observe statement preparation.
        let (send, actions) = std::sync::mpsc::channel();
        conn.authorizer(Some(move |ctx: AuthContext<'_>| {
            send.send(matches!(
                ctx.action,
                AuthAction::Pragma {
                    pragma_name: "user_version",
                    ..
                }
            ))
            .unwrap();
            Authorization::Allow
        }))
        .unwrap();
        check_not_newer(&conn, &path, false).unwrap();
        assert_eq!(actions.try_iter().collect::<Vec<_>>(), [true]);
    }

    #[test]
    fn export_cannot_start_summary_or_rebuild_after_the_reader_spends_the_budget() {
        use stalagmight_legacy::{write_v18, LegacyExtras, LegacyProject};

        let dir = TempDir::new().unwrap();
        let path = dir.path().join("survey.db");
        let project = LegacyProject::new("Survey".into(), None);
        std::fs::write(
            &path,
            write_v18(&project, &LegacyExtras::default()).unwrap(),
        )
        .unwrap();
        for intact in [true, false] {
            if !intact {
                Connection::open(&path)
                    .unwrap()
                    .execute_batch("DROP TABLE project")
                    .unwrap();
            }
            let copy = PrivateCopy::of(&path).unwrap();
            // Settlement, schema check and reader each get time. Nothing
            // remains for either path out of the reader.
            let mut budgets = [30, 20, 10, 0].into_iter();
            let error = export_with_budget(copy, MAX_PROJECT_FILE_BYTES, || {
                Duration::from_secs(budgets.next().unwrap())
            })
            .unwrap_err();
            assert_eq!(error.to_string(), "Exporting the survey took too long");
            assert!(budgets.next().is_none());
        }
    }

    #[test]
    fn export_stops_on_a_wal_size_refusal_or_timeout() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("survey.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE project (name);
             CREATE TABLE sections (id INTEGER PRIMARY KEY, name TEXT);
             PRAGMA journal_mode = WAL;
             PRAGMA wal_autocheckpoint = 0;
             INSERT INTO sections VALUES (1, zeroblob(32000));",
        )
        .unwrap();
        let cap = std::fs::metadata(&path).unwrap().len();
        for (limit, deadline, reason) in [
            (cap, Duration::from_secs(30), "too large"),
            (MAX_PROJECT_FILE_BYTES, Duration::ZERO, "too long"),
        ] {
            let copy = PrivateCopy::of(&path).unwrap();
            let main = std::fs::File::open(copy.path()).unwrap();
            let error = export_copy(copy, limit, deadline).unwrap_err();
            assert!(error.to_string().contains(reason), "{error}");
            assert_eq!(main.metadata().unwrap().len(), cap);
        }
    }

    #[test]
    fn numbered_backup_refuses_oversized_content_before_copying() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("survey.db");
        std::fs::File::create(&path)
            .unwrap()
            .set_len(MAX_PROJECT_FILE_BYTES + 1)
            .unwrap();
        let error = create_numbered_backup_of(&path, &path).unwrap_err();
        assert!(error.to_string().contains("too large"));
        assert!(!dir.path().join("survey.db.backup").exists());
    }

    #[test]
    fn summary_refuses_schema_code_before_querying_the_survey() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("summary.db");
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE project (name);
                 CREATE VIEW sections AS SELECT 1 AS id;",
            )
            .unwrap();
        let error = summary(&path).unwrap_err();
        assert_eq!(
            error.downcast_ref::<RefusedSchemaObject>().unwrap().what,
            "a view"
        );
    }

    #[test]
    fn legacy_summary_bounds_project_labels_and_removes_direction_controls() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("summary.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE project (name, location); CREATE TABLE sections (id INTEGER);",
        )
        .unwrap();
        let label = format!("\u{202e}\n{}", "水".repeat(500));
        conn.execute("INSERT INTO project VALUES (?1, ?1)", [&label])
            .unwrap();
        let data = summary(&path).unwrap();
        let expected = format!("{}...", "水".repeat(300));
        assert_eq!(data.project_name.as_ref(), Some(&expected));
        assert_eq!(data.project_location.as_ref(), Some(&expected));
    }

    #[test]
    fn summary_limits_sqlite_values_and_checks_its_deadline() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("summary.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE project (name);
             CREATE TABLE sections (id INTEGER PRIMARY KEY, name TEXT);
             INSERT INTO sections VALUES (1, 'Line');",
        )
        .unwrap();
        assert_eq!(summary(&path).unwrap().line_count, 1);
        assert!(summary_with_deadline(&path, Duration::ZERO).is_err());
        conn.execute(
            "INSERT INTO sections VALUES (2, zeroblob(?1))",
            [MAX_SURVEY_VALUE_BYTES + 1],
        )
        .unwrap();
        conn.execute("INSERT INTO sections VALUES (3, 'Next')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO project VALUES (zeroblob(?1))",
            [MAX_SURVEY_VALUE_BYTES + 1],
        )
        .unwrap();
        let data = summary(&path).unwrap();
        assert_eq!(data.line_count, 2);
        assert!(data.project_name.is_none());
        assert_eq!(data.errors.len(), 2);
        let lines: serde_json::Value = serde_json::from_str(&data.lines_json.unwrap()).unwrap();
        assert_eq!(lines[0]["name"], "Line");
        assert_eq!(lines[1]["name"], "Next");
    }

    #[test]
    fn summary_limits_the_combined_escaped_json() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("summary.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE project (name);
             CREATE TABLE sections (id INTEGER PRIMARY KEY, name TEXT);
             INSERT INTO sections VALUES (1, CAST(zeroblob(1500000) AS TEXT));
             INSERT INTO sections VALUES (2, CAST(zeroblob(1500000) AS TEXT));",
        )
        .unwrap();
        conn.execute("INSERT INTO sections VALUES (3, 'Next')", [])
            .unwrap();
        let data = summary(&path).unwrap();
        assert_eq!(data.line_count, 2);
        assert_eq!(data.errors.len(), 1);
        let lines: serde_json::Value = serde_json::from_str(&data.lines_json.unwrap()).unwrap();
        assert!(data.full_project_json.is_none());
        assert_eq!(data.line_count, lines.as_array().unwrap().len());
        assert_eq!(lines[0]["id"], 1);
        assert_eq!(lines[1]["name"], "Next");
    }

    #[test]
    fn summary_refuses_excess_rows_instead_of_collecting_them_all() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("many.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE project (name); CREATE TABLE sections (id INTEGER);")
            .unwrap();
        conn.execute(
            "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i < ?1)
             INSERT INTO sections SELECT i FROM n",
            [i64::try_from(stalagmight_legacy::models::MAX_LINES_IN_ID_SPACE).unwrap()],
        )
        .unwrap();
        let error = summary(&path).unwrap_err();
        assert!(error.to_string().contains("Too many lines"), "{error}");
        conn.execute("UPDATE sections SET id = NULL", []).unwrap();
        let error = summary(&path).unwrap_err();
        assert!(error.to_string().contains("Too many lines"), "{error}");
    }

    #[test]
    fn incomplete_copies_are_never_visible_as_numbered_backups() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("cave.stalx");
        let candidate = dir.path().join("cave.stalx.backup");
        std::fs::write(&path, "original").unwrap();
        struct Interrupted<'a>(&'a Path);
        impl Read for Interrupted<'_> {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                assert!(!self.0.exists());
                Err(std::io::Error::other("interrupted"))
            }
        }
        let source = b"partial".as_slice().chain(Interrupted(&candidate));
        assert!(numbered_backup(&path, source, false).is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    /// Appending `.backup` / `.backup.N` directly to the actual filename
    /// preserves uppercase extensions and extensionless names.
    /// Injection: reverting to `path.with_extension("stalx.backup")` turns
    /// `Demo.STALX` into `Demo.stalx.backup` and fails the assertion.
    #[test]
    fn numbered_backup_preserves_exact_filename_and_extension_case() {
        let dir = TempDir::new().unwrap();
        let upper = dir.path().join("Demo.STALX");
        std::fs::write(&upper, b"first").unwrap();

        let first = create_numbered_backup(&upper).unwrap();
        assert_eq!(first, dir.path().join("Demo.STALX.backup"));
        assert_eq!(std::fs::read(&first).unwrap(), b"first");
        assert!(std::fs::read_dir(dir.path())
            .unwrap()
            .any(|entry| entry.unwrap().file_name() == "Demo.STALX.backup"));

        std::fs::write(&upper, b"second").unwrap();
        let second = create_numbered_backup(&upper).unwrap();
        assert_eq!(second, dir.path().join("Demo.STALX.backup.1"));
        assert_eq!(std::fs::read(&second).unwrap(), b"second");
        assert_eq!(std::fs::read(&first).unwrap(), b"first");

        let bare = dir.path().join("NoExtension");
        std::fs::write(&bare, b"bare").unwrap();
        let bare_backup = create_numbered_backup(&bare).unwrap();
        assert_eq!(bare_backup, dir.path().join("NoExtension.backup"));
    }

    /// Creating a numbered backup preserves restrictive Unix permissions
    /// (`0600`) atomically without exposing a world-readable copy.
    /// Injection: dropping `OpenOptionsExt::mode(mode)` widens the copy under
    /// a default `0022` umask and fails the assertion.
    #[cfg(unix)]
    #[test]
    fn numbered_backup_preserves_unix_permissions() {
        use std::os::unix::fs::PermissionsExt as _;

        let dir = TempDir::new().unwrap();
        let secret = dir.path().join("Private.STALX");
        std::fs::write(&secret, b"private survey").unwrap();
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o600)).unwrap();

        let backup = create_numbered_backup(&secret).unwrap();
        let backup_mode = std::fs::metadata(&backup).unwrap().permissions().mode() & 0o777;
        assert_eq!(backup_mode, 0o600);
    }
}
