//! Read a downloaded project into memory and check it before the short,
//! session-owned cache commit.
//!
//! A download is never installed as it came. [`AppState::prepare_download`]
//! sniffs it (plan 6.1, 10.1): a version 2 file is decoded with the decoder's
//! size and count limits and its invariants, a legacy (SQLite) revision is
//! migrated in memory with the frozen 0.6.0 reader (plan 7). Either way the
//! result is a [`PreparedDownload`]: the survey, the link the cache will carry
//! (identity, BASE, a clean dirty bit, the project's undo policy), and the
//! history rule applied ([`InheritedUndo`]). Only then is anything locked or
//! written, and the cache file is always version 2: a legacy revision is
//! upgraded on install (its original stays on the server). So is a version 2
//! revision carrying legacy station aliases. Its conversion notice points
//! at the server's revision, and its history (of the survey before the
//! upgrade) is dropped. Only a download that opens read-only keeps its bytes;
//! its copy stays the earlier file, upgraded at every open.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::conversion_notice::ConversionNotice;
use super::display_store::DisplayKeys;
use super::open_file::FileState;
use super::project_load::Opened;
use super::speleodb_cache::{InheritedUndo, LocalEditsPolicy, OpenProjectToken};
use super::AppState;
use crate::core::HistoryDropped;
use crate::models::survey::Project;
use crate::models::SpeleoLink;
use crate::persistence::migrate::{LegacyError, LegacyParity, MigrateError};
use crate::persistence::stalx_v2::{
    decode, encode_with_layout, read_v2_or_sniff, CachedV2, DecodeError, DecodeNote, DecodeOptions,
    EncodeError, Extras, Fingerprint, History, LocalState, Mode, SniffedRead,
};
use crate::speleodb::SpeleoDbError;

/// The name a downloaded project goes by in a refusal the user reads.
const DOWNLOADED_FILE: &str = "project.stalx";

/// The refusal of a version 2 download the decoder would not take.
fn decode_refusal(error: &DecodeError) -> SpeleoDbError {
    match error {
        DecodeError::NewerVersion { found, supported } => {
            SpeleoDbError::NewerSchema(crate::models::NewerSchema {
                file: DOWNLOADED_FILE.into(),
                found: i32::try_from(*found).unwrap_or(i32::MAX),
                supported: i32::try_from(*supported).unwrap_or(i32::MAX),
            })
        }
        DecodeError::NewerFeatures { .. } => {
            let supported = i32::try_from(crate::persistence::stalx_v2::VERSION).unwrap_or(2);
            SpeleoDbError::NewerSchema(crate::models::NewerSchema {
                file: DOWNLOADED_FILE.into(),
                found: supported.saturating_add(1),
                supported,
            })
        }
        other => SpeleoDbError::Parse(format!("the downloaded project file was refused: {other}")),
    }
}

/// The refusal of a legacy download the migration would not take.
fn migrate_refusal(error: &MigrateError) -> SpeleoDbError {
    match error {
        MigrateError::Legacy(LegacyError::NewerSchema { found, supported }) => {
            SpeleoDbError::NewerSchema(crate::models::NewerSchema {
                file: DOWNLOADED_FILE.into(),
                found: *found,
                supported: *supported,
            })
        }
        MigrateError::Legacy(LegacyError::Io(e)) => {
            SpeleoDbError::Io(format!("could not read the downloaded project: {e}"))
        }
        other => {
            tracing::warn!(
                class = other.class(),
                purpose = "install a downloaded legacy revision",
                "speleodb: a downloaded legacy project could not be migrated"
            );
            SpeleoDbError::Parse(format!("the downloaded project file was refused: {other}"))
        }
    }
}

/// The caps a downloaded legacy revision is migrated under (review
/// G-speleodb-4): any collaborator who can upload controls the bytes, so the
/// frozen open runs under the limits 0.6.0 validated a download with, the
/// download's own size cap and [`DOWNLOADED_PROCESSING_DEADLINE`] for the load's
/// SQLite statements, not a local open's one hour.
///
/// [`DOWNLOADED_PROCESSING_DEADLINE`]: super::speleodb_pull::DOWNLOADED_PROCESSING_DEADLINE
fn legacy_download_caps(options: &DecodeOptions) -> crate::persistence::migrate::UntrustedCaps {
    crate::persistence::migrate::UntrustedCaps {
        max_file_bytes: options.max_file_bytes,
        sqlite_deadline: super::speleodb_pull::DOWNLOADED_PROCESSING_DEADLINE,
    }
}

pub(super) fn sync_cache_directory(dest: &Path) {
    #[cfg(unix)]
    if let Some(parent) = dest.parent() {
        if let Err(error) = std::fs::File::open(parent).and_then(|dir| dir.sync_all()) {
            tracing::warn!(%error, "could not synchronize the installed cache directory");
        }
    }
    #[cfg(not(unix))]
    let _ = dest;
}

/// Maximum number of per-path pending download notices retained in memory.
pub(super) const MAX_PENDING_DOWNLOAD_NOTICES: usize = 16;

/// Notifications from a legacy revision a pull installed, waiting for the
/// subsequent open of that exact cache copy (`AppState::pending_download_notices`).
#[derive(Debug)]
pub(super) struct PendingDownloadNotice {
    /// The bytes it installed there: an open of other bytes at the path (a
    /// later install, any rewrite since) is not the open these notices are for.
    pub(super) installed: Fingerprint,
    pub(super) notice: Option<ConversionNotice>,
    pub(super) unrecognised_shot_kinds: Vec<crate::models::UnrecognisedShotKind>,
}

/// A downloaded project, read and checked in memory, ready to install.
#[derive(Debug)]
pub(super) struct PreparedDownload {
    /// The survey the download holds (load never mutates).
    pub(super) project: Project,
    /// What the cache file will hold besides the survey: the link stamped in,
    /// no per-machine state from the machine that pushed it, the history the
    /// [`InheritedUndo`] rule leaves.
    pub(super) extras: Extras,
    /// The bytes of a version 2 download: the installed copy takes their
    /// survey members verbatim (`rewrite_download`), which also works for a file
    /// that opens read-only (unknown content from a newer build). `None` for a
    /// migrated legacy revision, which is encoded at install.
    original: Option<Arc<Vec<u8>>>,
    /// The link the cache is stamped with.
    pub(super) link: SpeleoLink,
    /// Why the downloaded history was dropped when it was meant to be kept.
    pub(super) history_dropped: Option<HistoryDropped>,
    /// A migrated legacy revision's record parity (dive-plan pins, plan 10.3).
    pub(super) legacy_parity: Option<LegacyParity>,
    /// A migrated legacy revision's conversion notice (stations the upgrade
    /// moved), as a local upgrade raises it (review finding G-speleodb-1), or
    /// an earlier version 2 revision's upgrade notice.
    pub(super) conversion: Option<ConversionNotice>,
    /// Shots whose stored legacy kind could not be read and became `Reference`.
    pub(super) unrecognised_shot_kinds: Vec<crate::models::UnrecognisedShotKind>,
    /// The revision whose bytes these are, when the caller named it
    /// ([`Self::holding_revision`]); `None` when it is not known.
    revision: Option<String>,
    /// A read-only earlier version 2 revision: the cache copy keeps its
    /// bytes, so the opened copy is still the earlier file (RS 8.2).
    upgrade_pending: bool,
    /// A read-only View swap: never overwrite the tip's sibling `.plnx`.
    pub(super) view_only: bool,
}

/// The un-uploaded edits a prompt named when the user agreed to discard a copy
/// that need not be the open project. Every edit restamps the time
/// (`mark_remote_dirty`), so another time is other work.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ShownLocalEdits {
    /// `None` when the prompt could not say when (an old or unreadable copy).
    pub(super) last_edit_at: Option<String>,
}

/// What a discard of the copy being replaced was agreed to over, kept until the
/// download is ready to take its place.
#[derive(Debug)]
pub(super) struct AgreedDiscard {
    pub(super) shown: ShownLocalEdits,
    /// The open project's edits then. A linked one takes no edit while a download is
    /// reserved, but a local project open from the same path stays editable.
    pub(super) edits: OpenProjectToken,
}

impl PreparedDownload {
    /// Name the revision these bytes are (`None`: not known). The install records
    /// BASE's survey digest only for bytes it knows are BASE's: the revision named
    /// here, when it is the link's BASE. Every caller that downloads by revision
    /// names it: the pull and the fast-forward their pinned tip, a Restore or a
    /// View the revision it fetched (F2-digest-1).
    pub(super) fn holding_revision(mut self, revision: Option<&str>) -> Self {
        self.revision = revision.map(str::to_owned);
        self
    }

    /// Mark this download as a read-only View swap so installing it does not
    /// rewrite the tip's dive-plan anchors on disk.
    pub(super) const fn view_only(mut self) -> Self {
        self.view_only = true;
        self
    }

    /// Record `local.speleodb.base_survey` only for bytes known to match the
    /// base revision. A restored older revision must stay marked for upload
    /// even after its first save.
    pub(super) fn cache_bytes(&mut self) -> Result<Vec<u8>, SpeleoDbError> {
        let failed = |e: EncodeError| {
            SpeleoDbError::Io(format!("could not write the downloaded project: {e}"))
        };
        self.extras.local.speleodb.base_survey = None;
        self.extras.local.speleodb.base_survey_edit = None;
        let keep_history = self.extras.read_only.is_some() || self.history_dropped.is_some();
        let cached = match &self.original {
            Some(original) => CachedV2::parse(Arc::clone(original))
                .and_then(|c| c.with_download(&self.extras, keep_history)),
            None => encode_with_layout(&self.project, &self.extras, Mode::Normal)
                .map(|(bytes, _, layout)| CachedV2::from_encoded(Arc::new(bytes), layout)),
        }
        .map_err(failed)?;
        let sync = &self.extras.local.speleodb;
        let holds_base = match (self.revision.as_deref(), sync.base_commit.as_deref()) {
            (Some(revision), Some(base)) => revision.eq_ignore_ascii_case(base),
            _ => false,
        };
        if !holds_base {
            return Ok(cached.to_bytes());
        }
        let Some(digest) =
            super::speleodb_base_survey::base_digest_cached(&cached, sync.base_commit.as_deref())
        else {
            return Ok(cached.to_bytes());
        };
        self.extras.local.speleodb.base_survey = Some(digest);
        let updated = cached
            .with_download(&self.extras, keep_history)
            .map_err(failed)?;
        Ok(updated.to_bytes())
    }

    /// The opened project the prepared reload commits, now that its bytes are
    /// at `dest` with `fingerprint`.
    pub(super) fn into_opened(
        self,
        dest: PathBuf,
        fingerprint: Fingerprint,
        display_keys: DisplayKeys,
        display_settings: BTreeMap<String, String>,
        display_needs_seed: bool,
    ) -> Opened {
        let Self {
            mut project,
            extras,
            mut history_dropped,
            legacy_parity,
            conversion,
            unrecognised_shot_kinds,
            upgrade_pending,
            ..
        } = self;
        project.file_path = Some(dest);
        let mut file = FileState::from_v2(extras, fingerprint, None);
        file.display_keys = display_keys;
        file.persisted_display = display_settings.clone();
        file.display_settings = display_settings;
        file.display_needs_seed = display_needs_seed;
        file.legacy_parity = legacy_parity;
        file.conversion = conversion;
        file.upgrade_pending = upgrade_pending;
        let mut history = file.saved_history.clone();
        // A read-only earlier revision (RS 8.2) opens upgraded over a copy
        // that still holds the earlier survey: its history (the Unwind's
        // waiver keeps one) describes that survey, so it is not loaded (the
        // banner says so) and the copy keeps it, as a local open of such a
        // file does (data review finding data-4).
        if upgrade_pending {
            if !history.is_empty() {
                history_dropped = Some(HistoryDropped::EarlierVersion);
            }
            history = History::default();
        }
        Opened {
            project,
            file,
            history,
            history_dropped,
            datums_dropped_invalid: 0,
            unrecognised_shot_kinds,
            replacing: None,
        }
    }
}

impl AppState {
    /// Read the download at `source` and check it (see the module docs), then
    /// stamp `link` into it: the project's own undo policy from the download
    /// (materialized with this machine's default when the download has none,
    /// #303), a clean dirty bit, and none of the pushing machine's per-machine
    /// state. `undo` decides the downloaded history: [`InheritedUndo::Drop`]
    /// empties it, the Unwind's waiver keeps the undo entries (a push never
    /// carries redo). Nothing on disk changes.
    pub(super) fn prepare_download(
        &self,
        source: &Path,
        mut link: SpeleoLink,
        undo: InheritedUndo,
        options: &DecodeOptions,
    ) -> Result<PreparedDownload, SpeleoDbError> {
        let read =
            read_v2_or_sniff(source, options.max_file_bytes).map_err(|e| match e.kind() {
                std::io::ErrorKind::InvalidData => {
                    SpeleoDbError::Parse(format!("the downloaded project file was refused: {e}"))
                }
                _ => SpeleoDbError::Io(format!("could not read the downloaded project: {e}")),
            })?;
        let mut conversion = None;
        let mut upgrade_pending = false;
        let (project, mut extras, original, unreadable, legacy_parity, unrecognised_shot_kinds) =
            match read {
                SniffedRead::V2 { bytes, .. } => {
                    let mut decoded = decode(&bytes, options).map_err(|e| decode_refusal(&e))?;
                    let mut unreadable = decoded
                        .notes
                        .iter()
                        .any(|n| matches!(n, DecodeNote::HistoryDropped { .. }))
                        .then_some(HistoryDropped::Unreadable);
                    let read_only = decoded.read_only().is_some();
                    if let Some(reason) = decoded.read_only() {
                        tracing::warn!(
                            features = ?reason.unknown_features,
                            unknown_content = reason.unknown_content_total,
                            purpose = "install a downloaded project",
                            "speleodb: the download was made with a newer Stalagmight; it opens read-only"
                        );
                    }
                    let mut original = Some(Arc::new(bytes));
                    if let Some(report) = decoded.upgrade() {
                        tracing::info!(
                            records = report.records,
                            swapped = report.swapped.len(),
                            closures_archived = report.closures_archived,
                            read_only,
                            purpose = "install a downloaded revision an earlier build wrote",
                            "speleodb: upgraded the revision to kept stations in memory"
                        );
                        if read_only {
                            // Nothing this build does not understand may be lost:
                            // the copy keeps the earlier bytes, upgraded at open.
                            upgrade_pending = true;
                            conversion = ConversionNotice::of_upgrade(&report);
                        } else {
                            // Converted on install, as a legacy revision is: the
                            // cache gets the upgraded survey, and its history (of
                            // the survey before the upgrade) is dropped.
                            original = None;
                            conversion = ConversionNotice::of_upgrade(&report)
                                .map(ConversionNotice::downloaded);
                            if !decoded.extras.history.is_empty() {
                                unreadable = Some(HistoryDropped::EarlierVersion);
                            }
                            decoded.extras.history = History::default();
                            decoded.extras.generator = super::project_io::generator();
                        }
                    }
                    (
                        decoded.project,
                        decoded.extras,
                        original,
                        unreadable,
                        None,
                        Vec::new(),
                    )
                }
                SniffedRead::Legacy => {
                    let config = self.get_config();
                    let migrated = crate::persistence::migrate::migrate_untrusted_path_for_app(
                        source,
                        &config.closure_adjustment,
                        legacy_download_caps(options),
                    )
                    .map_err(|e| migrate_refusal(&e))?;
                    tracing::info!(
                        stations = migrated.report.stations,
                        clean = migrated.report.verification.is_clean(),
                        moved = migrated.report.verification.moved().slots,
                        purpose = "install a downloaded legacy revision",
                        "speleodb: migrated a legacy revision in memory; the cache gets version 2"
                    );
                    // The cache copy is version 2 at once and nothing local keeps
                    // the original: the notice points at the server's revision.
                    conversion = ConversionNotice::of_migration(&migrated.report, &migrated.extras)
                        .map(ConversionNotice::downloaded);
                    let mut project = migrated.project;
                    if !migrated.extras.validation_stored {
                        project.settings.validation = config.validation;
                    }
                    let mut file = FileState::default();
                    file.set_speleo_link(migrated.extras.speleo_link.as_ref());
                    let mut extras = file.extras;
                    extras.ignored_warnings = migrated.extras.ignored_warnings;
                    extras.generator = super::project_io::generator();
                    let unrecognised_shot_kinds = migrated.extras.unrecognised_shot_kinds;
                    (
                        project,
                        extras,
                        None,
                        migrated
                            .had_history
                            .then_some(HistoryDropped::EarlierVersion),
                        Some(migrated.extras.legacy_parity),
                        unrecognised_shot_kinds,
                    )
                }
                SniffedRead::InvalidVersion { .. } | SniffedRead::Unknown { .. } => {
                    return Err(SpeleoDbError::Parse(
                        "the downloaded project file was refused: it is not a Stalagmight project"
                            .to_owned(),
                    ))
                }
            };
        // [#303] The project's undo policy rides the server copy (it is project
        // state, not machine state), so the downloaded value is the authority; a
        // copy that has none gets this machine's default, made explicit.
        let downloaded_mode = extras.speleodb.as_ref().and_then(|l| l.undo_mode);
        link.undo_mode = Some(self.effective_undo_mode(downloaded_mode));
        // Nothing per-machine from the machine that pushed it: its view, its sync
        // state, its Unwind position and watermark (a push never carries `local`,
        // so this only matters for a file that reached the server another way).
        extras.local = LocalState::default();
        let mut file = FileState {
            extras,
            ..FileState::default()
        };
        file.set_speleo_link(Some(&link));
        let mut extras = file.extras;
        // The Unwind's waiver is the only caller that keeps the undo entries
        // (`undo_history_keep_is_unwind_only` counts the sites that ask for it).
        let history_dropped = if undo == InheritedUndo::Drop {
            extras.history = History::default();
            None
        } else {
            extras.history.redo.clear();
            unreadable
        };
        Ok(PreparedDownload {
            project,
            extras,
            original,
            link,
            history_dropped,
            legacy_parity,
            conversion,
            unrecognised_shot_kinds,
            revision: None,
            upgrade_pending,
            view_only: false,
        })
    }

    /// Whether a download reserved under `generation` can no longer install:
    /// a newer open or login moved the session, or a native open is loading.
    fn download_is_stale(&self, generation: u64) -> bool {
        let _project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.speleodb_session_generation() != generation
            || self
                .active_loading
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_some()
    }

    pub(super) fn reserve_download_generation(&self) -> u64 {
        let _project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.bump_speleodb_session();
        self.speleodb_session_generation()
    }

    /// [`Self::guard_local_edits`] for a replace the user agreed to: refuses only
    /// when the copy's un-uploaded work is not what the prompt showed. The refusal
    /// carries what the copy holds now, so the user can be asked about that.
    pub(super) fn guard_shown_local_edits(
        &self,
        project_id: &str,
        dest: &Path,
        shown: &ShownLocalEdits,
    ) -> Result<(), SpeleoDbError> {
        match self.guard_local_edits(project_id, dest) {
            Err(SpeleoDbError::WouldDiscardLocalEdits { last_edit_at, .. })
                if last_edit_at == shown.last_edit_at =>
            {
                Ok(())
            }
            other => other,
        }
    }

    #[cfg(test)]
    pub(super) fn replace_cache_for_session(
        &self,
        prepared: PreparedDownload,
        dest: &Path,
        project_id: &str,
        policy: LocalEditsPolicy,
        generation: u64,
    ) -> Result<(), SpeleoDbError> {
        self.replace_cache_as_agreed(prepared, dest, project_id, policy, generation, None)
    }

    /// Install a prepared download without opening it. Check the session and
    /// any discard consent again under the project lock so a newer save or
    /// edit cannot be lost while SpeleoDB is answering.
    pub(super) fn replace_cache_as_agreed(
        &self,
        mut prepared: PreparedDownload,
        dest: &Path,
        project_id: &str,
        policy: LocalEditsPolicy,
        generation: u64,
        agreed: Option<&AgreedDiscard>,
    ) -> Result<(), SpeleoDbError> {
        // A download the session has already moved past is refused as such, before
        // the guard reads the copy: there is nothing to ask the user about.
        if self.download_is_stale(generation) {
            return Err(SpeleoDbError::SessionMoved);
        }
        let _lock_ops = self.speleodb_lock_ops_guard();
        let expected = self.guard_replace(project_id, dest, policy)?;
        // Recover the outgoing identity and record parity before parking a
        // legacy WAL. Keep the migration outside the project lock and never
        // follow a symlink planted at the destination or its plan file.
        let plans_path = super::dive_plan::plan_path_beside(dest);
        let dest_existed = std::fs::symlink_metadata(dest).is_ok();
        let on_disk = if std::fs::symlink_metadata(&plans_path).is_ok_and(|m| m.is_file())
            && std::fs::symlink_metadata(dest).is_ok_and(|m| m.is_file())
        {
            match self.read_project_file(dest) {
                Ok(opened) => Some(opened),
                Err(_) if !policy.protects() => None,
                Err(_) => return Err(super::speleodb_cache::changed_copy(project_id, dest)),
            }
        } else {
            None
        };
        let on_disk_display = on_disk.as_ref().map_or_else(
            || {
                if std::fs::symlink_metadata(dest).is_ok_and(|m| m.is_file()) {
                    self.outgoing_display_for_path(dest)
                } else {
                    BTreeMap::new()
                }
            },
            |opened| opened.file.display_settings().clone(),
        );
        // After the wait above, which can span another operation's network calls.
        if let Some(agreed) = agreed {
            self.guard_shown_local_edits(project_id, dest, &agreed.shown)?;
        }
        let mut project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let loading = self
            .active_loading
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.speleodb_session_generation() != generation || loading.is_some() {
            return Err(SpeleoDbError::SessionMoved);
        }
        drop(loading);
        let replaces_open = !std::fs::symlink_metadata(dest).is_ok_and(|m| m.is_symlink())
            && project
                .as_ref()
                .and_then(|p| p.file_path.as_deref())
                .is_some_and(|path| super::project_io::same_file(path, dest));
        if replaces_open {
            let now = self.open_project_token_locked();
            if agreed.is_some_and(|agreed| !agreed.edits.same_edits(now)) {
                return Err(SpeleoDbError::SessionMoved);
            }
            match (policy, self.speleo_link()) {
                (LocalEditsPolicy::Discard, _) => {}
                // The open project's link in memory is the authority for its own
                // file: an edit since the guard above read the disk counts.
                (LocalEditsPolicy::Protect, Some(link)) if link.has_unpushed_edits => {
                    return Err(SpeleoDbError::WouldDiscardLocalEdits {
                        project_id: project_id.into(),
                        local_path: dest.to_string_lossy().into_owned(),
                        last_edit_at: link.last_edit_at,
                        unlinked: false,
                    });
                }
                (LocalEditsPolicy::ProtectSaved(given_up), Some(_))
                    if !given_up.same_edits(now) =>
                {
                    return Err(SpeleoDbError::SessionMoved);
                }
                (_, Some(_)) => {}
                (_, None) => return Err(super::speleodb_cache::unlinked_refusal(project_id, dest)),
            }
        }
        // Serialize the cache install and close against project saves. Display
        // toggles can still arrive while the downloaded survey is written.
        let io_guard = self
            .file_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // The open copy's toggles in memory are the authority for its own file.
        let incoming_keys = DisplayKeys::for_project(prepared.project.id.as_deref(), Some(dest));
        let (display, snapshotted_seq) = if replaces_open {
            self.with_file(|file| (file.display_settings().clone(), file.display_seq))
        } else {
            (on_disk_display, 0)
        };
        let same_id = replaces_open
            && project
                .as_ref()
                .is_some_and(|p| p.id == prepared.project.id);
        let (existing, written) =
            self.display_persist
                .save_cache_display(&incoming_keys, &display, same_id);
        let outgoing = if replaces_open {
            project
                .as_ref()
                .map_or(super::speleodb_reload::OutgoingCacheState::Unknown, |p| {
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
                })
        } else if let Some(opened) = on_disk.as_ref() {
            super::speleodb_reload::OutgoingCacheState::Known(
                super::speleodb_reload::OutgoingCache {
                    project: &opened.project,
                    link: opened.file.speleo_link(),
                    is_legacy_origin: opened.file.origin == super::open_file::FileOrigin::Legacy,
                    parity: opened.file.legacy_parity.clone(),
                },
            )
        } else if dest_existed {
            super::speleodb_reload::OutgoingCacheState::Unknown
        } else {
            super::speleodb_reload::OutgoingCacheState::Absent
        };
        let installed = self.install_prepared(
            &mut prepared,
            dest,
            &incoming_keys,
            &display,
            &written,
            expected,
            outgoing,
        )?;
        // The frontend opens the cache path next; the file is version 2 by
        // then, so the open has nothing to compare: hand it the notices, for
        // exactly these bytes (any other copy at the path never shows them).
        let notice = prepared.conversion.take();
        let unrecognised_shot_kinds = std::mem::take(&mut prepared.unrecognised_shot_kinds);
        {
            let mut pending = self
                .pending_download_notices
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let existing_key = pending
                .keys()
                .find(|key| super::project_io::same_file(dest, key))
                .cloned();
            if let Some(key) = existing_key {
                pending.remove(&key);
            }
            if notice.is_some() || !unrecognised_shot_kinds.is_empty() {
                while pending.len() >= MAX_PENDING_DOWNLOAD_NOTICES {
                    pending.pop_first();
                }
                pending.insert(
                    dest.to_path_buf(),
                    PendingDownloadNotice {
                        installed,
                        notice,
                        unrecognised_shot_kinds,
                    },
                );
            }
        }
        if replaces_open {
            self.close_open_project_under_io_lock(
                &mut project,
                &io_guard,
                existing
                    .is_none()
                    .then_some((&incoming_keys, snapshotted_seq)),
            );
        } else {
            // Installing a cache is itself a completed mutation, even from home.
            self.bump_speleodb_session();
        }
        drop(io_guard);
        Ok(())
    }
}

#[cfg(test)]
#[expect(clippy::expect_used, reason = "synthetic cache durability tests")]
mod tests {
    use super::*;
    use crate::core::state::stalx_fixtures::{
        extras_for, fixture_link, history_counts, line_survey, link_on_disk, name_at,
        seed_with_history, write_file,
    };
    use crate::persistence::stalx_v2::temp_path;

    #[test]
    fn a_legacy_download_is_migrated_under_the_untrusted_caps() {
        // Review G-speleodb-4: 0.6.0 read a download under a 64 MiB value cap and a
        // 30 s SQLite deadline; the migration had fallen back to a local open's
        // 1 GiB and one hour. Injection: call `migrate_path_for_app` in the legacy
        // arm again and the tripwire below fails (the caps themselves are pinned
        // behaviourally in `migrate_tests::an_untrusted_file_is_migrated_under_its_caps`).
        let caps =
            legacy_download_caps(&crate::core::state::speleodb_pull::download_decode_options());
        assert_eq!(caps.max_file_bytes, 64 * 1024 * 1024);
        assert_eq!(caps.sqlite_deadline, std::time::Duration::from_secs(30));
        let src = include_str!("speleodb_cache_install.rs");
        let body = src
            .split_once("pub(super) fn prepare_download(")
            .map(|(_, rest)| rest)
            .and_then(|rest| rest.split("\n    pub(super) fn ").next())
            .expect("prepare_download is defined");
        assert!(body.contains("migrate_untrusted_path_for_app("));
        assert!(body.contains("legacy_download_caps(options)"));
        assert!(!body.contains("migrate_path_for_app("));

        // And a legacy revision still installs under them.
        let dir = tempfile::tempdir().expect("temp");
        let source = crate::core::state::stalx_fixtures::legacy_linked_project(
            &dir.path().join("download.stalx"),
            Some(&fixture_link("https://x", false)),
        );
        let state = AppState::new().expect("state");
        let prepared = state
            .prepare_download(
                &source,
                fixture_link("https://x", false),
                InheritedUndo::Drop,
                &crate::core::state::speleodb_pull::download_decode_options(),
            )
            .expect("a legacy revision migrates under the caps");
        assert_eq!(prepared.project.lines().len(), 1);
    }

    #[test]
    fn a_cache_install_retires_path_preferences_only_after_success() {
        check_cache_display_install(true);
    }

    #[test]
    fn a_failed_idless_install_rolls_back_its_new_path_preferences() {
        check_cache_display_install(false);
    }

    fn check_cache_display_install(incoming_has_id: bool) {
        let dir = tempfile::tempdir().expect("temp");
        let source = dir.path().join("source.stalx");
        let dest = dir.path().join("working.stalx");
        let link = fixture_link("https://x", false);
        let mut incoming = line_survey("Synthetic");
        let mut outgoing = line_survey("Working");
        if incoming_has_id {
            outgoing.id = None;
        } else {
            incoming.id = None;
        }
        write_file(&source, &incoming, &extras_for(Some(&link)));
        write_file(&dest, &outgoing, &extras_for(Some(&link)));
        let _cache = super::super::speleodb_local_state::TestCacheRoot::set(dir.path());
        let before = std::fs::read(&dest).expect("old bytes");
        // A directory where the install writes its temp: the write fails before the
        // rename, as a full disk or a permission denial would.
        std::fs::create_dir(temp_path(&dest)).expect("block the temp");
        std::fs::write(temp_path(&dest).join("keep"), b"x").expect("non-empty");
        let state = AppState::new().expect("state");
        state.set_display_dir_for_tests(dir.path().join("store"));
        let old_keys = DisplayKeys::for_project(outgoing.id.as_deref(), Some(&dest));
        let new_keys = DisplayKeys::for_project(incoming.id.as_deref(), Some(&dest));
        assert_ne!(old_keys.primary(), new_keys.primary());
        let view = BTreeMap::from([("gridSpacing".into(), "25".into())]);
        state
            .display_store
            .save(&old_keys, &view)
            .expect("store view");
        let install = || {
            let prepared = state
                .prepare_download(
                    &source,
                    link.clone(),
                    InheritedUndo::Keep,
                    &DecodeOptions::default(),
                )
                .expect("prepare");
            state.replace_cache_for_session(
                prepared,
                &dest,
                &link.project_id,
                LocalEditsPolicy::Discard,
                state.speleodb_session_generation(),
            )
        };
        assert!(matches!(install(), Err(SpeleoDbError::Io(_))));
        assert_eq!(std::fs::read(&dest).expect("unchanged"), before);
        assert_eq!(state.display_store.load_primary(&old_keys), Some(view));
        assert_eq!(state.display_store.load_primary(&new_keys), None);
        let view = BTreeMap::from([("gridSpacing".into(), "50".into())]);
        state
            .display_store
            .save(&old_keys, &view)
            .expect("update view");
        std::fs::remove_dir_all(temp_path(&dest)).expect("unblock the temp");
        install().expect("retry");
        assert_eq!(
            state.display_store.load_primary(&new_keys),
            Some(view.clone())
        );
        assert_eq!(
            state.display_store.load_primary(&old_keys),
            outgoing.id.map(|_| view)
        );
    }

    #[test]
    fn a_version_2_download_keeps_its_survey_members_byte_for_byte() {
        let dir = tempfile::tempdir().expect("temp");
        let source = dir.path().join("source.stalx");
        let mut server = fixture_link("https://server.example", false);
        server.base_commit_sha = None;
        write_file(
            &source,
            &line_survey("Surveyed"),
            &extras_for(Some(&server)),
        );
        let state = AppState::new().expect("state");
        let mut prepared = state
            .prepare_download(
                &source,
                fixture_link("https://x", false),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .expect("prepare");
        let bytes = prepared.cache_bytes().expect("bytes");
        let original = std::fs::read(&source).expect("source");
        let body = |text: &[u8]| {
            let text = String::from_utf8_lossy(text).into_owned();
            // Top-level members start a physical line (plan 6.2); the summary also
            // has a `stations` key, so the newline is what finds the member.
            let start = text
                .find("\n\"sections\"")
                .or_else(|| text.find("\n\"stations\""));
            start.map(|at| text[at..].to_owned()).unwrap_or_default()
        };
        assert!(!body(&original).is_empty());
        assert_eq!(body(&bytes), body(&original), "the body is copied verbatim");
    }

    #[test]
    fn the_prepared_link_takes_the_downloads_undo_policy_and_drops_machine_state() {
        let dir = tempfile::tempdir().expect("temp");
        let source = dir.path().join("source.stalx");
        let mut server = fixture_link("https://old.example", true);
        server.undo_mode = Some(crate::models::UndoMode::Disabled);
        seed_with_history(&source, "Pushed", &server, 3, 1);
        let state = AppState::new().expect("state");
        let mut prepared = state
            .prepare_download(
                &source,
                fixture_link("https://example.com", false),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .expect("prepare");
        assert_eq!(
            prepared.link.undo_mode,
            Some(crate::models::UndoMode::Disabled),
            "the project's own policy, not this machine's default"
        );
        let dest = dir.path().join("cache").join("project.stalx");
        let _cache =
            super::super::speleodb_local_state::TestCacheRoot::set(&dir.path().join("cache"));
        let bytes = prepared.cache_bytes().expect("bytes");
        super::super::speleodb_reload::install_cache_bytes(
            &dest,
            &bytes,
            super::super::speleodb_cache::ReplaceGuard::capture("test", &dest).expect("guard"),
            || Ok(None),
        )
        .expect("install");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                dest.metadata().expect("file").permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                dest.parent()
                    .expect("cache")
                    .metadata()
                    .expect("dir")
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
        }
        let link = link_on_disk(&dest).expect("linked");
        assert_eq!(link.endpoint, "https://example.com");
        assert_eq!(link.base_commit_sha.as_deref(), Some("abc123"));
        assert!(!link.has_unpushed_edits);
        assert_eq!(link.undo_mode, Some(crate::models::UndoMode::Disabled));
        assert_eq!(history_counts(&dest), (0, 0));
        assert_eq!(name_at(&dest), "Pushed");
    }

    #[test]
    fn legacy_download_surfaces_unrecognised_shot_kinds_on_reload_and_subsequent_open() {
        use crate::core::state::legacy_fixture_kit::{frozen, old, write_legacy_file, Legacy};
        use crate::models::ShotData;
        use std::sync::Arc;

        crate::app_dirs::init_for_test();
        let dir = tempfile::tempdir().expect("temp");
        let source = dir.path().join("legacy-download.stalx");
        let mut legacy = Legacy::new("RemoteKinds".to_string(), None);
        legacy.add_line(old::LineData {
            name: Some("Main".to_string()),
            shots: [5.0, 7.0]
                .into_iter()
                .map(|length| {
                    frozen(&ShotData {
                        azimuth_in: 90.0,
                        azimuth_out: 90.0,
                        length,
                        depth_in: 5.0,
                        depth_out: 5.0,
                        ..Default::default()
                    })
                })
                .collect(),
            ..Default::default()
        });
        write_legacy_file(&source, &legacy);
        rusqlite::Connection::open(&source)
            .expect("open legacy")
            .execute("UPDATE shots SET kind = 7 WHERE sequence_order = 1", [])
            .expect("set unknown kind");

        let link = fixture_link("https://example.org/", false);
        let cache = dir.path().join("cache");
        let _cache_root = super::super::speleodb_local_state::TestCacheRoot::set(&cache);
        let dest = cache.join(&link.project_id).join("project.stalx");

        // 1. Pull install -> subsequent open surfaces the warning once.
        let state = AppState::new().expect("state");
        state.set_event_sink(Arc::new(super::super::robustness_kit::NullSink));
        let prepared = state
            .prepare_download(
                &source,
                link.clone(),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .expect("prepare");
        assert_eq!(prepared.unrecognised_shot_kinds.len(), 1);
        state
            .replace_cache_for_session(
                prepared,
                &dest,
                &link.project_id,
                LocalEditsPolicy::Discard,
                state.speleodb_session_generation(),
            )
            .expect("replace");
        let loaded = state
            .do_load_project_full(dest.clone())
            .expect("load installed cache");
        assert!(
            !state.edit_enabled(),
            "cache open without lock starts read-only"
        );
        // While read-only, taking must not surface or drain the pending list.
        assert!(state
            .take_unrecognised_shot_kinds(loaded.loading_id)
            .is_empty());
        assert!(state.take_unrecognised_shot_kinds(0).is_empty());

        // Closing before editing is ever enabled must retain the deferred prompt
        // across an intervening download of another clean project B and a
        // subsequent reopen of the exact same cache copy A.
        assert!(state.close_project().success);
        let source_b = dir.path().join("clean-project-b.stalx");
        let mut link_b = fixture_link("https://example.org/", false);
        link_b.project_id = "22222222-2222-2222-2222-222222222222".to_owned();
        let dest_b = cache.join(&link_b.project_id).join("project.stalx");
        write_file(
            &source_b,
            &line_survey("CleanProjectB"),
            &extras_for(Some(&link_b)),
        );
        let prepared_b = state
            .prepare_download(
                &source_b,
                link_b.clone(),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .expect("prepare clean B");
        state
            .replace_cache_for_session(
                prepared_b,
                &dest_b,
                &link_b.project_id,
                LocalEditsPolicy::Discard,
                state.speleodb_session_generation(),
            )
            .expect("install clean B");

        let reopened = state
            .do_load_project_full(dest.clone())
            .expect("reopen installed cache");
        assert!(
            !state.edit_enabled(),
            "reopened cache without lock stays read-only"
        );
        assert!(state
            .take_unrecognised_shot_kinds(reopened.loading_id)
            .is_empty());
        assert!(state.take_unrecognised_shot_kinds(0).is_empty());

        // Enabling editing (acquiring the lock) surfaces the deferred list and
        // allows Apply (`SetShotKind`) to succeed.
        state.set_edit_enabled(true);
        let found = state.take_unrecognised_shot_kinds(0);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].raw_value, "7");
        assert_eq!(found[0].line_name.as_deref(), Some("Main"));
        let applied = state.execute(crate::core::Command::SetShotKind {
            line_id: found[0].line_id,
            shot_id: found[0].shot_id,
            kind: crate::models::ShotKind::Jump,
        });
        assert!(applied.success, "{:?}", applied.error);
        assert!(state
            .take_unrecognised_shot_kinds(reopened.loading_id)
            .is_empty());
        assert!(state.take_unrecognised_shot_kinds(0).is_empty());

        // 2. Fingerprint guard: rewriting dest before open suppresses stale pending warning.
        assert!(state.close_project().success);
        let prepared_stale = state
            .prepare_download(
                &source,
                link.clone(),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .expect("prepare stale");
        state
            .replace_cache_for_session(
                prepared_stale,
                &dest,
                &link.project_id,
                LocalEditsPolicy::Discard,
                state.speleodb_session_generation(),
            )
            .expect("replace stale");
        write_file(
            &dest,
            &line_survey("DifferentBytes"),
            &extras_for(Some(&link)),
        );
        let loaded_different = state
            .do_load_project_full(dest.clone())
            .expect("load replaced cache");
        state.set_edit_enabled(true);
        assert!(
            state
                .take_unrecognised_shot_kinds(loaded_different.loading_id)
                .is_empty(),
            "fingerprint mismatch must not surface a previous download's shot-kind warning"
        );
        assert!(state.take_unrecognised_shot_kinds(0).is_empty());

        // 3. In-place read-only reload defers the warning until editing is enabled.
        let consent = {
            let _proj = state.project.lock().expect("project lock");
            state.open_project_token_locked()
        };
        let prepared_reload = state
            .prepare_download(
                &source,
                link.clone(),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .expect("prepare reload");
        let expected = state
            .guard_replace(&link.project_id, &dest, LocalEditsPolicy::Discard)
            .expect("guard");
        state
            .open_project_download(prepared_reload, dest, consent, false, expected)
            .expect("in-place reload");
        assert!(!state.edit_enabled());
        assert!(state.take_unrecognised_shot_kinds(0).is_empty());
        state.set_edit_enabled(true);
        let reload_found = state.take_unrecognised_shot_kinds(0);
        assert_eq!(reload_found.len(), 1, "{reload_found:?}");
        assert_eq!(reload_found[0].raw_value, "7");
        let applied_reload = state.execute(crate::core::Command::SetShotKind {
            line_id: reload_found[0].line_id,
            shot_id: reload_found[0].shot_id,
            kind: crate::models::ShotKind::Normal,
        });
        assert!(applied_reload.success, "{:?}", applied_reload.error);
        assert!(state.take_unrecognised_shot_kinds(0).is_empty());
    }
}
