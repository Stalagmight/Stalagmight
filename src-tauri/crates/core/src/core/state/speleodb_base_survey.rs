//! S2 (F2-phantom-unpushed): whether a SpeleoDB copy holds un-uploaded work is
//! decided by the survey it holds, not by its mark alone.
//!
//! `mark_remote_dirty` makes the mark durable at the edit (a local-only save),
//! so that a crash after an edit still knows there was work; the edit itself
//! reaches the disk only with the next save. A crash, or a close with "Don't
//! save", in between leaves the mark over a file that still holds its BASE
//! revision, and every reader took the mark at its word: the next open refused
//! "this project has local edits that were never pushed", the exit and
//! sign-out prompts asked about work that did not exist. 0.6.0 did the same
//! (one UPDATE per edit).
//!
//! The rule: the digest of BASE's survey (`local.speleodb.base_survey`,
//! [`stalx_v2::survey_digest`]) is recorded wherever the copy is known to hold
//! BASE: every install of a revision under a clean link
//! (`PreparedDownload::cache_bytes`), every confirmed upload (the landing, from
//! the bytes that went up). A marked copy whose survey has that digest, and
//! that has no unsaved changes, holds no un-uploaded work:
//!
//! - a link reader of a file on disk ([`probe_settled`], behind `probe_link`
//!   and `read_cache_file`) reads the mark as cleared and writes nothing;
//! - an open clears it ([`settle_on_open`]) and the open's local-only save
//!   writes that;
//! - a save whose survey is BASE's again clears it in the file it writes
//!   ([`clear_stale_mark`]): an edit taken back, by hand or by Undo.
//!
//! Only the mark goes: `last_edit_at` stays, so a push in flight still sees
//! that an edit came after it started, and its landing keeps the copy marked.
//!
//! The digest holds only while the server holds nothing of this copy past
//! BASE. An upload may land with its answer lost (#193), and then SpeleoDB's
//! latest revision may be ours, past BASE: a survey taken back to BASE's is a
//! change to upload, not a clean copy. So every upload sets the digest aside in
//! the save it starts with (`speleodb_set_aside_base_survey`), and a confirmed
//! landing (or a new install) records one again. An upload that certainly landed
//! nothing (never sent, or refused) puts back the one it set aside
//! (`speleodb_put_back_base_survey`, S8): SpeleoDB holds exactly what it did
//! before the attempt.
//!
//! What it never does: count a copy as clean whose survey differs from BASE's,
//! or whose BASE digest is not known (a 0.6.0 copy, a version 2 copy installed
//! before the digest existed, a Restore, which marks the copy over a BASE it
//! does not hold). Those keep today's answer: the mark is taken at its word.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use super::open_file::FileState;
use super::AppState;
use crate::persistence::stalx_v2::{
    self, CachedV2, EncodedLayout, Extras, Format, Header, LocalSync, MAX_V2_FILE_BYTES,
};
use crate::speleodb::SpeleoDbError;

/// Whether `sync`'s digest still speaks for the copy: every edit recorded since
/// it was recorded was recorded by a build that keeps it, so `last_edit_at` is
/// the one that build vouched for (`base_survey_edit`). An edit by a writer that
/// does not know the digest moved `last_edit_at` alone; that writer may also have
/// uploaded (its upload cannot drop a digest it does not know), so the digest no
/// longer says what SpeleoDB holds past BASE (F2-digest-2).
pub(super) fn digest_vouched(sync: &LocalSync) -> bool {
    sync.base_survey.is_some()
        && sync.last_edit_at.is_some()
        && sync.base_survey_edit == sync.last_edit_at
}

/// Whether `sync` marks un-uploaded work over a survey that is exactly BASE's:
/// `bytes` (the whole file the sync state belongs to) hold the survey whose
/// digest was recorded for the BASE `sync` names, and the digest is still
/// vouched for ([`digest_vouched`]).
pub(super) fn holds_base_survey(bytes: &[u8], sync: &LocalSync) -> bool {
    if !sync.unpushed_edits || !digest_vouched(sync) {
        return false;
    }
    let (Some(base), Some(recorded)) = (sync.base_commit.as_deref(), sync.base_survey.as_deref())
    else {
        return false;
    };
    stalx_v2::survey_digest(bytes, base).is_ok_and(|digest| digest == recorded)
}

/// [`holds_base_survey`] reusing `layout` member spans (no full-file JSON lex).
pub(super) fn holds_base_survey_with_layout(
    bytes: &[u8],
    layout: &EncodedLayout,
    sync: &LocalSync,
) -> bool {
    if !sync.unpushed_edits || !digest_vouched(sync) {
        return false;
    }
    let (Some(base), Some(recorded)) = (sync.base_commit.as_deref(), sync.base_survey.as_deref())
    else {
        return false;
    };
    stalx_v2::survey_digest_with_layout(bytes, layout, base).is_ok_and(|digest| digest == recorded)
}

/// [`base_digest`] reusing pre-indexed [`CachedV2`] member slices.
pub(super) fn base_digest_cached(cached: &CachedV2, base: Option<&str>) -> Option<String> {
    let base = base?;
    match cached.survey_digest(base) {
        Ok(digest) => Some(digest),
        Err(e) => {
            tracing::warn!(
                error = %e,
                purpose = "record the survey digest of a SpeleoDB copy's BASE",
                "speleodb: no survey digest for BASE; its un-uploaded mark is taken at its word"
            );
            None
        }
    }
}

/// The digest to record for `bytes` as the survey of the BASE revision `base`;
/// `None` for an empty repository (no revision) or bytes with no digest.
pub(super) fn base_digest(bytes: &[u8], base: Option<&str>) -> Option<String> {
    let base = base?;
    match stalx_v2::survey_digest(bytes, base) {
        Ok(digest) => Some(digest),
        Err(e) => {
            tracing::warn!(
                error = %e,
                purpose = "record the survey digest of a SpeleoDB copy's BASE",
                "speleodb: no survey digest for BASE; its un-uploaded mark is taken at its word"
            );
            None
        }
    }
}

/// [`stalx_v2::probe_path`] with stale unpushed marks settled via `base_survey`.
///
/// Caches only dirty (`is_stale == false`) verdicts keyed by file metadata and
/// sync fields so unchanged copies with real work avoid repeated full-file
/// hashing. Clean (`is_stale == true`) verdicts are never cached so a
/// same-length edit preserving mtime can never fail open.
pub(super) fn probe_settled(path: &Path) -> std::io::Result<Header> {
    let header = stalx_v2::probe_path(path)?;
    let sync = header
        .local
        .as_ref()
        .map(|local| &local.speleodb)
        .filter(|sync| sync.unpushed_edits && sync.base_commit.is_some() && digest_vouched(sync));
    let worth_reading = header.format == Format::V2 && header.complete && sync.is_some();
    let Some(key) = sync
        .filter(|_| worth_reading)
        .map(|sync| SettleKey::of(path, sync))
    else {
        return Ok(header);
    };
    if key.as_ref().is_some_and(|key| is_known_dirty(path, key)) {
        return Ok(header);
    }
    let (bytes, meta) = match read_whole_with_meta(path) {
        Ok(read) => read,
        Err(e) => {
            tracing::debug!(
                path = %path.display(),
                error = %e,
                purpose = "tell a stale un-uploaded mark from un-uploaded work",
                "speleodb: the marked copy could not be read whole; its mark stands"
            );
            return Ok(header);
        }
    };
    let mut whole = stalx_v2::probe_bytes(&bytes);
    if whole.format != Format::V2 || !whole.complete {
        return Ok(header);
    }
    if let Some(local) = whole.local.as_mut() {
        let exact_key = SettleKey::from_metadata(&meta, &local.speleodb);
        let is_stale = holds_base_survey(&bytes, &local.speleodb);
        if is_stale {
            tracing::debug!(
                path = %path.display(),
                purpose = "tell a stale un-uploaded mark from un-uploaded work",
                "speleodb: the copy holds exactly its BASE survey; its un-uploaded mark is stale"
            );
            local.speleodb.unpushed_edits = false;
            forget_dirty(path);
        } else if let Some(exact_key) = exact_key {
            remember_dirty(path, exact_key);
        }
    }
    Ok(whole)
}

/// File identity and header sync state keying a cached [`probe_settled`] result.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SettleKey {
    len: u64,
    modified: SystemTime,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
    #[cfg(not(unix))]
    created: Option<SystemTime>,
    base_commit: Option<String>,
    digest: Option<String>,
    last_edit_at: Option<chrono::DateTime<chrono::Utc>>,
}

impl SettleKey {
    /// `None` when the file's metadata cannot be read: nothing is remembered.
    fn of(path: &Path, sync: &LocalSync) -> Option<Self> {
        let meta = std::fs::metadata(path).ok()?;
        Self::from_metadata(&meta, sync)
    }

    fn from_metadata(meta: &std::fs::Metadata, sync: &LocalSync) -> Option<Self> {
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
            base_commit: sync.base_commit.clone(),
            digest: sync.base_survey.clone(),
            last_edit_at: sync.last_edit_at,
        })
    }
}

/// Fail-safe cache of dirty (`is_stale == false`) [`probe_settled`] verdicts,
/// keyed by path and [`SettleKey`]. Clean verdicts are never cached.
static SETTLE_CACHE: Mutex<Option<HashMap<PathBuf, SettleKey>>> = Mutex::new(None);

/// Upper bound on cached paths; past it the cache starts over.
const SETTLE_CACHE_KEPT: usize = 256;

fn is_known_dirty(path: &Path, key: &SettleKey) -> bool {
    SETTLE_CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
        .and_then(|known| known.get(path))
        .is_some_and(|known| known == key)
}

fn remember_dirty(path: &Path, key: SettleKey) {
    let mut known = SETTLE_CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let known = known.get_or_insert_with(HashMap::new);
    if known.len() >= SETTLE_CACHE_KEPT {
        known.clear();
    }
    known.insert(path.to_path_buf(), key);
}

fn forget_dirty(path: &Path) {
    if let Some(known) = SETTLE_CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_mut()
    {
        known.remove(path);
    }
}

/// Read the regular file at `path` (capped at [`MAX_V2_FILE_BYTES`]) together
/// with the open handle's metadata so cache keying matches the exact bytes hashed.
fn read_whole_with_meta(path: &Path) -> std::io::Result<(Vec<u8>, std::fs::Metadata)> {
    use std::io::Read as _;
    #[cfg(test)]
    WHOLE_READS.with(|reads| reads.set(reads.get() + 1));
    let (file, meta) = crate::persistence::open_regular(path)?;
    let len = meta.len();
    if len > MAX_V2_FILE_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "larger than a version 2 file this build reads",
        ));
    }
    let cap = usize::try_from(len).unwrap_or(0).saturating_add(1);
    let mut bytes = Vec::with_capacity(cap);
    file.take(MAX_V2_FILE_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_V2_FILE_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "larger than a version 2 file this build reads",
        ));
    }
    Ok((bytes, meta))
}

/// An edit is being recorded at `at` (`mark_remote_dirty`): the digest goes on
/// speaking for the copy only when it was still vouched for before this edit,
/// or no edit came since it was recorded. Then this build vouches for `at` too;
/// otherwise a writer that does not know the digest edited since, and the
/// digest goes (F2-digest-2). Call before `last_edit_at` is moved to `at`.
pub(super) fn vouch_for_edit(sync: &mut LocalSync, at: Option<chrono::DateTime<chrono::Utc>>) {
    if sync.base_survey.is_none() {
        sync.base_survey_edit = None;
        return;
    }
    if sync.base_survey_edit == sync.last_edit_at {
        sync.base_survey_edit = at;
    } else {
        sync.base_survey = None;
        sync.base_survey_edit = None;
    }
}

/// Apply the forward-edit sync bookkeeping to a linked copy's `LocalSync`:
/// vouch for the edit timestamp, mark unpushed edits, and forget any Unwind
/// chain position so real user work is never treated as disposable chain state.
pub(super) fn record_forward_edit(sync: &mut LocalSync, now: chrono::DateTime<chrono::Utc>) {
    vouch_for_edit(sync, Some(now));
    sync.unpushed_edits = true;
    sync.last_edit_at = Some(now);
    sync.unwound_from = None;
}

/// The open's half: a file just read (`bytes`) whose mark is stale opens clean.
/// The mark is cleared in memory and left for the open's local-only save
/// (`local_pending`, written by `persist_pending_local_state`). Returns whether
/// it was cleared.
pub(super) fn settle_on_open(file: &mut FileState, bytes: &[u8]) -> bool {
    if file.dirty || !holds_base_survey(bytes, &file.extras.local.speleodb) {
        return false;
    }
    tracing::info!(
        purpose = "tell a stale un-uploaded mark from un-uploaded work",
        "speleodb: the opened copy holds exactly its BASE survey; its un-uploaded mark is cleared"
    );
    file.extras.local.speleodb.unpushed_edits = false;
    file.local_pending = true;
    true
}

/// The save's half: `bytes` (just encoded with `layout` from `extras`) hold
/// BASE's survey again under a mark, so the mark goes from the file it writes
/// without re-lexing or copying the survey body. Returns `Ok((cached, cleared))`
/// when `bytes` were wrapped into `CachedV2`, or `Err((bytes, layout))` when
/// the mark did not need clearing.
pub(super) fn clear_stale_mark_with_layout(
    bytes: Vec<u8>,
    layout: EncodedLayout,
    extras: &mut Extras,
) -> Result<(CachedV2, bool), (Vec<u8>, EncodedLayout)> {
    if !holds_base_survey_with_layout(&bytes, &layout, &extras.local.speleodb) {
        return Err((bytes, layout));
    }
    let cached = CachedV2::from_encoded(Arc::new(bytes), layout);
    extras.local.speleodb.unpushed_edits = false;
    match cached.with_local(extras, true) {
        Ok(cleared) => {
            tracing::info!(
                purpose = "tell a stale un-uploaded mark from un-uploaded work",
                "speleodb: the saved copy holds exactly its BASE survey again; its un-uploaded mark is cleared"
            );
            Ok((cleared, true))
        }
        Err(e) => {
            extras.local.speleodb.unpushed_edits = true;
            tracing::warn!(
                error = %e,
                purpose = "tell a stale un-uploaded mark from un-uploaded work",
                "speleodb: could not clear a stale un-uploaded mark; it stands"
            );
            Ok((cached, false))
        }
    }
}

/// BASE's survey digest, taken off the copy while an upload is under way.
#[derive(Debug)]
#[must_use = "an upload that landed nothing puts it back"]
pub(super) struct BaseSurveySetAside {
    /// The deployment, project and BASE the digest belongs to.
    copy: Option<(String, String, Option<String>)>,
    /// `None` when the copy had no digest that still spoke for it: an earlier
    /// upload may have landed (its digest went and never came back), or an edit
    /// no digest vouches for. Then there is nothing to put back.
    digest: Option<String>,
}

/// Which copy `file` is: its deployment, project and BASE.
fn copy_of(file: &FileState) -> Option<(String, String, Option<String>)> {
    file.speleo_link()
        .map(|link| (link.endpoint, link.project_id, link.base_commit_sha))
}

impl AppState {
    /// Take BASE's survey digest off the copy: an upload is about to be sent, and
    /// until its outcome is known SpeleoDB may hold this copy past BASE. The save
    /// the upload starts with makes it durable, so a crash cannot bring it back.
    /// The caller holds `project`.
    pub(super) fn speleodb_set_aside_base_survey(&self) -> BaseSurveySetAside {
        self.with_file(|file| {
            let copy = copy_of(file);
            let sync = &mut file.extras.local.speleodb;
            let vouched = sync.base_survey_edit.take() == sync.last_edit_at;
            BaseSurveySetAside {
                copy,
                digest: sync.base_survey.take().filter(|_| vouched),
            }
        })
    }

    /// The upload `aside` was taken for landed nothing: put the digest back, so
    /// the attempt leaves the copy as it was. An edit recorded meanwhile was this
    /// session's, so the digest vouches for it too. Nothing happens when another
    /// project or BASE is open by now, or a newer digest was recorded. The login is
    /// not asked about: a refusal that ends it (a 401) says as much about what
    /// SpeleoDB holds as any other. A save that fails is
    /// logged: without the digest on disk the mark is only taken at its word.
    pub(super) fn speleodb_put_back_base_survey(&self, aside: BaseSurveySetAside) {
        let Some(digest) = aside.digest else {
            return;
        };
        let project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(open) = project.as_ref() else {
            return;
        };
        let restored = self.with_file(|file| {
            if copy_of(file) != aside.copy {
                return false;
            }
            let sync = &mut file.extras.local.speleodb;
            if sync.base_survey.is_some() {
                return false;
            }
            sync.base_survey = Some(digest);
            sync.base_survey_edit = sync.last_edit_at;
            true
        });
        if !restored {
            return;
        }
        if let Err(e) = self.persist_local_state_at(open.file_path.clone()) {
            tracing::warn!(
                error = %e,
                purpose = "keep BASE's survey digest over an upload that landed nothing (S8)",
                "speleodb push: could not save the digest put back after a failed upload; \
                 it is kept in memory and the next save writes it"
            );
        }
    }

    /// Update the open link and optional BASE survey digest in memory for a
    /// confirmed upload, leaving disk persistence to the caller so link updates
    /// and undo cleanup land in a single atomic write.
    pub(super) fn speleodb_apply_landed_link_in_memory(
        &self,
        pushed: Option<&[u8]>,
        record: impl FnOnce(&mut crate::models::SpeleoLink),
    ) -> Result<(), SpeleoDbError> {
        let changed = self.with_file(|file| {
            let mut link = file.speleo_link()?;
            record(&mut link);
            file.set_speleo_link(Some(&link));
            if let Some(bytes) = pushed {
                let digest = base_digest(bytes, link.base_commit_sha.as_deref());
                let sync = &mut file.extras.local.speleodb;
                // A late edit kept marked was this session's, so it is vouched
                // for; with none, there is no edit since the digest.
                sync.base_survey_edit = digest.as_ref().and(sync.last_edit_at);
                sync.base_survey = digest;
            }
            Some(())
        });
        if changed.is_none() {
            return Err(SpeleoDbError::NoRemoteProject);
        }
        Ok(())
    }
}

#[cfg(test)]
thread_local! {
    /// How many times this thread read a marked copy whole ([`read_whole`]).
    static WHOLE_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// [`WHOLE_READS`] on this thread.
#[cfg(test)]
pub(super) fn whole_reads() -> usize {
    WHOLE_READS.with(std::cell::Cell::get)
}
