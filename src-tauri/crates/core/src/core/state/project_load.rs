//! Opening a project file (plan 6.1, 6.6, 7; C0).
//!
//! The bytes are read once and fingerprinted (the save guard), then sniffed:
//! - version 2 JSON: `stalx_v2::decode` (count limits, `format` / `version` /
//!   `conventions` / `requires`, `validate`). An unknown `requires` feature
//!   or unknown structural content opens read-only (`Extras.read_only`); an
//!   invalid survey is refused with the salvage route's message; the history
//!   is decoded entry by entry and dropped whole with the banner on any
//!   failure. Files carrying per-line station aliases are upgraded on open.
//!   The app drops incompatible history, shows a conversion notice and
//!   keeps the original in Recovery on the first survey save.
//! - legacy SQLite: `migrate::migrate_path_for_app` with the user's
//!   least-squares config (the frozen 0.6.0 open, then the conversion and its
//!   verification). The project remembers its legacy origin: the first save
//!   upgrades the file after backing the original up. The history is
//!   dropped with the existing banner; the conversion notice is kept when
//!   the verification moved slots or left anything unexplained.
//!
//! Legacy link preflight and migration recover journals on private copies.
//! A linked version 2 file whose undo mode was never set gets this machine's by a
//! local-only save that copies the history byte for byte
//! ([`AppState::persist_pending_local_state`]).
//!
//! The read runs without any lock (a legacy migration takes seconds), so the
//! file can change between the read and the commit: one of our own writes (a
//! save, a SpeleoDB local-only save, Save As or Save a Copy onto that path) or
//! another program's. The commit verifies the streaming SHA-256 fingerprint
//! outside `project.lock()`, then re-checks file metadata and whether the live
//! open session's fingerprint changed during that hash under `project.lock()`,
//! refusing a read the file no longer holds; the open then reads it again, up
//! to [`OPEN_ATTEMPTS`] reads. Our own writes are serialized by that guard, so
//! a second read converges; a file another program keeps rewriting is opened as
//! last read, and the save guard then says so at the next save.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::display_store::DisplayKeys;
use super::open_file::FileState;
use super::speleodb_cache::OpenProjectToken;
use super::speleodb_cache_install::PreparedDownload;
use super::AppState;
use crate::core::loading::{
    clamp_quoted_error, DisplaySettings, LoadError, LoadProjectFullResult, LoadingPhase,
    ProgressEmitter,
};
use crate::core::{CommandResult, HistoryDropped};
use crate::models::survey::changeset::EntryLimits;
use crate::models::survey::Project;
use crate::persistence::migrate::{LegacyError, MigrateError};
use crate::persistence::stalx_v2::{
    decode, open_sniffed, DecodeError, DecodeOptions, Fingerprint, History, OpenedFile,
    MAX_PROJECT_FILE_BYTES,
};
use crate::speleodb::SpeleoDbError;

/// A project file read into memory, not yet committed into the slot.
pub(crate) struct Opened {
    pub(crate) project: Project,
    pub(crate) file: FileState,
    /// The history the file holds (version 2), loaded into the stacks at
    /// commit; empty for a migrated file.
    pub(crate) history: History,
    /// An open can recover a legacy survey without these datums. A source
    /// for Add or Merge must be complete.
    pub(super) datums_dropped_invalid: usize,
    /// Why the history was dropped before the commit (a legacy file's).
    pub(crate) history_dropped: Option<HistoryDropped>,
    /// Shots a legacy file stored with a kind 0.6.0 could not read (#27),
    /// for the load's notice; empty for a version 2 file.
    pub(crate) unrecognised_shot_kinds: Vec<crate::models::UnrecognisedShotKind>,
    /// A reload of the open project's own file
    /// ([`AppState::do_reload_project_full`]): the session (generation) it
    /// replaces. The commit refuses it, with nothing committed, when that
    /// session is no longer the open one or the open project no longer has
    /// this path. `None` for every other open.
    pub(crate) replacing: Option<u64>,
}

/// Fast filesystem stat identity captured alongside a streaming SHA-256 check.
#[derive(Debug, Clone, PartialEq, Eq)]
struct DiskStat {
    len: u64,
    modified: std::time::SystemTime,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
    #[cfg(not(unix))]
    created: Option<std::time::SystemTime>,
}

impl DiskStat {
    fn from_metadata(meta: &std::fs::Metadata) -> Option<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt as _;
        Some(Self {
            len: meta.len(),
            modified: meta.modified().ok()?,
            #[cfg(unix)]
            dev: meta.dev(),
            #[cfg(unix)]
            ino: meta.ino(),
            #[cfg(unix)]
            ctime: meta.ctime(),
            #[cfg(unix)]
            ctime_nsec: meta.ctime_nsec(),
            #[cfg(not(unix))]
            created: meta.created().ok(),
        })
    }

    fn of_path(path: &Path) -> Option<Self> {
        Self::from_metadata(&std::fs::metadata(path).ok()?)
    }
}

/// Optional stat snapshot of SQLite sidecar files (`-journal`, `-wal`).
#[derive(Debug, Clone, PartialEq, Eq)]
enum SidecarStat {
    Absent,
    Present(DiskStat),
}

impl SidecarStat {
    fn of_path(path: &Path) -> Option<Self> {
        match std::fs::symlink_metadata(path) {
            Ok(meta) => Some(Self::Present(DiskStat::from_metadata(&meta)?)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(Self::Absent),
            Err(_) => None,
        }
    }
}

fn legacy_sidecar_stats(path: &Path) -> Option<[SidecarStat; 2]> {
    let mut journal = path.as_os_str().to_os_string();
    journal.push("-journal");
    let mut wal = path.as_os_str().to_os_string();
    wal.push("-wal");
    Some([
        SidecarStat::of_path(Path::new(&journal))?,
        SidecarStat::of_path(Path::new(&wal))?,
    ])
}

/// Result of running the full-file SHA-256 verification outside `project.lock()`.
enum DiskCheck {
    NoFile,
    Changed,
    Matches {
        main: DiskStat,
        sidecars: Option<[SidecarStat; 2]>,
    },
}

impl DiskCheck {
    /// Fast stat-only re-check under `project.lock()` (no file I/O or hashing).
    fn still_matches_locked(&self, path: Option<&Path>) -> bool {
        match self {
            Self::NoFile => true,
            Self::Changed => false,
            Self::Matches { main, sidecars } => {
                let Some(path) = path else {
                    return false;
                };
                if DiskStat::of_path(path).as_ref() != Some(main) {
                    return false;
                }
                if let Some(expected_sidecars) = sidecars {
                    if legacy_sidecar_stats(path).as_ref() != Some(expected_sidecars) {
                        return false;
                    }
                }
                true
            }
        }
    }
}

impl Opened {
    /// Verify the file on disk against `self.file.fingerprint` (and SQLite
    /// sidecars for legacy files) without holding `project.lock()`.
    fn check_still_on_disk_unlocked(&self) -> DiskCheck {
        let (Some(path), Some(expected)) = (
            self.project.file_path.as_deref(),
            self.file.fingerprint.as_ref(),
        ) else {
            return DiskCheck::NoFile;
        };
        let Ok(Some(meta)) = Fingerprint::matches_path_with_metadata(path, expected) else {
            return DiskCheck::Changed;
        };
        let Some(main) = DiskStat::from_metadata(&meta) else {
            return DiskCheck::Changed;
        };
        let sidecars = if self.file.origin == super::open_file::FileOrigin::Legacy {
            let before = legacy_sidecar_stats(path);
            let matched =
                crate::persistence::legacy_copy::SidecarSnapshot::read(path, expected.len)
                    .is_ok_and(|current| current == self.file.legacy_sidecars);
            if !matched {
                return DiskCheck::Changed;
            }
            let after = legacy_sidecar_stats(path);
            match (before, after) {
                (Some(b), Some(a)) if b == a => Some(a),
                _ => return DiskCheck::Changed,
            }
        } else {
            None
        };
        DiskCheck::Matches { main, sidecars }
    }
}

/// How many times an open reads a file that changed between its read and its
/// commit; the last read is committed whatever the file holds by then.
const OPEN_ATTEMPTS: usize = 3;

/// The load error code of a reload [`AppState::do_reload_project_full`]
/// refuses for a reason of its own (no file, a SpeleoDB copy, a session that
/// moved); a file that does not open refuses with the load's own code.
pub(crate) const RELOAD_REFUSED_CODE: &str = "RELOAD_REFUSED";

/// What [`AppState::commit_opened`] does with a read the file no longer
/// holds (see the module docs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IfChanged {
    /// Refuse it: the caller reads the file again.
    ReadAgain,
    /// Commit it as read (the last attempt): the guard reports the change at
    /// the next save.
    OpenAsRead,
}

impl IfChanged {
    fn of_attempt(attempt: usize) -> Self {
        if attempt < OPEN_ATTEMPTS {
            Self::ReadAgain
        } else {
            Self::OpenAsRead
        }
    }
}

/// Why [`AppState::commit_opened`] committed nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NotCommitted {
    /// The file changed between the read and the commit (see the module
    /// docs): the caller reads it again.
    ChangedWhileOpening,
    /// A reload's session ([`Opened::replacing`]) is no longer the open one:
    /// nothing is replaced, and the open does not read again.
    SessionMoved,
}

/// How [`AppState::commit_opened_locked`] coordinates `file_io_lock` and
/// outgoing coalesced display toggles with its caller.
pub(super) struct CommitOpenIo<'a> {
    held_io: Option<&'a std::sync::MutexGuard<'a, ()>>,
    flush_outgoing_display: bool,
    carry_newer_display_since: Option<u64>,
}

impl<'a> CommitOpenIo<'a> {
    fn flush_outgoing() -> Self {
        Self {
            held_io: None,
            flush_outgoing_display: true,
            carry_newer_display_since: None,
        }
    }

    fn in_place_replacement(
        io_guard: &'a std::sync::MutexGuard<'a, ()>,
        snapshotted_display_seq: u64,
    ) -> Self {
        Self {
            held_io: Some(io_guard),
            flush_outgoing_display: false,
            carry_newer_display_since: Some(snapshotted_display_seq),
        }
    }
}

fn path_text(path: &Path) -> String {
    path.display().to_string()
}

pub(super) fn file_name(path: &Path) -> String {
    clamp_quoted_error(
        &path
            .file_name()
            .unwrap_or(path.as_os_str())
            .to_string_lossy(),
    )
}

/// The capped readers reserve InvalidData for a size refusal, including a
/// file that grew on the same handle. Other I/O errors retain their own code.
pub(super) fn sniff_error(path: &Path, error: &std::io::Error) -> LoadError {
    if error.kind() == std::io::ErrorKind::InvalidData {
        LoadError::too_large(&error.to_string(), &path_text(path))
    } else {
        LoadError::io(error, &path_text(path))
    }
}

/// The load error of a version 2 decode refusal.
pub(super) fn decode_error(path: &Path, error: &DecodeError) -> LoadError {
    let details = path_text(path);
    match error {
        DecodeError::TooLarge { .. } | DecodeError::RepairedTooLarge { .. } => {
            LoadError::too_large(&error.to_string(), &details)
        }
        DecodeError::TooComplex { limit, max } => {
            LoadError::too_complex(&format!("The file holds more than {max} {limit}"), &details)
        }
        DecodeError::TooDeep { .. } => {
            LoadError::too_complex("The file contains too many levels of nested data", &details)
        }
        DecodeError::Conventions { key, found } => {
            LoadError::unsupported_conventions(key, found, &details)
        }
        DecodeError::DeadlinePassed => LoadError::timeout(&details),
        DecodeError::Legacy => LoadError::cannot_convert(&error.to_string(), &details),
        DecodeError::NewerVersion { found, supported } => LoadError::newer_schema(
            &crate::models::NewerSchema {
                file: file_name(path),
                found: i32::try_from(*found).unwrap_or(i32::MAX),
                supported: i32::try_from(*supported).unwrap_or(i32::MAX),
            },
            &details,
        ),
        DecodeError::Invalid { .. } => LoadError::corrupt(
            format!(
                "The project breaks an invariant and cannot be opened normally: {}",
                clamp_quoted_error(&error.to_string())
            ),
            &details,
        ),
        // A feature this build does not know may relax the rule it breaks here.
        DecodeError::NewerFeatures { features, .. } => {
            LoadError::newer_features(&file_name(path), features, &details)
        }
        DecodeError::NotStalx
        | DecodeError::ByteOrderMark
        | DecodeError::UnsupportedVersion { .. }
        | DecodeError::Truncated { .. }
        | DecodeError::Syntax { .. }
        | DecodeError::BadValue { .. }
        | DecodeError::Missing { .. }
        | DecodeError::DuplicateKey { .. }
        | DecodeError::MissingEnd
        | DecodeError::DuplicateStation { .. } => {
            LoadError::corrupt(clamp_quoted_error(&error.to_string()), &details)
        }
    }
}

/// The frozen reader reports both SQLite's interrupt and its own clock
/// checks as text. Match the terminal error, since context can quote the file.
pub(super) fn legacy_timed_out(detail: &str) -> bool {
    detail == "interrupted"
        || detail.ends_with(": interrupted")
        || detail.ends_with("interrupted: SQLite deadline exceeded")
        || detail.ends_with("interrupted: Downloaded SQLite processing deadline exceeded")
}

/// The load error of a migration refusal.
pub(super) fn migrate_error(path: &Path, error: &MigrateError) -> LoadError {
    match error {
        MigrateError::Legacy(LegacyError::NewerSchema { found, supported }) => {
            LoadError::newer_schema(
                &crate::models::NewerSchema {
                    file: file_name(path),
                    found: *found,
                    supported: *supported,
                },
                &path_text(path),
            )
        }
        MigrateError::Legacy(LegacyError::RefusedSchema(refused)) => {
            LoadError::unsafe_file(refused, &path_text(path))
        }
        MigrateError::Legacy(LegacyError::Io(e)) => LoadError::io(e, &path_text(path)),
        MigrateError::Legacy(LegacyError::Corrupt(detail)) if legacy_timed_out(detail) => {
            LoadError::timeout(&path_text(path))
        }
        MigrateError::Legacy(LegacyError::TooLarge { .. })
        | MigrateError::LineIdOutOfRange(_)
        | MigrateError::DuplicateLineId(_)
        | MigrateError::StationIdsExhausted
        | MigrateError::Invalid(_) => {
            tracing::warn!(
                class = error.class(),
                purpose = "never call a healthy file corrupt",
                "this build cannot convert a legacy project"
            );
            LoadError::cannot_convert(&conversion_refusal_reason(error), &path_text(path))
        }
        MigrateError::Legacy(LegacyError::Corrupt(_) | LegacyError::NotSqlite) => {
            tracing::warn!(
                class = error.class(),
                "a legacy project could not be migrated"
            );
            let why = match error {
                MigrateError::Legacy(LegacyError::Corrupt(why)) => clamp_quoted_error(why),
                _ => error.to_string(),
            };
            LoadError::corrupt(
                format!(
                    "\"{}\" is damaged and cannot be opened normally. Details: {why}",
                    file_name(path)
                ),
                &path_text(path),
            )
        }
    }
}

/// What a file the conversion refuses needs, in words
/// ([`MigrateError::is_conversion_refusal`]).
pub(super) fn conversion_refusal_reason(error: &MigrateError) -> String {
    match error {
        MigrateError::Legacy(LegacyError::TooLarge { max }) => format!(
            "it is larger than the {} MiB this version reads",
            max / (1024 * 1024)
        ),
        other => other.to_string(),
    }
}

impl AppState {
    /// Read the project file at `path` into memory (no state changes).
    pub(crate) fn read_project_file(&self, path: &Path) -> Result<Opened, LoadError> {
        let options = DecodeOptions::default();
        let opened =
            open_sniffed(path, MAX_PROJECT_FILE_BYTES).map_err(|e| sniff_error(path, &e))?;
        match opened {
            OpenedFile::V2 { bytes, fingerprint } => {
                let mut decoded = decode(&bytes, &options).map_err(|e| decode_error(path, &e))?;
                let upgrade = decoded.upgrade();
                for note in &decoded.notes {
                    match note {
                        // Informative by the format's rule: a newer writer
                        // whose formulas change what users see also requires
                        // a feature, which opens the file read-only.
                        crate::persistence::stalx_v2::DecodeNote::OtherSolver { found }
                            if *found > crate::persistence::stalx_v2::SOLVER =>
                        {
                            tracing::warn!(
                                found,
                                ours = crate::persistence::stalx_v2::SOLVER,
                                "Saved by a newer solver; positions are derived with this \
                                 version's formulas"
                            );
                        }
                        _ => tracing::info!(note = ?note, "decode note"),
                    }
                }
                if let Some(reason) = decoded.read_only() {
                    tracing::warn!(
                        features = ?reason.unknown_features,
                        unknown_content = reason.unknown_content_total,
                        "Opening read-only: made with a newer Stalagmight"
                    );
                }
                let mut project = decoded.project;
                // Keep an earlier-v2 upgrading save on the link target, matching
                // the legacy branch below so `upgrade_v2` reads a regular file.
                let resolved;
                let path = if upgrade.is_some() && path.is_symlink() {
                    resolved = path.canonicalize().map_err(|e| sniff_error(path, &e))?;
                    resolved.as_path()
                } else {
                    path
                };
                project.file_path = Some(path.to_path_buf());
                let bytes = Arc::new(bytes);
                let legacy_display = std::mem::take(&mut decoded.extras.local.display);
                let mut file =
                    FileState::from_v2(decoded.extras, fingerprint, Some(Arc::clone(&bytes)));
                let keys = DisplayKeys::for_project(project.id.as_deref(), Some(path));
                self.display_persist
                    .load_for_file(&mut file, keys, &legacy_display);
                // A mark over exactly BASE's survey is stale (S2): the copy opens
                // clean, and the open's local-only save writes that. It judges
                // the bytes on disk, so an earlier version 2 file upgraded below
                // is judged as the file it still is until its first save.
                super::speleodb_base_survey::settle_on_open(&mut file, &bytes);
                let mut history = file.saved_history.clone();
                // An unreadable history member was already dropped by the
                // decoder (tier 3); the banner says so.
                let mut history_dropped = decoded
                    .notes
                    .iter()
                    .any(|n| {
                        matches!(
                            n,
                            crate::persistence::stalx_v2::DecodeNote::HistoryDropped { .. }
                        )
                    })
                    .then_some(HistoryDropped::Unreadable);
                if let Some(report) = upgrade {
                    tracing::info!(
                        records = report.records,
                        swapped = report.swapped.len(),
                        closures_archived = report.closures_archived,
                        lettered = report.lettered,
                        purpose = "open a version 2 file an earlier build wrote",
                        "Upgraded the project to kept stations in memory; the first save writes it"
                    );
                    // Its history describes the survey before the upgrade: it
                    // is not loaded (the banner says so), and a local-only
                    // rewrite keeps it in the file until that save.
                    if !history.is_empty() {
                        history_dropped = Some(HistoryDropped::EarlierVersion);
                    }
                    history = History::default();
                    file.upgrade_pending = true;
                    file.conversion =
                        super::conversion_notice::ConversionNotice::of_upgrade(&report);
                }
                file.dirty = false;
                Ok(Opened {
                    project,
                    file,
                    history,
                    history_dropped,
                    datums_dropped_invalid: 0,
                    unrecognised_shot_kinds: Vec::new(),
                    replacing: None,
                })
            }
            OpenedFile::Legacy { fingerprint } => {
                // Keep the database, sidecars and converting save on the same
                // target even if the alias is later redirected.
                let resolved;
                let path = if path.is_symlink() {
                    resolved = path.canonicalize().map_err(|e| sniff_error(path, &e))?;
                    resolved.as_path()
                } else {
                    path
                };
                let sidecars =
                    crate::persistence::legacy_copy::SidecarSnapshot::read(path, fingerprint.len)
                        .map_err(|e| sniff_error(path, &e))?;
                let config = self.get_config();
                let migrated = crate::persistence::migrate::migrate_path_for_app(
                    path,
                    &config.closure_adjustment,
                )
                .map_err(|e| migrate_error(path, &e))?;
                let report = &migrated.report;
                tracing::info!(
                    stations = report.stations,
                    clean = report.verification.is_clean(),
                    moved = report.verification.moved().slots,
                    purpose = "open a legacy project",
                    "Migrated a legacy project in memory; the first save upgrades it"
                );
                let mut project = migrated.project;
                if !migrated.extras.validation_stored {
                    project.settings.validation = config.validation;
                }
                project.file_path = Some(path.to_path_buf());
                let mut extras = migrated.extras;
                let legacy_display = std::mem::take(&mut extras.display_settings);
                let unrecognised_shot_kinds = std::mem::take(&mut extras.unrecognised_shot_kinds);
                let mut file =
                    FileState::from_migrated(extras, Some(fingerprint), &migrated.report);
                file.legacy_sidecars = sidecars;
                let keys = DisplayKeys::for_project(project.id.as_deref(), Some(path));
                self.display_persist
                    .load_for_file(&mut file, keys, &legacy_display);
                Ok(Opened {
                    project,
                    file,
                    history: History::default(),
                    history_dropped: migrated
                        .had_history
                        .then_some(HistoryDropped::EarlierVersion),
                    datums_dropped_invalid: report.datums_dropped_invalid,
                    unrecognised_shot_kinds,
                    replacing: None,
                })
            }
            OpenedFile::InvalidVersion { found } => Err(decode_error(
                path,
                &DecodeError::UnsupportedVersion { found },
            )),
            OpenedFile::Unknown { .. } => Err(LoadError::corrupt(
                "This is not a Stalagmight project file.",
                &path_text(path),
            )),
        }
    }

    /// Commit a read file into the project slot: the project, its file
    /// state, the edit gate, the undo stacks, the banner flags. The caller
    /// holds no lock. A lock held for the project that leaves is released
    /// first (detached). Returns the revision the commit made (read under its
    /// guard), the key of anything derived from the opened survey.
    ///
    /// When the file no longer holds the bytes `opened` was read from
    /// (checked under the guard; module docs), [`IfChanged::ReadAgain`]
    /// refuses with nothing committed: the caller reads it again. A reload
    /// ([`Opened::replacing`]) whose session is no longer the open one is
    /// refused the same way, before anything else is checked.
    pub(crate) fn commit_opened(
        &self,
        opened: Opened,
        if_changed: IfChanged,
    ) -> Result<
        (
            u64,
            u64,
            DisplaySettings,
            Vec<crate::models::UnrecognisedShotKind>,
        ),
        NotCommitted,
    > {
        if opened.replacing.is_none() {
            self.speleodb_release_held_lock_detached();
        }
        // Capture the live session's fingerprint before the unlocked hash so an
        // intervening in-app save on the same path triggers a retry, while a
        // reload of a stably externally modified file commits on attempt 1.
        let live_before_hash = self.with_file(|f| (f.session_id, f.fingerprint.clone()));
        // Run streaming SHA-256 outside `project.lock()` so large file opens
        // never block UI reads or commands, then re-verify with fast stat +
        // in-memory fingerprint checks once the lock is held.
        let disk_check = opened.check_still_on_disk_unlocked();
        let mut proj_guard = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(session) = opened.replacing {
            let open_path = proj_guard.as_ref().and_then(|p| p.file_path.as_deref());
            if self.speleodb_session_generation() != session
                || open_path != opened.project.file_path.as_deref()
            {
                tracing::info!(
                    purpose = "never replace a session the reload was not asked for",
                    "The project changed while its file was read again; nothing was replaced"
                );
                return Err(NotCommitted::SessionMoved);
            }
        }
        let open_same_file_changed = match (
            proj_guard.as_ref().and_then(|p| p.file_path.as_deref()),
            opened.project.file_path.as_deref(),
        ) {
            (Some(open_path), Some(new_path))
                if super::project_io::same_file(open_path, new_path) =>
            {
                self.with_file(|f| {
                    f.session_id != live_before_hash.0
                        || match (&f.fingerprint, &live_before_hash.1) {
                            (Some(live), Some(before)) => !live.same_content(before),
                            (None, None) => false,
                            _ => true,
                        }
                })
            }
            _ => false,
        };
        let still_on_disk = !open_same_file_changed
            && disk_check.still_matches_locked(opened.project.file_path.as_deref());
        if !still_on_disk {
            if if_changed == IfChanged::ReadAgain {
                tracing::info!(
                    purpose = "keep the save guard on the bytes on disk",
                    "The project file changed while it was opened; reading it again"
                );
                return Err(NotCommitted::ChangedWhileOpening);
            }
            tracing::warn!(
                attempts = OPEN_ATTEMPTS,
                purpose = "keep the save guard on the bytes on disk",
                "The project file kept changing while it was opened; opened as last read"
            );
        }
        let io = CommitOpenIo::flush_outgoing();
        let unrecognised = self.commit_opened_locked(&mut proj_guard, opened, None, io);
        let stored: HashMap<_, _> = self.with_file(|file| {
            file.display_settings()
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        });
        let raw_revision = self.current_raw_revision();
        let gas_revision = self.current_gas_revision();
        drop(proj_guard);
        self.persist_pending_local_state();
        Ok((
            raw_revision,
            gas_revision,
            DisplaySettings::from_stored(&stored),
            unrecognised,
        ))
    }

    /// [`Self::commit_opened`] under the caller's `project` guard, in ONE
    /// acquisition with whatever the caller did before (the prepared reload
    /// installs the file first). `carry_from` is the session generation whose
    /// edit claim the reopened project keeps (a fast-forward that keeps its
    /// edit session); `None` re-derives the gate from the link alone. The
    /// caller runs [`Self::persist_pending_local_state`] once the guard is
    /// dropped.
    pub(super) fn commit_opened_locked(
        &self,
        proj_guard: &mut Option<Project>,
        opened: Opened,
        carry_from: Option<u64>,
        io: CommitOpenIo<'_>,
    ) -> Vec<crate::models::UnrecognisedShotKind> {
        let Opened {
            project,
            mut file,
            history,
            history_dropped,
            datums_dropped_invalid: _,
            mut unrecognised_shot_kinds,
            replacing: _,
        } = opened;
        // A pull that migrated a legacy revision into this cache path left its
        // conversion and shot-kind notices for the open of the copy it installed
        // (`replace_cache_for_session`). An open of that path takes them, and
        // shows them only when it read exactly the installed bytes: a later
        // install or rewrite at the path describes other content. An open of
        // another project leaves them for the copy's own open.
        {
            if let Some(open_path) = project.file_path.as_deref() {
                let mut pending = self
                    .pending_download_notices
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let matched_key = pending
                    .keys()
                    .find(|key| super::project_io::same_file(open_path, key))
                    .cloned();
                if let Some(p) = matched_key.and_then(|key| pending.remove(&key)) {
                    let same_bytes = file
                        .fingerprint
                        .as_ref()
                        .is_some_and(|read| read.same_content(&p.installed));
                    if same_bytes {
                        if file.conversion.is_none() {
                            file.conversion = p.notice;
                        }
                        if unrecognised_shot_kinds.is_empty() {
                            unrecognised_shot_kinds = p.unrecognised_shot_kinds;
                        }
                    }
                }
            }
        }
        // A legacy file this session upgraded while it was closed (a Recents
        // rename, a SpeleoDB link strip) left its notice for this open. An open
        // that reads a legacy file there again (a restored original) has its own.
        if let Some(notice) = project
            .file_path
            .as_deref()
            .and_then(|p| self.take_pending_upgrade_notice(p))
        {
            if file.origin == super::open_file::FileOrigin::V2 && file.conversion.is_none() {
                file.conversion = Some(notice);
            }
        }
        // A legacy NULL undo mode is materialized from this machine's default
        // on first open, and made durable (#303): at once in a version 2 file,
        // by the converting save in a 0.6.0 one. It never asks on close: every
        // open of the 0.6.0 file materializes the same mode, so a close that
        // drops it loses nothing (pre-PR delta review finding 3; the rule on
        // `FileState::local_pending_asks`).
        let mut link = file.speleo_link();
        if let Some(l) = link.as_mut() {
            if self.materialize_undo_mode(l) {
                file.set_speleo_link(Some(l));
                file.local_pending = true;
            }
        }
        let watermark = file.extras.local.speleodb.inherited_through;
        let read_only = file.extras.read_only.is_some();
        let history_unreadable = history_dropped.is_some();
        file.path = project.file_path.clone();
        file.session_id = super::open_file::next_file_session_id();
        let mut follow_up_display = false;
        let outgoing_for_deferred;
        {
            let _owned_io;
            let _io_ref = match io.held_io {
                Some(guard) => guard,
                None => {
                    _owned_io = self
                        .file_io_lock
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    &_owned_io
                }
            };
            let mut current = if io.flush_outgoing_display {
                self.display_persist.lock_for_switch(&mut file)
            } else {
                self.display_persist.clear_scheduled_work();
                self.display_persist.seed_if_needed(&mut file);
                self.file
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
            };
            if let Some(since_seq) = io.carry_newer_display_since {
                if current.display_seq > since_seq {
                    file.display_settings = current.display_settings.clone();
                    file.display_seq = 1;
                    follow_up_display = true;
                }
            }
            let had_open = proj_guard.is_some();
            let incoming_path = file.path.clone();
            let incoming_fp = file.fingerprint.clone();
            let outgoing_path = had_open.then(|| current.path.clone()).flatten();
            let outgoing_fp = had_open.then(|| current.fingerprint.clone()).flatten();
            *proj_guard = Some(project);
            *current = file;
            outgoing_for_deferred =
                had_open.then_some((outgoing_path, outgoing_fp, incoming_path, incoming_fp));
        }
        if follow_up_display {
            let _ = self.display_persist.schedule();
        }
        {
            let mut session = self
                .speleodb
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.bump_speleodb_session();
            // FC-1 / H5: never carry an active edit gate across a reload/swap
            // into a file open read-only (e.g. a newer-version tip).
            self.speleodb_commit_open_gate(
                &mut session,
                link.as_ref(),
                if read_only { None } else { carry_from },
            );
        }
        self.bump_revision();
        *self
            .derived
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        self.set_history_discarded(false);
        self.note_history_dropped(history_dropped);
        self.sync_undo_depth_limit_for(link.as_ref());
        let dropped = {
            let mut stack = self
                .undo_stack
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            stack.set_inherited_through(watermark);
            stack
                .load_persisted(&history, &EntryLimits::default())
                .err()
        };
        let history_unread = read_only || history_unreadable || dropped.is_some();
        self.with_file(|file| file.history_unread = history_unread);
        self.note_history_dropped(dropped);
        self.initial_save_deferred
            .store(false, std::sync::atomic::Ordering::Relaxed);
        let deferred_shots = self.take_deferred_and_clear_unrecognised_shot_kinds();
        if let Some((out_path, out_fp, in_path, in_fp)) = outgoing_for_deferred {
            let same_bytes = matches!(
                (&out_path, &in_path, &out_fp, &in_fp),
                (Some(op), Some(ip), Some(ofp), Some(ifp))
                    if super::project_io::same_file(op, ip) && ofp.same_content(ifp)
            );
            if same_bytes {
                if unrecognised_shot_kinds.is_empty() {
                    unrecognised_shot_kinds = deferred_shots;
                }
            } else {
                self.restore_deferred_unrecognised_shot_kinds(out_path, out_fp, deferred_shots);
            }
        }
        unrecognised_shot_kinds
    }

    /// Write durable state the commit changed in memory only (a materialized
    /// undo mode, a stale un-uploaded mark cleared), now that no guard is
    /// held. The one write an open of a version 2 file makes; it copies the
    /// file's history byte for byte (review finding J-docs-tests-truth-3). A
    /// failure leaves it in memory for the next save.
    pub(super) fn persist_pending_local_state(&self) {
        if self.with_file(|f| f.local_pending) {
            if let Err(e) = self.persist_local_state_keeping_history() {
                tracing::warn!(error = %e, "Could not write the materialized undo mode; it stays in memory");
            }
        }
    }

    /// Open a project (the executor's `Command::OpenProject` and tests): no
    /// progress events, no canonical-storage guard.
    pub(super) fn open_project(&self, path: PathBuf) -> CommandResult {
        if self
            .open_file_path()
            .as_deref()
            .is_some_and(|open| super::project_io::same_file(open, &path))
        {
            self.flush_display_settings_best_effort();
        }
        let mut attempt = 1;
        loop {
            let opened = match self.read_project_file(&path) {
                Ok(opened) => opened,
                Err(error) => return CommandResult::failure(error.message),
            };
            match self.commit_opened(opened, IfChanged::of_attempt(attempt)) {
                Ok(_) => {
                    self.note_recent_project(&path);
                    return CommandResult::success();
                }
                Err(NotCommitted::ChangedWhileOpening) => attempt += 1,
                Err(NotCommitted::SessionMoved) => {
                    return CommandResult::failure(
                        "The project changed while it was opened".to_owned(),
                    )
                }
            }
        }
    }

    /// Install a prepared download at `dest` and open it in place, in ONE
    /// acquisition of the `project` guard (the fast-forward and the revision
    /// swap): there is no window in which the old project is closed and the
    /// new one not yet open, so nothing can slip in between.
    ///
    /// `consent` is the open project the transition was decided over
    /// (generation and revision, [`OpenProjectToken`]), re-checked before and
    /// again under the guard together with the open link's identity: an edit
    /// made while the download ran, or a different project opened meanwhile,
    /// refuses with [`SpeleoDbError::SessionMoved`] before a byte is written.
    /// `editing` carries the edit claim bound to the consent's generation into
    /// the reopened project (a fast-forward inside an edit session); a reload
    /// never starts a session, so a claim released before it leaves the
    /// project read-only.
    ///
    /// Deliberately without the canonical-storage guard of
    /// `do_load_project_full` (`foreign_link`): `dest` is always the managed
    /// cache path of the project being reloaded.
    pub(super) fn open_project_download(
        &self,
        mut prepared: PreparedDownload,
        dest: PathBuf,
        consent: OpenProjectToken,
        editing: bool,
        expected: super::speleodb_cache::ReplaceGuard,
    ) -> Result<(), SpeleoDbError> {
        tracing::info!(
            path = ?dest,
            purpose = "reload a SpeleoDB project in place",
            "Installing and opening a downloaded project"
        );
        let link_matches = || {
            self.speleodb_open_link().is_ok_and(|live| {
                prepared.link.project_id == live.project_id
                    && crate::speleodb::auth::normalize_endpoint(&prepared.link.endpoint)
                        == crate::speleodb::auth::normalize_endpoint(&live.endpoint)
            })
        };
        {
            let _guard = self
                .project
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if !self.open_project_token_holds_locked(consent) || !link_matches() {
                return Err(SpeleoDbError::SessionMoved);
            }
        }
        let mut proj_guard = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !self.open_project_token_holds_locked(consent) || !link_matches() {
            return Err(SpeleoDbError::SessionMoved);
        }
        if self
            .active_loading
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
        {
            return Err(SpeleoDbError::SessionMoved);
        }
        let io_guard = self
            .file_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let snapshotted_display_seq = self.with_file(|file| file.display_seq);
        let display = self.outgoing_display(proj_guard.as_ref(), &dest);
        let incoming_keys = DisplayKeys::for_project(prepared.project.id.as_deref(), Some(&dest));
        let same_id = proj_guard
            .as_ref()
            .is_some_and(|p| p.id == prepared.project.id);
        let (existing, written) =
            self.display_persist
                .save_cache_display(&incoming_keys, &display, same_id);
        let outgoing = proj_guard
            .as_ref()
            .filter(|p| {
                p.file_path
                    .as_deref()
                    .is_some_and(|path| super::project_io::same_file(path, &dest))
            })
            .map_or_else(
                || {
                    if std::fs::symlink_metadata(&dest).is_ok() {
                        super::speleodb_reload::OutgoingCacheState::Unknown
                    } else {
                        super::speleodb_reload::OutgoingCacheState::Absent
                    }
                },
                |p| {
                    let (link, is_legacy_origin, parity) = self.with_file(|file| {
                        (
                            file.speleo_link(),
                            file.origin == super::open_file::FileOrigin::Legacy,
                            file.legacy_parity.clone(),
                        )
                    });
                    super::speleodb_reload::OutgoingCacheState::Known(
                        super::speleodb_reload::OutgoingCache {
                            project: p,
                            link,
                            is_legacy_origin,
                            parity,
                        },
                    )
                },
            );
        let fingerprint = self.install_prepared(
            &mut prepared,
            &dest,
            &incoming_keys,
            &display,
            &written,
            expected,
            outgoing,
        )?;
        let io = if existing.is_some() {
            // Late toggles belong to the outgoing project only.
            CommitOpenIo {
                held_io: Some(&io_guard),
                ..CommitOpenIo::flush_outgoing()
            }
        } else {
            CommitOpenIo::in_place_replacement(&io_guard, snapshotted_display_seq)
        };
        let opened = prepared.into_opened(
            dest.clone(),
            fingerprint,
            incoming_keys,
            existing.unwrap_or(display),
            !written.persisted(),
        );
        let carry_from = editing.then_some(consent.generation);
        let unrecognised = self.commit_opened_locked(&mut proj_guard, opened, carry_from, io);
        if !unrecognised.is_empty() {
            tracing::warn!(
                count = unrecognised.len(),
                "Shots with an unreadable kind were loaded as Reference"
            );
        }
        self.set_reload_unrecognised_shot_kinds(unrecognised);
        drop(io_guard);
        drop(proj_guard);
        self.persist_pending_local_state();
        self.note_recent_project(&dest);
        tracing::info!(
            path = ?dest,
            purpose = "reload a SpeleoDB project in place",
            "Project reloaded"
        );
        Ok(())
    }

    /// Load a project with full progress reporting (the `load_project_full`
    /// IPC). All computation happens before the commit; cancellation is
    /// honoured up to the commit, which is not cancellable.
    pub fn do_load_project_full(&self, path: PathBuf) -> Result<LoadProjectFullResult, LoadError> {
        let sink = self
            .get_event_sink()
            .ok_or_else(|| LoadError::internal("EventSink not initialized"))?;
        tracing::info!(path = ?path, purpose = "load project for workspace", "Starting full project load");
        if self
            .open_file_path()
            .as_deref()
            .is_some_and(|open| super::project_io::same_file(open, &path))
        {
            return Err(LoadError::already_open());
        }
        let cancel_token = self.start_new_load();
        let mut progress = ProgressEmitter::new_for_open(sink, Arc::clone(&cancel_token));
        let result = self.load_full(&path, &mut progress, None, LoadFormat::Wire);
        let result = result.and_then(LoadedOutput::into_wire);
        self.clear_active_load(&cancel_token);
        result
    }

    /// Binary counterpart to [`Self::do_load_project_full`] (the
    /// `load_project_full_binary` IPC): packs directly from the opened
    /// `Project` and its raw layout into the msgpack binary envelope without
    /// building an intermediate `ProjectWire` (`Vec<Shot>`) or `Vec<Station>`.
    pub fn do_load_project_full_binary(&self, path: PathBuf) -> Result<Vec<u8>, LoadError> {
        let sink = self
            .get_event_sink()
            .ok_or_else(|| LoadError::internal("EventSink not initialized"))?;
        tracing::info!(path = ?path, purpose = "load project for workspace", "Starting full binary project load");
        if self
            .open_file_path()
            .as_deref()
            .is_some_and(|open| super::project_io::same_file(open, &path))
        {
            return Err(LoadError::already_open());
        }
        let cancel_token = self.start_new_load();
        let mut progress = ProgressEmitter::new_for_open(sink, Arc::clone(&cancel_token));
        let envelope = self.load_full(&path, &mut progress, None, LoadFormat::Binary);
        let envelope = envelope.and_then(LoadedOutput::into_binary);
        self.clear_active_load(&cancel_token);
        let envelope = envelope?;
        crate::core::load_binary::encode_envelope(&envelope)
            .map_err(|e| LoadError::internal(format!("encode binary: {e}")))
    }

    /// Open the open project's own file again as it is on disk now, in place
    /// of the session (the `reload_project_full_binary` IPC: the save
    /// prompt's "Use the file's version", plan 6.5), discarding the session's
    /// unsaved changes as the user chose. ONE operation: the file is read and
    /// decoded (or converted, for a 0.6.0 file) exactly as a load reads it,
    /// and only a read that succeeded replaces the session, in the commit a
    /// load makes; the result is the load's. A file that is gone, unreadable
    /// or no longer a project, a session that moved during the read, or a
    /// cancel refuses with the session and its unsaved changes untouched.
    ///
    /// It used to be a check (`project_file_reload_refusal`), a close and a
    /// load: three reads of a file a sync client could rewrite between them,
    /// and a load the frontend could still refuse after the close had
    /// dropped the edits (pre-PR delta review finding 2). A SpeleoDB copy is
    /// refused: its reload belongs to the sync.
    pub fn do_reload_project_full(&self) -> Result<LoadProjectFullResult, LoadError> {
        self.flush_display_settings_best_effort();
        let (sink, path, session) = self.prepare_reload()?;
        let cancel_token = self.start_new_load();
        let mut progress = ProgressEmitter::new_for_open(sink, Arc::clone(&cancel_token));
        let result = self
            .load_full(&path, &mut progress, Some(session), LoadFormat::Wire)
            .and_then(LoadedOutput::into_wire);
        self.clear_active_load(&cancel_token);
        if let Err(e) = &result {
            tracing::warn!(
                code = %e.code,
                purpose = "never drop unsaved changes for a reload that would fail",
                "The open project's file was not opened again: {}",
                e.message
            );
        }
        result
    }

    /// Binary counterpart to [`Self::do_reload_project_full`] (the
    /// `reload_project_full_binary` IPC): packs directly from the reloaded
    /// `Project` and its raw layout without building intermediate
    /// `ProjectWire` / `Vec<Station>` copies.
    pub fn do_reload_project_full_binary(&self) -> Result<Vec<u8>, LoadError> {
        self.flush_display_settings_best_effort();
        let (sink, path, session) = self.prepare_reload()?;
        let cancel_token = self.start_new_load();
        let mut progress = ProgressEmitter::new_for_open(sink, Arc::clone(&cancel_token));
        let envelope = self.load_full(&path, &mut progress, Some(session), LoadFormat::Binary);
        let envelope = envelope.and_then(LoadedOutput::into_binary);
        self.clear_active_load(&cancel_token);
        let envelope = match envelope {
            Ok(envelope) => envelope,
            Err(e) => {
                tracing::warn!(
                    code = %e.code,
                    purpose = "never drop unsaved changes for a reload that would fail",
                    "The open project's file was not opened again: {}",
                    e.message
                );
                return Err(e);
            }
        };
        crate::core::load_binary::encode_envelope(&envelope)
            .map_err(|e| LoadError::internal(format!("encode binary: {e}")))
    }

    fn prepare_reload(
        &self,
    ) -> Result<(Arc<dyn crate::core::events::EventSink>, PathBuf, u64), LoadError> {
        let sink = self
            .get_event_sink()
            .ok_or_else(|| LoadError::internal("EventSink not initialized"))?;
        let (path, session) = {
            let guard = self
                .project
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let path = guard.as_ref().and_then(|p| p.file_path.clone());
            (path, self.speleodb_session_generation())
        };
        let Some(path) = path else {
            return Err(LoadError::new(
                RELOAD_REFUSED_CODE,
                "the project has no file to open again",
            ));
        };
        if self.speleo_link().is_some() {
            return Err(LoadError::new(
                RELOAD_REFUSED_CODE,
                "a SpeleoDB copy is reloaded by its sync, not from the file",
            ));
        }
        tracing::info!(path = ?path, purpose = "use the file's version", "Reloading the open project's file");
        Ok((sink, path, session))
    }

    /// `replacing`: a reload's session ([`Opened::replacing`]).
    fn load_full(
        &self,
        path: &Path,
        progress: &mut ProgressEmitter,
        replacing: Option<u64>,
        format: LoadFormat,
    ) -> Result<LoadedOutput, LoadError> {
        progress.start_phase(LoadingPhase::OpeningFile);
        use super::speleodb_foreign::LinkedSpelling;
        let path = match self.foreign_link(path) {
            LinkedSpelling::AsSpelled => path.to_path_buf(),
            LinkedSpelling::Canonical(canonical) => canonical,
            LinkedSpelling::Foreign(managed) => return Err(LoadError::speleodb_managed(managed)),
        };
        if progress.is_cancelled() {
            return Err(LoadError::cancelled());
        }
        progress.complete_phase(LoadingPhase::OpeningFile);
        let mut attempt = 1;
        loop {
            let if_changed = IfChanged::of_attempt(attempt);
            if let Some(result) =
                self.load_full_once(&path, progress, if_changed, replacing, format)?
            {
                return Ok(result);
            }
            attempt += 1;
        }
    }

    /// One read, the views computed from it, and the commit; `None` when the
    /// commit refused the read because the file changed meanwhile.
    fn load_full_once(
        &self,
        path: &Path,
        progress: &mut ProgressEmitter,
        if_changed: IfChanged,
        replacing: Option<u64>,
        format: LoadFormat,
    ) -> Result<Option<LoadedOutput>, LoadError> {
        let cancelled = |progress: &ProgressEmitter| {
            if progress.is_cancelled() {
                Err(LoadError::cancelled())
            } else {
                Ok(())
            }
        };
        progress.start_phase(LoadingPhase::LoadingProjectData);
        let mut opened = self.read_project_file(path)?;
        // Defense-in-depth: re-validate any SpeleoDB link read during the full
        // open (including legacy WAL migration) before committing it into state.
        if let Some(link) = opened.file.speleo_link() {
            match super::speleodb_foreign::check_link_in(
                super::speleodb_local_state::cache_root().as_deref(),
                path,
                &link,
            ) {
                super::speleodb_foreign::LinkedSpelling::AsSpelled => {}
                super::speleodb_foreign::LinkedSpelling::Canonical(canonical) => {
                    opened.project.file_path = Some(canonical);
                }
                super::speleodb_foreign::LinkedSpelling::Foreign(managed) => {
                    return Err(LoadError::speleodb_managed(managed));
                }
            }
        }
        opened.replacing = replacing;
        cancelled(progress)?;
        progress.complete_phase(LoadingPhase::LoadingProjectData);
        progress.start_phase(LoadingPhase::ComputingStations);
        let include_reference_legs = self.get_config().gas.include_reference_legs;
        let raw = Arc::new(opened.project.raw_positions());
        let aligned = Arc::new(if opened.project.closures.is_empty() {
            Vec::new()
        } else {
            opened.project.closure_alignment(&raw)
        });
        cancelled(progress)?;
        progress.complete_phase(LoadingPhase::ComputingStations);
        progress.start_phase(LoadingPhase::ValidatingData);
        let warnings = super::warnings::opened_project_warnings_with_aligned(
            &opened.project,
            &raw,
            &aligned,
            &opened.file,
        );
        cancelled(progress)?;
        progress.complete_phase(LoadingPhase::ValidatingData);
        progress.start_phase(LoadingPhase::LoadingSettings);
        let display_settings = DisplaySettings::default();
        let is_remote = opened.file.extras.speleodb.is_some();
        cancelled(progress)?;
        progress.complete_phase(LoadingPhase::LoadingSettings);
        progress.start_phase(LoadingPhase::Finalizing);
        cancelled(progress)?;
        let frozen = Arc::new(opened.project.frozen_shots(&aligned));
        let penetration = opened.project.penetration(include_reference_legs);
        let mut output = match format {
            LoadFormat::Wire => {
                let envelope = opened.project.load_envelope_input_cached(
                    &raw,
                    &aligned,
                    (*frozen).clone(),
                    penetration,
                );
                LoadedOutput::Wire(Box::new(LoadProjectFullResult::from_envelope(
                    progress.loading_id(),
                    envelope,
                    warnings,
                    display_settings,
                    is_remote,
                )))
            }
            LoadFormat::Binary => LoadedOutput::Binary(Box::new(
                crate::core::load_binary::pack_from_project_precomputed(
                    &opened.project,
                    &raw,
                    &aligned,
                    (*frozen).clone(),
                    penetration,
                    warnings,
                    progress.loading_id(),
                    display_settings,
                    is_remote,
                ),
            )),
        };
        // The raw layout of the committed revision, keyed by the revision the
        // commit made: the load does not take `command_lock`, so an edit may
        // land before the seed, and keyed by the revision read now the opened
        // survey's layout would be cached as the edited one's. Keyed by the
        // commit's, it is merely stale then, and never read.
        let (raw_revision, gas_revision, committed_display, unrecognised) =
            match self.commit_opened(opened, if_changed) {
                Ok(revisions) => revisions,
                Err(NotCommitted::ChangedWhileOpening) => return Ok(None),
                Err(NotCommitted::SessionMoved) => return Err(LoadError::new(
                    RELOAD_REFUSED_CODE,
                    "the project changed while its file was read again, so nothing was replaced",
                )),
            };
        if !unrecognised.is_empty() {
            tracing::warn!(
                count = unrecognised.len(),
                "Shots with an unreadable kind were loaded as Reference"
            );
        }
        self.set_unrecognised_shot_kinds(progress.loading_id(), unrecognised);
        match &mut output {
            LoadedOutput::Wire(result) => result.display_settings = committed_display,
            LoadedOutput::Binary(result) => result.display_settings = committed_display,
        }
        {
            let mut cache = self
                .derived
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.current_raw_revision() == raw_revision
                && self.current_gas_revision() == gas_revision
            {
                let entry = cache.get_or_insert_with(super::app_state::DerivedCache::default);
                entry.seed_raw_refresh(
                    raw_revision,
                    raw,
                    aligned,
                    frozen,
                    Some((gas_revision, include_reference_legs, penetration)),
                );
            }
        }
        self.note_recent_project(path);
        progress.complete_phase(LoadingPhase::Finalizing);
        tracing::info!(path = ?path, purpose = "load project for workspace", "Project loaded via load_project_full");
        Ok(Some(output))
    }
}

#[derive(Clone, Copy)]
enum LoadFormat {
    Wire,
    Binary,
}

enum LoadedOutput {
    Wire(Box<LoadProjectFullResult>),
    Binary(Box<crate::core::load_binary::LoadProjectFullBinaryResult>),
}

impl LoadedOutput {
    fn into_wire(self) -> Result<LoadProjectFullResult, LoadError> {
        match self {
            Self::Wire(result) => Ok(*result),
            Self::Binary(_) => Err(LoadError::internal("unexpected binary load output")),
        }
    }

    fn into_binary(
        self,
    ) -> Result<crate::core::load_binary::LoadProjectFullBinaryResult, LoadError> {
        match self {
            Self::Binary(result) => Ok(*result),
            Self::Wire(_) => Err(LoadError::internal("unexpected wire load output")),
        }
    }
}

#[cfg(test)]
impl Opened {
    pub(super) fn still_on_disk(&self) -> bool {
        !matches!(self.check_still_on_disk_unlocked(), DiskCheck::Changed)
    }
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "synthetic projects must encode and write successfully"
)]
mod tests {
    use super::*;
    use crate::persistence::stalx_v2::{encode, Extras, Mode};

    fn project_text() -> String {
        let project = Project::new("Survey", None);
        String::from_utf8(encode(&project, &Extras::default(), Mode::Normal).unwrap()).unwrap()
    }

    #[test]
    fn malformed_versions_explain_the_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("version.stalx");
        let state = AppState::new().unwrap();
        for token in ["2.0", r#""3""#, "3e0"] {
            std::fs::write(
                &path,
                format!(r#"{{"format":"stalx","version":{token},"end":true}}"#),
            )
            .unwrap();
            let refusal = state.read_project_file(&path).err().unwrap();
            assert_eq!(refusal.code, "CORRUPT");
            assert!(
                refusal.message.contains(&format!("format version {token}")),
                "{}",
                refusal.message
            );
        }
    }

    #[test]
    fn decoder_size_refusals_never_offer_repair() {
        let path = Path::new("large.stalx");
        let text = project_text();
        let options = DecodeOptions {
            max_file_bytes: 10,
            ..Default::default()
        };
        let error = decode(text.as_bytes(), &options).unwrap_err();
        assert_eq!(decode_error(path, &error).code, "TOO_LARGE");
    }

    // Extending a sparse file need not allocate its full length on Unix.
    #[cfg(unix)]
    #[test]
    fn oversized_files_are_refused_before_decode_or_repair() {
        use crate::persistence::stalx_v2::MAX_V2_FILE_BYTES;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.stalx");
        let state = AppState::new().unwrap();
        std::fs::write(&path, project_text()).unwrap();
        for cap in [MAX_V2_FILE_BYTES, MAX_PROJECT_FILE_BYTES] {
            std::fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_len(cap + 1)
                .unwrap();
            let refusal = state.read_project_file(&path).err().unwrap();
            assert_eq!(refusal.code, "TOO_LARGE");
            let repair = state.repair_project_file(&path).unwrap_err();
            assert!(repair.contains("larger than"), "{repair}");
            assert_eq!(std::fs::metadata(&path).unwrap().len(), cap + 1);
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn count_and_convention_refusals_leave_the_file_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("survey.stalx");
        let state = AppState::new().unwrap();
        let text = project_text();
        let features = (0..=DecodeOptions::default().limits.preserved)
            .map(|i| format!("feature-{i}"))
            .collect::<Vec<_>>();
        let many = text.replacen(
            "\"requires\":[]",
            &format!("\"requires\":{}", serde_json::to_string(&features).unwrap()),
            1,
        );
        let other_units = text.replacen("\"length\":\"m\"", "\"length\":\"ft\\n\\u202e\"", 1);
        for (contents, code, detail) in [
            (many, "TOO_COMPLEX", "more than"),
            (other_units, "UNSUPPORTED_CONVENTIONS", "\"ft\""),
        ] {
            std::fs::write(&path, &contents).unwrap();
            let refusal = state.read_project_file(&path).err().unwrap();
            assert_eq!(refusal.code, code, "{}", refusal.message);
            assert!(refusal.message.contains(detail), "{}", refusal.message);
            let repair = state.repair_project_file(&path).unwrap_err();
            assert!(repair.contains(&refusal.message), "{repair}");
            assert!(!repair.contains("Restore from Backup"));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), contents);
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        }
    }

    #[test]
    fn malformed_json_still_offers_recovery_at_the_original_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("broken.stalx");
        let broken = project_text().replacen("\"end\":true", "\"end\":!", 1);
        std::fs::write(&path, broken).unwrap();
        let error = AppState::new()
            .unwrap()
            .read_project_file(&path)
            .err()
            .unwrap();
        assert_eq!(error.code, "CORRUPT");
        assert_eq!(error.details.as_deref(), path.to_str());
    }

    #[test]
    fn timeouts_and_io_errors_keep_their_own_codes() {
        use std::io::ErrorKind;
        let path = Path::new("survey.stalx");
        assert_eq!(
            decode_error(path, &DecodeError::DeadlinePassed).code,
            "TIMEOUT"
        );
        for (kind, code) in [
            (ErrorKind::PermissionDenied, "PERMISSION"),
            (ErrorKind::NotFound, "NOT_FOUND"),
            (ErrorKind::TimedOut, "TIMEOUT"),
            (ErrorKind::Other, "IO"),
        ] {
            assert_eq!(sniff_error(path, &kind.into()).code, code);
            let migration = MigrateError::Legacy(LegacyError::Io(kind.into()));
            assert_eq!(migrate_error(path, &migration).code, code);
        }
        for detail in [
            "interrupted",
            "Reading the project: interrupted",
            "interrupted: SQLite deadline exceeded",
            "interrupted: Downloaded SQLite processing deadline exceeded",
        ] {
            let migration = MigrateError::Legacy(LegacyError::Corrupt(detail.into()));
            assert_eq!(migrate_error(path, &migration).code, "TIMEOUT");
            let refused =
                super::super::project_salvage::legacy_without_repair(Err(&migration)).unwrap();
            assert!(!refused.success);
            assert!(refused.message.contains("too long"));
        }
    }

    #[test]
    fn file_controlled_text_is_safe_for_the_dialog() {
        let path = Path::new("bad\n\u{202e}name.stalx");
        let newer = decode_error(
            path,
            &DecodeError::NewerVersion {
                found: 5,
                supported: 2,
            },
        );
        assert_eq!(newer.newer_schema.unwrap().file, "badname.stalx");
        let refusal = decode_error(
            path,
            &DecodeError::Conventions {
                key: "len\u{2066}gth".into(),
                found: "ft\n".repeat(1_000),
            },
        );
        assert!(refusal.message.contains("\"length\""));
        assert!(refusal.message.contains("..."));
        assert!(!refusal.message.contains('\n'));
        assert!(refusal.message.len() < 500);
        assert_eq!(refusal.details.as_deref(), path.to_str());
    }

    #[test]
    fn commit_opened_detects_on_disk_changes_and_session_moves_with_unlocked_hash() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("survey.stalx");
        std::fs::write(&path, project_text()).unwrap();
        let state = AppState::new().unwrap();

        let opened = state.read_project_file(&path).unwrap();
        // Modify the file on disk after reading: ReadAgain must refuse.
        let mut modified = Project::new("Survey Modified", None);
        modified.settings.surface_elevation = Some(42.0);
        let modified_bytes = encode(&modified, &Extras::default(), Mode::Normal).unwrap();
        std::fs::write(&path, &modified_bytes).unwrap();
        assert_eq!(
            state
                .commit_opened(opened, IfChanged::ReadAgain)
                .unwrap_err(),
            NotCommitted::ChangedWhileOpening
        );

        // Fresh read commits cleanly and updates the open project.
        let fresh = state.read_project_file(&path).unwrap();
        assert!(state.commit_opened(fresh, IfChanged::ReadAgain).is_ok());

        // Reloading the already-open path after a stable external rewrite must
        // succeed on the first ReadAgain attempt (live session fingerprint is
        // compared against its pre-hash value, not the newly read file).
        let mut externally_rewritten = Project::new("Survey External v2", None);
        externally_rewritten.settings.surface_elevation = Some(99.5);
        std::fs::write(
            &path,
            encode(&externally_rewritten, &Extras::default(), Mode::Normal).unwrap(),
        )
        .unwrap();
        let mut external_reload = state.read_project_file(&path).unwrap();
        external_reload.replacing = Some(state.speleodb_session_generation());
        assert!(state
            .commit_opened(external_reload, IfChanged::ReadAgain)
            .is_ok());
        assert_eq!(
            state
                .project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .settings
                .surface_elevation,
            Some(99.5)
        );

        // A reload whose session moved returns SessionMoved even if the file
        // also changed on disk.
        let mut reload = state.read_project_file(&path).unwrap();
        reload.replacing = Some(state.speleodb_session_generation().wrapping_add(1));
        std::fs::write(&path, project_text()).unwrap();
        assert_eq!(
            state
                .commit_opened(reload, IfChanged::ReadAgain)
                .unwrap_err(),
            NotCommitted::SessionMoved
        );
    }
}
