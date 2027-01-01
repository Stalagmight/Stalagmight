//! The 0.6.0 open path, run on a private copy.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};

use crate::models::config::ClosureAdjustmentConfig;
use crate::models::{
    AdjustmentFailureReport, AdjustmentReport, ClassifyScope, LineId, SkippedClosure,
};
use crate::persistence::{refused_schema_object, Database, SCHEMA_VERSION};
use crate::survey::{positions_of, HistoryPresence, LegacyExtras, LegacySurvey, LoadReport};
use crate::{LegacyError, LegacyProject};

/// The newest `.stalx` schema version the frozen reader knows.
pub const SUPPORTED_SCHEMA_VERSION: i32 = SCHEMA_VERSION;

/// Default cap on the input size (the file plus its journal), in bytes.
pub const DEFAULT_MAX_FILE_BYTES: u64 = 1024 * 1024 * 1024;

/// Options for [`open_path`] and [`open_bytes`].
#[derive(Debug, Clone)]
pub struct OpenOptions {
    /// Inputs larger than this are refused with [`LegacyError::TooLarge`]
    /// before anything is copied. Also caps any single value SQLite produces.
    pub max_file_bytes: u64,
    /// The closure-adjustment config the Closures Computed View solves with
    /// (a user setting in the app, `Config::closure_adjustment`).
    pub closure_adjustment: ClosureAdjustmentConfig,
    /// Compute [`LegacySurvey::adjusted_positions`] (the least-squares solve;
    /// the costly step on a large survey).
    pub with_adjusted: bool,
    /// Directory the private copy goes in; `None` is the system temp dir.
    pub temp_dir: Option<PathBuf>,
    /// Interrupts any SQLite statement still running this long after the
    /// load started (the frozen untrusted open's guard). The steps after the
    /// load are not bounded by it.
    pub sqlite_deadline: Duration,
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self {
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            closure_adjustment: ClosureAdjustmentConfig::default(),
            with_adjusted: true,
            temp_dir: None,
            sqlite_deadline: Duration::from_hours(1),
        }
    }
}

/// The sidecars SQLite reads beside a database, by name. A hot `-journal`
/// (DELETE journal mode, the app's) is rolled back on the copy; a `-wal`
/// (a file some other tool left in WAL mode) is read through. `-shm` is
/// rebuilt by SQLite and never copied.
const SIDECARS: [&str; 2] = ["-journal", "-wal"];

const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";

const MAX_NAME_LENGTH: usize = 255;

/// Open a legacy `.stalx` at `path`. The file and any `-journal` / `-wal`
/// beside it are copied to a private temp directory first; nothing is ever
/// written to the originals.
pub fn open_path(path: &Path, opts: &OpenOptions) -> Result<LegacySurvey, LegacyError> {
    let resolved = path.canonicalize()?;
    let dir = private_dir(opts)?;
    let copy = dir.path().join("project.stalx");
    let mut budget = opts.max_file_bytes;
    let main_file = open_regular_file(&resolved, false)?;
    budget = copy_capped_file(main_file, &copy, budget, opts.max_file_bytes)?;
    for suffix in SIDECARS {
        let sidecar = sidecar_of(&resolved, suffix);
        match open_regular_file(&sidecar, false) {
            Ok(file) => {
                budget = copy_capped_file(
                    file,
                    &sidecar_of(&copy, suffix),
                    budget,
                    opts.max_file_bytes,
                )?;
            }
            Err(e) if is_absent_sidecar_error(&e, &sidecar) => {}
            Err(e) => return Err(e.into()),
        }
    }
    let mut survey = open_copy(&copy, opts)?;
    survey.project.file_path = Some(path.to_path_buf());
    Ok(survey)
}

/// Open a legacy `.stalx` held in memory (no sidecars).
pub fn open_bytes(bytes: &[u8], opts: &OpenOptions) -> Result<LegacySurvey, LegacyError> {
    if bytes.len() as u64 > opts.max_file_bytes {
        return Err(LegacyError::TooLarge {
            max: opts.max_file_bytes,
        });
    }
    let dir = private_dir(opts)?;
    let copy = dir.path().join("project.stalx");
    std::fs::File::create(&copy)?.write_all(bytes)?;
    open_copy(&copy, opts)
}

fn sidecar_of(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn open_regular_file(path: &Path, follow_links: bool) -> std::io::Result<std::fs::File> {
    let check = |metadata: std::fs::Metadata| {
        if metadata.is_file() {
            Ok(())
        } else {
            Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Expected a regular project file",
            ))
        }
    };
    check(if follow_links {
        std::fs::metadata(path)?
    } else {
        std::fs::symlink_metadata(path)?
    })?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        // A FIFO swapped in after the metadata check must not block open.
        // Regular files ignore O_NONBLOCK.
        options.custom_flags(libc::O_NONBLOCK | if follow_links { 0 } else { libc::O_NOFOLLOW });
    }
    #[cfg(windows)]
    if !follow_links {
        use std::os::windows::fs::OpenOptionsExt as _;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    check(file.metadata()?)?;
    Ok(file)
}

fn is_absent_sidecar_error(err: &std::io::Error, path: &Path) -> bool {
    err.kind() == std::io::ErrorKind::NotFound
        || (err.kind() == std::io::ErrorKind::InvalidFilename
            && filename_exceeds_component_limit(path))
}

fn filename_exceeds_component_limit(path: &Path) -> bool {
    let Some(name) = path.file_name() else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt as _;
        name.encode_wide().count() > MAX_NAME_LENGTH
    }
    #[cfg(not(windows))]
    {
        name.as_encoded_bytes().len() > MAX_NAME_LENGTH
    }
}

/// Stream at most `budget + 1` bytes of `from` into `to`; refuse when the
/// budget is exceeded. Returns the budget left.
fn copy_capped_file(
    from: std::fs::File,
    to: &Path,
    budget: u64,
    max: u64,
) -> Result<u64, LegacyError> {
    let written = std::io::copy(
        &mut from.take(budget.saturating_add(1)),
        &mut std::fs::File::create(to)?,
    )?;
    if written > budget {
        return Err(LegacyError::TooLarge { max });
    }
    Ok(budget - written)
}

fn private_dir(opts: &OpenOptions) -> std::io::Result<tempfile::TempDir> {
    let builder = {
        let mut b = tempfile::Builder::new();
        b.prefix("stalx-legacy-");
        b
    };
    match &opts.temp_dir {
        Some(dir) => builder.tempdir_in(dir),
        None => builder.tempdir(),
    }
}

/// The 0.6.0 production open (`AppState::do_load_project_full`), step for
/// step, on the private copy. The temp dir outlives every connection opened
/// here.
fn open_copy(copy: &Path, opts: &OpenOptions) -> Result<LegacySurvey, LegacyError> {
    sniff(copy)?;
    let started = Instant::now();
    let expires = started.checked_add(opts.sqlite_deadline);
    let journal = sidecar_of(copy, "-journal");
    if journal.try_exists()? {
        crate::persistence::journal::check_bounds(
            std::fs::File::open(journal)?,
            || std::fs::File::open(copy),
            opts.max_file_bytes,
            started,
            opts.sqlite_deadline,
        )
        .map_err(|e| LegacyError::from_load(&e))?;
    }
    let wal = sidecar_of(copy, "-wal");
    if wal.try_exists()? {
        crate::persistence::journal::check_wal_bounds(
            std::fs::File::open(wal)?,
            opts.max_file_bytes,
            started,
            opts.sqlite_deadline,
        )
        .map_err(|e| LegacyError::from_load(&e))?;
    }
    let max_value_bytes = i32::try_from(opts.max_file_bytes).unwrap_or(i32::MAX);
    let (schema_version, history) = inspect(copy, max_value_bytes, expires)?;
    if schema_version > SCHEMA_VERSION {
        return Err(LegacyError::NewerSchema {
            found: schema_version,
            supported: SCHEMA_VERSION,
        });
    }

    let remaining = remaining_budget(expires, opts.sqlite_deadline)?;
    let (db, gaps) = Database::open_existing_untrusted(copy, max_value_bytes, remaining)
        .map_err(|e| LegacyError::from_load(&e))?;
    let mut project = db.load_project().map_err(|e| LegacyError::from_load(&e))?;
    let loaded_modified_at = project.modified_at;
    let stored_merge_times: HashSet<DateTime<Utc>> = project
        .station_merges
        .iter()
        .map(|merge| merge.merged_at)
        .collect();
    let heal_started = Utc::now();
    let validation_stored = db
        .load_project_validation()
        .map_err(|e| LegacyError::from_load(&e))?
        .is_some();

    // The ignores' uuid backfill keys on the uuids the FILE holds, so the
    // map is taken before any uuid is filled in (as the app does).
    let stored_uuids = project.shot_uuid_by_position();
    // The app's `ensure_shot_uuids` mints random v4 ids here; derive them
    // instead, so every open of a file agrees (see the crate docs).
    let derived_shot_uuids = derive_missing_shot_uuids(&mut project);
    if let Err(e) = db.backfill_resolved_warning_uuids(&stored_uuids) {
        tracing::warn!(error = %e, "legacy open: resolved-warning uuid backfill failed");
    }
    project.assign_closure_ids();
    let stored_offsets: Vec<(f64, f64)> = project
        .lines
        .iter()
        .map(|line| project.line_offset(line.id))
        .collect();
    let redriven = project.redrive_offsets_after_load_reporting();
    let moved_lines = moved_lines(&project, &stored_offsets);
    let unrecognised_shot_kinds = db.unrecognised_shot_kinds().unwrap_or_default();
    if !unrecognised_shot_kinds.is_empty() {
        // The app writes the fail-closed Reference substitution through; the
        // loaded project already holds it. Only the private copy changes.
        if let Err(e) = db.repair_unrecognised_shot_kinds() {
            tracing::warn!(error = %e, "legacy open: shot kind repair failed on the copy");
        }
    }
    let kind_classification_pending = db.is_kind_classification_pending();
    let reclassified_shots = if kind_classification_pending {
        project.classify_virtual_shots(&ClassifyScope::WholeProject)
    } else {
        0
    };

    let stations = project.compute_station_coordinates();
    let mut integrity = project.check_structural_integrity();
    integrity.extend(project.check_merge_alignment());

    let extras = LegacyExtras {
        display_settings: db
            .load_display_settings()
            .unwrap_or_default()
            .into_iter()
            .collect::<BTreeMap<_, _>>(),
        resolved_warnings: db
            .load_resolved_warnings_verbatim()
            .map_err(|e| LegacyError::from_load(&e))?,
        speleo_link: db
            .load_speleo_link()
            .map_err(|e| LegacyError::from_load(&e))?,
        speleo_undo_chain: db
            .load_speleo_undo_chain()
            .map_err(|e| LegacyError::from_load(&e))?,
        speleo_undo_watermark: db
            .load_speleo_undo_watermark()
            .map_err(|e| LegacyError::from_load(&e))?,
    };
    // Verify the deadline before dropping `db`: best-effort queries above
    // (`backfill_resolved_warning_uuids`, `unrecognised_shot_kinds`,
    // `load_display_settings`) discard SQLite errors, so an interrupt there
    // must not return a silently truncated LegacySurvey.
    remaining_budget(expires, opts.sqlite_deadline)?;
    drop(db);

    let (adjusted_positions, adjustment_failures) = if opts.with_adjusted {
        // As `AppState::get_adjusted_stations`: the by-value solve on a clone.
        let adjusted = project
            .clone()
            .into_adjusted_stations(&opts.closure_adjustment);
        (Some(positions_of(&adjusted.stations)), adjusted.failures)
    } else {
        (None, Vec::new())
    };
    let adjustment_report = AdjustmentReport {
        skipped_closures: project
            .closures_across_one_shot()
            .iter()
            .map(SkippedClosure::from)
            .collect(),
        failures: adjustment_failures
            .iter()
            .map(AdjustmentFailureReport::from)
            .collect(),
        far_gps_fixes: project.far_gps_fixes(),
    };
    let component_anchors = project.component_anchors();

    // The wall clock the heal stamped: the edit time back to the file's, and
    // a merge the load created (an orphan closure promoted) dated by it too.
    let touched_modified_at = project.modified_at != loaded_modified_at;
    project.modified_at = loaded_modified_at;
    let mut created = Vec::new();
    for (i, merge) in project.station_merges.iter_mut().enumerate() {
        if merge.merged_at >= heal_started && !stored_merge_times.contains(&merge.merged_at) {
            merge.merged_at = loaded_modified_at;
            created.push(i);
        }
    }
    let promoted_closures = created
        .iter()
        .filter_map(|&i| {
            let merge = &project.station_merges[i];
            let a = project.resolve_key(&merge.station_a)?;
            let b = project.resolve_key(&merge.station_b)?;
            Some((a.into(), b.into()))
        })
        .collect();
    Ok(LegacySurvey {
        raw_positions: positions_of(&stations),
        adjusted_positions,
        adjustment_failures,
        adjustment_report,
        component_anchors,
        extras,
        history,
        schema_version,
        load: LoadReport {
            split_lines: gaps.split_lines,
            trimmed_lines: gaps.trimmed_lines,
            dropped_station_rows: gaps.dropped_station_rows,
            dropped_references: gaps.dropped_references,
            split_line_parents: gaps.split_line_parents,
            rebased_lines: gaps.rebased_lines,
            validation_stored,
            derived_shot_uuids,
            renamed_shot_uuids: redriven
                .renamed
                .iter()
                .map(|(line, old, new)| (line, old.to_owned(), new.to_owned()))
                .collect(),
            healed_offsets: redriven.healed,
            demoted_merges: redriven
                .demoted
                .iter()
                .map(|&(a, b)| (a.into(), b.into()))
                .collect(),
            promoted_closures,
            moved_lines,
            unrecognised_shot_kinds,
            kind_classification_pending,
            reclassified_shots,
            integrity,
            touched_modified_at,
            merges_created: created.len(),
        },
        project,
    })
}

/// The lines the re-solve moved from where the file stored them (`stored`, in
/// line order) by more than the reader's own reporting tolerance, and how far.
fn moved_lines(project: &LegacyProject, stored: &[(f64, f64)]) -> Vec<(LineId, f64)> {
    project
        .lines
        .iter()
        .zip(stored)
        .filter_map(|(line, before)| {
            let now = project.line_offset(line.id);
            let moved = (now.0 - before.0).hypot(now.1 - before.1);
            (moved.is_finite() && moved > LegacyProject::MERGE_ALIGNMENT_TOLERANCE_M)
                .then_some((line.id, moved))
        })
        .collect()
}

fn sniff(copy: &Path) -> Result<(), LegacyError> {
    let mut header = [0u8; 16];
    let mut file = std::fs::File::open(copy)?;
    let mut read = 0;
    while read < header.len() {
        let n = file.read(&mut header[read..])?;
        if n == 0 {
            return Err(LegacyError::NotSqlite);
        }
        read += n;
    }
    if &header == SQLITE_HEADER {
        Ok(())
    } else {
        Err(LegacyError::NotSqlite)
    }
}

fn remaining_budget(expires: Option<Instant>, fallback: Duration) -> Result<Duration, LegacyError> {
    let Some(deadline) = expires else {
        return Ok(fallback);
    };
    let now = Instant::now();
    if now >= deadline {
        return Err(LegacyError::Corrupt(
            "interrupted: SQLite deadline exceeded".to_string(),
        ));
    }
    Ok(deadline.saturating_duration_since(now))
}

fn open_inspection_connection(
    copy: &Path,
    max_value_bytes: i32,
    expires: Option<Instant>,
) -> Result<rusqlite::Connection, LegacyError> {
    use rusqlite::config::DbConfig;
    use rusqlite::limits::Limit;

    remaining_budget(expires, Duration::ZERO)?;
    let sql = |e: rusqlite::Error| LegacyError::from_sqlite(&e);
    let mut conn = rusqlite::Connection::open_with_flags(
        copy,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(sql)?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
        .map_err(sql)?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)
        .map_err(sql)?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)
        .map_err(sql)?;
    conn.set_limit(Limit::SQLITE_LIMIT_LENGTH, max_value_bytes)
        .map_err(sql)?;
    if let Some(deadline) = expires {
        conn.progress_handler(1_000, Some(move || Instant::now() >= deadline))
            .map_err(sql)?;
    }
    conn.execute_batch(
        "PRAGMA mmap_size = 0; PRAGMA cell_size_check = ON; PRAGMA temp_store = FILE;",
    )
    .map_err(sql)?;
    crate::persistence::journal::limit_pages(&conn, max_value_bytes as u64)
        .map_err(|e| LegacyError::from_load(&e))?;
    Ok(conn)
}

/// Refuse schema objects that would run file-chosen SQL, and read the
/// stamped schema version and the history row counts, before anything
/// migrates the copy. Read-write, so a hot journal is rolled back first, as
/// the app's own open would.
fn inspect(
    copy: &Path,
    max_value_bytes: i32,
    expires: Option<Instant>,
) -> Result<(i32, HistoryPresence), LegacyError> {
    let sql = |e: rusqlite::Error| LegacyError::from_sqlite(&e);
    let conn = open_inspection_connection(copy, max_value_bytes, expires)?;

    if let Some(refused) = refused_schema_object(&conn).map_err(sql)? {
        return Err(LegacyError::RefusedSchema(refused));
    }

    let history = HistoryPresence {
        undo_rows: count_rows(&conn, "undo_stack").map_err(sql)?,
        redo_rows: count_rows(&conn, "redo_stack").map_err(sql)?,
    };

    let stamped: i32 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(sql)?;
    if stamped < 0 {
        return Err(LegacyError::Corrupt(format!(
            "negative schema version {stamped}"
        )));
    }
    if stamped > 0 {
        remaining_budget(expires, Duration::ZERO)?;
        return Ok((stamped, history));
    }
    let has_column: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('project') WHERE name = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .map_err(sql)?;
    if has_column == 0 {
        remaining_budget(expires, Duration::ZERO)?;
        return Ok((0, history));
    }
    let claimed: Option<i32> = conn
        .query_row("SELECT schema_version FROM project LIMIT 1", [], |row| {
            row.get(0)
        })
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            e => Err(e),
        })
        .map_err(sql)?;
    remaining_budget(expires, Duration::ZERO)?;
    Ok((claimed.unwrap_or(0).max(0), history))
}

/// Rows in `table`, or 0 when the file has no such table. `table` is one of
/// this crate's fixed names, never file content.
fn count_rows(conn: &rusqlite::Connection, table: &str) -> rusqlite::Result<u64> {
    let exists: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [table],
        |row| row.get(0),
    )?;
    if exists == 0 {
        return Ok(0);
    }
    let count: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |row| {
        row.get(0)
    })?;
    Ok(u64::try_from(count).unwrap_or(0))
}

/// The namespace `stalx-reader` derives missing shot uuids in; shared so the
/// two readers agree on every derived id.
const DERIVED_UUID_NAMESPACE: uuid::Uuid =
    uuid::Uuid::from_u128(0x6f1d_2c3e_8b4a_4e57_9c1d_5a7e_0b3f_2d91);

/// Fill a missing (or empty) shot uuid, and replace the later of two equal
/// uuids in one line, with a uuid derived from the shot's place and stored
/// id, so the same file always opens to the same ids. `stalx-reader`'s rule,
/// in place of the app's random `ensure_shot_uuids` (and of the random
/// re-mint `ensure_unique_shot_uuids` would make in the re-drive).
fn derive_missing_shot_uuids(project: &mut LegacyProject) -> BTreeSet<(LineId, String)> {
    let mut derived = BTreeSet::new();
    for line in &mut project.lines {
        let mut seen: HashSet<String> = HashSet::new();
        for (i, shot) in line.shots.iter_mut().enumerate() {
            let keep = shot
                .uuid
                .as_ref()
                .is_some_and(|u| !u.is_empty() && seen.insert(u.clone()));
            if keep {
                continue;
            }
            let name = format!("{}/{i}/{}", line.id, shot.uuid.as_deref().unwrap_or(""));
            // The namespace is public, so a file can hold a uuid equal to the
            // one derived here; step past it rather than reuse it.
            let id = (0..u32::MAX)
                .map(|n| match n {
                    0 => uuid::Uuid::new_v5(&DERIVED_UUID_NAMESPACE, name.as_bytes()),
                    n => uuid::Uuid::new_v5(
                        &DERIVED_UUID_NAMESPACE,
                        format!("{name}#{n}").as_bytes(),
                    ),
                })
                .map(|id| id.to_string())
                .find(|id| seen.insert(id.clone()))
                .unwrap_or_default();
            shot.uuid = Some(id.clone());
            derived.insert((line.id, id));
        }
    }
    derived
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "unit tests fail loudly on setup or assertion errors"
)]
mod tests {
    use super::{inspect, open_inspection_connection, remaining_budget};
    use crate::{write_v18, LegacyError, LegacyExtras, LegacyProject, SUPPORTED_SCHEMA_VERSION};
    use std::time::{Duration, Instant};

    #[test]
    fn remaining_budget_handles_expired_active_and_unbounded_deadlines() {
        let past = Instant::now()
            .checked_sub(Duration::from_millis(1))
            .unwrap();
        let err = remaining_budget(Some(past), Duration::from_secs(10)).unwrap_err();
        assert!(
            matches!(&err, LegacyError::Corrupt(msg) if msg.contains("interrupted")),
            "{err}"
        );

        let future = Instant::now() + Duration::from_secs(5);
        let rem = remaining_budget(Some(future), Duration::ZERO).unwrap();
        assert!(rem > Duration::ZERO && rem <= Duration::from_secs(5));

        let unbounded = remaining_budget(None, Duration::MAX).unwrap();
        assert_eq!(unbounded, Duration::MAX);
    }

    #[test]
    fn inspect_aborts_when_deadline_is_already_expired() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("newer.stalx");
        let project = LegacyProject::new("DeadlineCheck".to_string(), None);
        std::fs::write(
            &path,
            write_v18(&project, &LegacyExtras::default()).unwrap(),
        )
        .unwrap();
        rusqlite::Connection::open(&path)
            .unwrap()
            .pragma_update(None, "user_version", SUPPORTED_SCHEMA_VERSION + 1)
            .unwrap();

        let err = inspect(&path, i32::MAX, Some(Instant::now())).unwrap_err();
        assert!(
            matches!(&err, LegacyError::Corrupt(msg) if msg.contains("interrupted")),
            "expected deadline interrupt inside inspect, got: {err}"
        );
    }

    #[test]
    fn inspection_connection_interrupts_long_running_query_on_deadline() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("slow.stalx");
        let project = LegacyProject::new("SlowQuery".to_string(), None);
        std::fs::write(
            &path,
            write_v18(&project, &LegacyExtras::default()).unwrap(),
        )
        .unwrap();

        let expires = Some(Instant::now() + Duration::from_millis(100));
        let conn = open_inspection_connection(&path, i32::MAX, expires).unwrap();
        let err = conn
            .query_row(
                "WITH RECURSIVE cnt(x) AS (
                    SELECT 1 UNION ALL SELECT x + 1 FROM cnt
                 ) SELECT SUM(x) FROM cnt",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap_err();
        assert_eq!(
            err.sqlite_error_code(),
            Some(rusqlite::ErrorCode::OperationInterrupted),
            "expected progress_handler to interrupt long query, got: {err}"
        );
    }

    fn synthetic_journal_at(
        count: u32,
        db_pages: u32,
        sector: u32,
        page_size: u32,
        pgno_offset: usize,
        pgno: u32,
    ) -> Vec<u8> {
        let mut bytes = vec![0u8; pgno_offset + 4 + page_size as usize + 4];
        bytes[0..8].copy_from_slice(b"\xd9\xd5\x05\xf9\x20\xa1\x63\xd7");
        bytes[8..12].copy_from_slice(&count.to_be_bytes());
        bytes[16..20].copy_from_slice(&db_pages.to_be_bytes());
        bytes[20..24].copy_from_slice(&sector.to_be_bytes());
        bytes[24..28].copy_from_slice(&page_size.to_be_bytes());
        bytes[pgno_offset..pgno_offset + 4].copy_from_slice(&pgno.to_be_bytes());
        bytes
    }

    fn synthetic_journal(
        count: u32,
        db_pages: u32,
        sector: u32,
        page_size: u32,
        pgno: u32,
    ) -> Vec<u8> {
        let layout_sector = if sector == 0 { 512 } else { sector as usize };
        synthetic_journal_at(count, db_pages, sector, page_size, layout_sector, pgno)
    }

    fn synthetic_wal(page_size: u32, pgno: u32, db_size: u32) -> Vec<u8> {
        let mut bytes = vec![0u8; 32 + 24 + page_size as usize];
        bytes[0..4].copy_from_slice(&0x377f_0682_u32.to_be_bytes());
        bytes[4..8].copy_from_slice(&3_007_000_u32.to_be_bytes());
        bytes[8..12].copy_from_slice(&page_size.to_be_bytes());
        bytes[16..24].copy_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);
        bytes[32..36].copy_from_slice(&pgno.to_be_bytes());
        bytes[36..40].copy_from_slice(&db_size.to_be_bytes());
        bytes[40..48].copy_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);
        bytes
    }

    #[test]
    fn open_path_refuses_zero_count_and_invalid_sector_journals_with_high_pgno() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hostile.stalx");
        let project = LegacyProject::new("JournalBounds".to_string(), None);
        std::fs::write(
            &path,
            write_v18(&project, &LegacyExtras::default()).unwrap(),
        )
        .unwrap();
        let journal = super::sidecar_of(&path, "-journal");
        let opts = super::OpenOptions {
            max_file_bytes: 1024 * 1024,
            ..Default::default()
        };
        for (label, bytes) in [
            ("zero count", synthetic_journal(0, 0, 512, 4096, 1_000_000)),
            ("zero sector", synthetic_journal(0, 0, 0, 4096, 1_000_000)),
            (
                "zero sector with count",
                synthetic_journal(1, 0, 0, 4096, 1_000_000),
            ),
            (
                "sector 256 hiding high pgno at offset 512",
                synthetic_journal_at(1, 0, 256, 4096, 512, 1_000_000),
            ),
            (
                "sector 256 with high pgno at offset 256",
                synthetic_journal_at(1, 0, 256, 4096, 256, 1_000_000),
            ),
        ] {
            std::fs::write(&journal, &bytes).unwrap();
            let err = super::open_path(&path, &opts).unwrap_err();
            assert!(
                matches!(err, LegacyError::Corrupt(_)),
                "{label}: expected refusal, got {err:?}"
            );
        }
        std::fs::remove_file(&journal).unwrap();

        let wal = super::sidecar_of(&path, "-wal");
        std::fs::write(&wal, synthetic_wal(4096, 1_000_000, 2)).unwrap();
        let err = super::open_path(&path, &opts).unwrap_err();
        assert!(
            matches!(err, LegacyError::Corrupt(_)),
            "wal high pgno: expected refusal, got {err:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn open_path_rejects_fifo_and_symlinked_sidecars() {
        let dir = tempfile::tempdir().unwrap();
        let opts = super::OpenOptions::default();

        let fifo = dir.path().join("pipe.stalx");
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap();
        assert!(status.success(), "mkfifo failed");
        let err = super::open_path(&fifo, &opts).unwrap_err();
        assert!(
            matches!(err, LegacyError::Io(_)),
            "expected Io error for FIFO path, got {err:?}"
        );

        let path = dir.path().join("cave.stalx");
        let project = LegacyProject::new("SidecarGuards".to_string(), None);
        std::fs::write(
            &path,
            write_v18(&project, &LegacyExtras::default()).unwrap(),
        )
        .unwrap();
        let target = dir.path().join("regular-target");
        std::fs::write(&target, b"not a sidecar").unwrap();

        for suffix in ["-wal", "-journal"] {
            let sidecar = super::sidecar_of(&path, suffix);
            std::os::unix::fs::symlink(&target, &sidecar).unwrap();
            let err = super::open_path(&path, &opts).unwrap_err();
            assert!(
                matches!(err, LegacyError::Io(_)),
                "expected Io error for symlinked {suffix}, got {err:?}"
            );
            std::fs::remove_file(&sidecar).unwrap();

            let status = std::process::Command::new("mkfifo")
                .arg(&sidecar)
                .status()
                .unwrap();
            assert!(status.success(), "mkfifo sidecar failed");
            let err = super::open_path(&path, &opts).unwrap_err();
            assert!(
                matches!(err, LegacyError::Io(_)),
                "expected Io error for FIFO {suffix}, got {err:?}"
            );
            std::fs::remove_file(&sidecar).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn open_path_canonicalizes_cross_directory_symlink_and_reads_target_wal() {
        let dir = tempfile::tempdir().unwrap();
        let target_dir = dir.path().join("target");
        let alias_dir = dir.path().join("alias");
        std::fs::create_dir_all(&target_dir).unwrap();
        std::fs::create_dir_all(&alias_dir).unwrap();

        let real_path = target_dir.join("real.stalx");
        let project = LegacyProject::new("BeforeWal".to_string(), None);
        std::fs::write(
            &real_path,
            write_v18(&project, &LegacyExtras::default()).unwrap(),
        )
        .unwrap();

        // Keep a reader open while committing in WAL mode so the updated name
        // lives strictly in target_dir/real.stalx-wal, not in the main file.
        let writer = rusqlite::Connection::open(&real_path).unwrap();
        writer.pragma_update(None, "journal_mode", "WAL").unwrap();
        writer
            .pragma_update(None, "wal_autocheckpoint", 0i64)
            .unwrap();
        let reader = rusqlite::Connection::open_with_flags(
            &real_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        reader
            .execute_batch("BEGIN; SELECT count(*) FROM project;")
            .unwrap();
        writer
            .execute("UPDATE project SET name = 'FromTargetWal'", [])
            .unwrap();
        assert!(
            super::sidecar_of(&real_path, "-wal")
                .metadata()
                .unwrap()
                .len()
                > 0,
            "WAL sidecar must hold the uncommitted checkpoint frame"
        );

        let alias_path = alias_dir.join("alias.stalx");
        std::os::unix::fs::symlink(&real_path, &alias_path).unwrap();

        let opened = super::open_path(&alias_path, &super::OpenOptions::default()).unwrap();
        assert_eq!(
            opened.project.name, "FromTargetWal",
            "open_path must read the WAL beside the canonical target"
        );
        drop(reader);
        drop(writer);
    }
}
