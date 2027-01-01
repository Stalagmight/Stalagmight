//! Replacing the local SpeleoDB cache `.stalx` with a freshly-downloaded copy.
//!
//! Three flows do this - the pull (`speleodb_open_project`), the fast-forward
//! (`speleodb_start_editing` / `speleodb_update`), and the revision swap
//! (`speleodb_restore_revision`) - and all three must handle the same hazards
//! around clobbering a file the app may still have open:
//!
//! 1. the per-machine view toggles (`local.display`) of the OLD file have to
//!    survive the replace (a push never carries `local`, #197);
//! 2. the replace itself has to be atomic and durable (`write_atomic`), and
//! 3. a legacy (SQLite) cache file's sidecars have to be out of the way before
//!    the new file takes its name (`speleodb_sidecars`).
//!
//! Every flow first reads the download into memory and checks it
//! (`speleodb_cache_install::PreparedDownload`): a version 2 file is decoded, a
//! legacy one migrated, and the link, the undo policy and the history rule are
//! settled there, before any lock is taken. The pull then installs it through
//! `replace_cache_for_session`, the fast-forward and the revision swap through
//! the prepared reload (`open_project_download`). Each install handles all
//! three hazards, so no call site can forget one. Both run under the
//! session's locks and refuse once a newer open or login has moved it, so a
//! late download can never replace a copy the user has since reopened.
//!
//! It also carries the DATA-SAFETY half: the copy being replaced may hold edits
//! the server has never seen, and those exist in no git anywhere - overwriting
//! them is unrecoverable. So a [`LocalEditsPolicy::Protect`] replace REFUSES
//! ([`SpeleoDbError::WouldDiscardLocalEdits`], which crosses IPC as a typed
//! routing signal for the cancel / take-remote choice), and a caller that
//! genuinely means to discard has to say so by name with
//! [`LocalEditsPolicy::Discard`], so the waiver shows up in a diff as that word.
//! Every caller entitled to it arrives from a frontend that has already had
//! the loss confirmed by name: `speleodb_take_remote` (the divergence prompt's
//! destroy-confirmed "Take remote"), `speleodb_open_project_discarding_local` (the
//! same confirmed choice on a refused open), and `speleodb_restore_revision` under
//! its `discard_local` waiver (a Restore only, never a View - a restore stamps the
//! copy un-pushed itself, so without the waiver Restore was single-use). Anything
//! else passes [`LocalEditsPolicy::Protect`] and refuses instead.

use std::collections::BTreeMap;
use std::path::Path;

use super::display_store::DisplayKeys;
use super::open_file::FileState;
use super::speleodb_local_state::{read_cached_link, CachedLink};
use super::AppState;
use crate::models::survey::Project;
use crate::models::SpeleoLink;
use crate::persistence::legacy_copy::SidecarSnapshot;
use crate::persistence::stalx_v2::{Fingerprint, Format, MAX_PROJECT_FILE_BYTES};
use crate::speleodb::SpeleoDbError;

/// What a cache file says about itself, read without decoding the survey.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum CacheFile {
    /// Nothing is at the path.
    Absent,
    /// A file is there, but its state could not be read: NOT a claim that it
    /// is unlinked or clean.
    Unreadable,
    /// The file's link (none: not a managed copy) and its view toggles.
    Read {
        project_id: Option<String>,
        link: Option<SpeleoLink>,
        display: BTreeMap<String, String>,
    },
}

/// Read the local project id, link and view toggles of the cache at `path`.
///
/// Probe the v2 header, checking a marked copy against its BASE digest
/// when available. SQLite metadata is read under the frozen schema guard.
/// Only copies the metadata read cannot handle, such as a hot journal or
/// a schema whose migration changes view keys, need the full migration.
pub(super) fn read_cache_file(path: &Path) -> CacheFile {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return CacheFile::Unreadable,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return CacheFile::Absent,
        Err(_) => return CacheFile::Unreadable,
    }
    let header = match super::speleodb_base_survey::probe_settled(path) {
        Ok(header) => header,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return CacheFile::Absent,
        Err(e) => {
            tracing::debug!(
                path = %path.display(),
                error = %e,
                purpose = "read a SpeleoDB cache copy's link",
                "speleodb: the cached copy could not be read"
            );
            return CacheFile::Unreadable;
        }
    };
    match header.format {
        Format::V2 if header.complete => {
            let mut file = FileState::default();
            file.extras.speleodb = header.speleodb;
            file.extras.local = header.local.unwrap_or_default();
            let link = file.speleo_link();
            CacheFile::Read {
                project_id: header.project.and_then(|p| p.id),
                link,
                display: std::mem::take(&mut file.extras.local.display),
            }
        }
        Format::Legacy => read_legacy_cache_file(path),
        Format::V2 | Format::Unknown => CacheFile::Unreadable,
    }
}

/// [`read_cache_file`] for a legacy copy: the cheap read, else the full open.
fn read_legacy_cache_file(path: &Path) -> CacheFile {
    use crate::persistence::legacy_link::{read_cached_copy, ReadOptions};
    match read_cached_copy(path, &ReadOptions::default()) {
        Ok(copy) => {
            return CacheFile::Read {
                project_id: copy.project_id,
                link: copy.link,
                display: copy.display,
            }
        }
        Err(e) => tracing::debug!(
            path = %path.display(),
            error = %e,
            purpose = "read a legacy SpeleoDB cache copy's link",
            "speleodb: the cheap read of a legacy cached copy declined; reading it through the full open"
        ),
    }
    match crate::persistence::migrate::migrate_path(path) {
        Ok(migrated) => CacheFile::Read {
            project_id: migrated.project.id,
            link: migrated.extras.speleo_link,
            display: migrated.extras.display_settings,
        },
        Err(e) => {
            tracing::debug!(
                path = %path.display(),
                class = e.class(),
                purpose = "read a legacy SpeleoDB cache copy's link",
                "speleodb: the legacy cached copy could not be read"
            );
            CacheFile::Unreadable
        }
    }
}

/// The exact open project a SpeleoDB transition was decided over: the
/// session generation and the project revision, which every change of the
/// project slot bumps (an edit, an undo, an open, a close). A transition that
/// replaces the open project carries it from the moment its consent was taken
/// to its commit, and refuses with [`SpeleoDbError::SessionMoved`] when either
/// moved, so an edit made while the download ran is never thrown away by it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct OpenProjectToken {
    pub(super) generation: u64,
    pub(super) revision: u64,
    /// `FileState::dirty_seq`: a change that is saved and uploaded with the
    /// project without touching the survey (an ignored warning) moves only this.
    pub(super) dirty_seq: u64,
}

impl OpenProjectToken {
    /// Whether both describe the same edits, whatever session holds them: a
    /// download reserves a session of its own over the project it may replace.
    pub(super) fn same_edits(self, other: Self) -> bool {
        self.revision == other.revision && self.dirty_seq == other.dirty_seq
    }

    /// The edit half, as the frontend carries it (opaque there).
    pub(super) fn edits(self) -> String {
        format!("{}.{}", self.revision, self.dirty_seq)
    }
}

impl AppState {
    /// The token of the project open now. The caller holds the `project`
    /// guard, so the two counters describe one world.
    pub(super) fn open_project_token_locked(&self) -> OpenProjectToken {
        OpenProjectToken {
            generation: self.speleodb_session_generation(),
            revision: self.current_revision(),
            dirty_seq: self.with_file(|file| file.dirty_seq),
        }
    }

    /// Whether `token` still describes the project open now. The caller holds
    /// the `project` guard.
    pub(super) fn open_project_token_holds_locked(&self, token: OpenProjectToken) -> bool {
        self.open_project_token_locked() == token
    }

    /// The view toggles of the copy about to be replaced at `dest`, for the
    /// new copy to keep (#197). `open` is the project in the slot (the caller
    /// holds the `project` guard): when `dest` is its file, the toggles in
    /// memory are the authority. Otherwise check the app-data display store
    /// first, then fall back to any legacy in-file display settings.
    pub(super) fn outgoing_display(
        &self,
        open: Option<&Project>,
        dest: &Path,
    ) -> BTreeMap<String, String> {
        if !std::fs::symlink_metadata(dest).is_ok_and(|m| m.is_file()) {
            return BTreeMap::new();
        }
        let is_open = open
            .and_then(|p| p.file_path.as_deref())
            .is_some_and(|path| super::project_io::same_file(path, dest));
        if is_open {
            return self.with_file(|file| file.display_settings().clone());
        }
        self.outgoing_display_for_path(dest)
    }

    /// Closed SQLite and v2 copies use the same display identity as a full open.
    pub(super) fn outgoing_display_for_path(&self, dest: &Path) -> BTreeMap<String, String> {
        if !std::fs::symlink_metadata(dest).is_ok_and(|m| m.is_file()) {
            return BTreeMap::new();
        }
        let (id, fallback) = match read_cache_file(dest) {
            CacheFile::Read {
                project_id,
                display,
                ..
            } => (project_id, display),
            CacheFile::Absent | CacheFile::Unreadable => (None, BTreeMap::new()),
        };
        let keys = DisplayKeys::for_project(id.as_deref(), Some(dest));
        self.display_store
            .load_with_legacy_fallback(&keys, &fallback)
            .0
    }
}

/// Whether a re-pull may destroy un-pushed local edits at its destination.
///
/// For the orchestration paths that serve BOTH kinds of caller with the same
/// mechanics - `speleodb_fast_forward`, the shared body behind
/// `speleodb_open_project` / `speleodb_open_project_discarding_local`, and
/// `speleodb_restore_revision`'s View-vs-Restore split - so the intent is named at
/// every call site instead of riding on a bare `bool`, and so a diff that adds a
/// waiver says `Discard` in it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum LocalEditsPolicy {
    /// Refuse the replace when the destination holds un-pushed edits. The default
    /// for every path the user did not explicitly point at their own work.
    Protect,
    /// [`Self::Protect`] for what the destination has SAVED. The user agreed to
    /// lose the open project's unsaved changes, exactly the ones this token saw,
    /// so they protect nothing: the file alone decides.
    ProtectSaved(OpenProjectToken),
    /// Discard them: the user confirmed it (take-remote's destroy-confirmation, or
    /// the "take remote and discard local" branch of the open-project prompt).
    Discard,
}

pub(super) enum ReplaceGuard {
    Overwrite,
    Protect {
        project_id: String,
        main: Option<Fingerprint>,
        sidecars: SidecarSnapshot,
    },
}

impl ReplaceGuard {
    pub(super) fn capture(project_id: &str, dest: &Path) -> Result<Self, SpeleoDbError> {
        let main = match Fingerprint::hash_file_nofollow(dest, MAX_PROJECT_FILE_BYTES) {
            Ok(fp) => Some(fp),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err(changed_copy(project_id, dest)),
        };
        let sidecars = SidecarSnapshot::read(dest, main.as_ref().map_or(0, |fp| fp.len))
            .map_err(|_| changed_copy(project_id, dest))?;
        Ok(Self::Protect {
            project_id: project_id.to_owned(),
            main,
            sidecars,
        })
    }
}

pub(super) fn changed_copy(project_id: &str, dest: &Path) -> SpeleoDbError {
    SpeleoDbError::WouldDiscardLocalEdits {
        project_id: project_id.to_owned(),
        local_path: dest.to_string_lossy().into_owned(),
        last_edit_at: None,
        unlinked: false,
    }
}

impl LocalEditsPolicy {
    /// Whether saved un-uploaded work refuses the replace.
    pub(super) fn protects(self) -> bool {
        !matches!(self, Self::Discard)
    }
}

/// [#303] What to do with the undo history riding IN the downloaded `.stalx`.
///
/// A Full-mode push ships its undo stack, so a server copy can arrive carrying
/// the last pusher's edit history. Inheriting that IMPLICITLY is the #194 b3 hazard:
/// press Ctrl-Z on a freshly-pulled project and you replay a stranger's command, with
/// its prior-state payload, against a tree you have not looked at yet.
///
/// So the default is [`Self::Drop`] on every path that replaces the cache file, and the
/// history is only ever handed back through the ONE explicit, lock-held route that exists
/// to ask for it: the Unwind (`speleodb_restore_revision` with `keep_undo_history`, which
/// no UI offers since #668 and whose preconditions the backend enforces itself).
/// `undo_history_keep_is_unwind_only` pins that there is exactly one `Keep` site.
///
/// Applied to the download in memory (`PreparedDownload`), before the cache file is
/// written, so the history never reaches the disk for a later open to pick up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum InheritedUndo {
    /// The installed copy holds no undo or redo history. Every implicit adopt path.
    Drop,
    /// Keep the downloaded undo history: the caller is the Unwind, and that history
    /// is what it came for.
    Keep,
}

impl AppState {
    /// Refuse when the copy of `project_id` at `dest` still holds edits the server
    /// has never seen. The gate in front of every download-replace, and the reason
    /// re-opening a project from the SpeleoDB list can no longer silently destroy a
    /// week of unpushed survey.
    ///
    /// Reads through [`AppState::local_copy_state`], so the OPEN project's live
    /// in-memory link counts - the case a naive on-disk-only check gets wrong, and
    /// the one where the user is most likely to be actively working.
    ///
    /// Called before replacing a cached copy on disk after a download or revision
    /// fetch, so local unpushed edits cannot be silently overwritten.
    ///
    /// A file with no SpeleoDB link is refused too, whoever has it open. It is the
    /// user's own project now (`CachedLink::Unlinked`): nothing in it says whether
    /// it was edited since it was unlinked, so the user is asked.
    pub(super) fn guard_local_edits(
        &self,
        project_id: &str,
        dest: &Path,
    ) -> Result<(), SpeleoDbError> {
        self.check_local_edits(project_id, dest, LocalEditsPolicy::Protect)
    }

    /// [`Self::guard_local_edits`] as `policy` reads it.
    pub(super) fn guard_replace(
        &self,
        project_id: &str,
        dest: &Path,
        policy: LocalEditsPolicy,
    ) -> Result<ReplaceGuard, SpeleoDbError> {
        if !policy.protects() {
            return Ok(ReplaceGuard::Overwrite);
        }
        // Capture both parts before probing the link so later changes cannot
        // become the expected file without passing the same checks.
        let expected = ReplaceGuard::capture(project_id, dest)?;
        self.check_local_edits(project_id, dest, policy)?;
        Ok(expected)
    }

    fn check_local_edits(
        &self,
        project_id: &str,
        dest: &Path,
        policy: LocalEditsPolicy,
    ) -> Result<(), SpeleoDbError> {
        if matches!(read_cached_link(dest), CachedLink::Unlinked) {
            tracing::info!(
                project_id = %project_id,
                path = %dest.display(),
                purpose = "never replace the user's own file without asking",
                "speleodb: refusing to replace an unlinked project at the cached copy's path"
            );
            return Err(unlinked_refusal(project_id, dest));
        }
        // `None` = the file is there but unreadable, so we CANNOT rule out un-pushed
        // edits. A guard that stands in front of an overwrite has to fail closed on
        // that: for a legacy copy the likeliest cause is a hot journal after a kill or
        // power loss, and for any copy a file that is damaged or cannot be opened.
        // Refusing is recoverable in a way overwriting is not: the frontend's prompt
        // offers cancel (nothing is touched) or an explicit take-remote.
        let local = if policy == LocalEditsPolicy::Protect {
            self.local_copy_state(project_id, dest)
        } else {
            Self::saved_copy_state(dest)
        };
        let Some(local) = local else {
            tracing::warn!(
                project_id = %project_id,
                path = %dest.display(),
                purpose = "fail closed when the local copy cannot be read",
                "speleodb: refusing to replace a local copy whose state could not be determined"
            );
            return Err(SpeleoDbError::WouldDiscardLocalEdits {
                project_id: project_id.to_owned(),
                local_path: dest.to_string_lossy().into_owned(),
                last_edit_at: None,
                unlinked: false,
            });
        };
        if !local.has_unpushed_edits {
            return Ok(());
        }
        tracing::info!(
            project_id = %project_id,
            path = %dest.display(),
            is_open = local.is_open,
            purpose = "avoid silently destroying un-pushed local work on a re-pull",
            "speleodb: refusing to replace a local copy that has un-pushed edits"
        );
        // The latest edit the copy or its open session knows, whichever the policy
        // reads: a discard agreed to next is checked against it.
        let last_edit_at = self
            .local_copy_state(project_id, dest)
            .and_then(|known| known.last_edit_at)
            .or(local.last_edit_at);
        Err(SpeleoDbError::WouldDiscardLocalEdits {
            project_id: project_id.to_owned(),
            local_path: dest.to_string_lossy().into_owned(),
            last_edit_at,
            unlinked: false,
        })
    }
}

/// The refusal over a project with no SpeleoDB link at `dest`. Its time is the
/// file's own: a file saved again after the user was shown it is asked about again.
pub(super) fn unlinked_refusal(project_id: &str, dest: &Path) -> SpeleoDbError {
    let saved_at = std::fs::metadata(dest)
        .and_then(|meta| meta.modified())
        .ok()
        .map(|at| chrono::DateTime::<chrono::Utc>::from(at).to_rfc3339());
    SpeleoDbError::WouldDiscardLocalEdits {
        project_id: project_id.to_owned(),
        local_path: dest.to_string_lossy().into_owned(),
        last_edit_at: saved_at,
        unlinked: true,
    }
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "unit test fixtures fail loudly on setup errors"
)]
mod tests {
    use super::*;
    use crate::core::state::stalx_fixtures::{
        display_at, fixture_link, history_counts, link_on_disk, name_at, seed_with_history,
        set_display, write_v2, FIXTURE_ID,
    };
    use crate::core::state::tests_support::speleodb_prod_matches;
    use crate::persistence::stalx_v2::DecodeOptions;

    const ID: &str = FIXTURE_ID;

    /// [#303] Spec item 15's structural half, and the reason `InheritedUndo` is a named
    /// enum rather than a bool: KEEPING a downloaded copy's undo history is a waiver of
    /// the #194 b3 guard, so there must be exactly ONE place in the whole orchestration
    /// that asks for it - the Unwind, which exists to fetch that history back under an
    /// explicit, lock-held action whose preconditions the backend checks.
    ///
    /// A diff that adds a second `Keep` site fails here and has to justify itself.
    #[test]
    fn undo_history_keep_is_unwind_only() {
        let keeps = speleodb_prod_matches("InheritedUndo::Keep", &["speleodb_cache.rs"]);
        assert_eq!(
            keeps, 1,
            "exactly one production site may keep a downloaded copy's undo history (the \
             Unwind); found {keeps}. Every other adopt path inherits a stranger's \
             history one Ctrl-Z away from the user (#194 b3)."
        );
    }

    /// A downloaded version 2 file standing in for the server's copy.
    fn server_stalx() -> tempfile::NamedTempFile {
        let native = tempfile::NamedTempFile::new().expect("native file");
        let mut link = fixture_link("https://server.example", false);
        link.base_commit_sha = Some("0000000".to_owned());
        write_v2(native.path(), "Server Copy", Some(&link));
        native
    }

    /// Install `source` over `dest` through the session-bound replace, under the
    /// generation that is current right now (nothing moves it in these tests).
    fn install(
        state: &AppState,
        source: &Path,
        dest: &Path,
        policy: LocalEditsPolicy,
        undo: InheritedUndo,
    ) -> Result<(), SpeleoDbError> {
        let _cache = dest
            .parent()
            .map(super::super::speleodb_local_state::TestCacheRoot::set);
        let prepared = state.prepare_download(
            source,
            fixture_link("http://x/", false),
            undo,
            &DecodeOptions::default(),
        )?;
        state.replace_cache_for_session(
            prepared,
            dest,
            ID,
            policy,
            state.speleodb_session_generation(),
        )
    }

    #[test]
    fn protected_install_refuses_changes_after_inspection() {
        let temp = tempfile::tempdir().expect("temp");
        let _cache = super::super::speleodb_local_state::TestCacheRoot::set(temp.path());
        let state = AppState::new().expect("state");
        let dest = temp.path().join("project.stalx");
        for present in [false, true] {
            if present {
                write_v2(&dest, "Clean", Some(&fixture_link("https://x", false)));
            }
            let expected = state
                .guard_replace(ID, &dest, LocalEditsPolicy::Protect)
                .expect("clean");
            std::fs::write(&dest, b"external edit").expect("external edit");
            assert!(super::super::speleodb_reload::install_cache_bytes(
                &dest,
                b"remote",
                expected,
                || Ok(None)
            )
            .is_err());
            assert_eq!(std::fs::read(&dest).expect("read"), b"external edit");
        }
        std::fs::remove_file(&dest).expect("clear");
        super::super::stalx_fixtures::legacy_linked_project(
            &dest,
            Some(&fixture_link("https://x", false)),
        );
        let db = rusqlite::Connection::open(&dest).expect("db");
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE project SET name='clean'",
        )
        .expect("wal");
        let main = std::fs::read(&dest).expect("main");
        let expected = state
            .guard_replace(ID, &dest, LocalEditsPolicy::Protect)
            .expect("clean");
        db.execute_batch("UPDATE project SET name='local edit'")
            .expect("commit");
        db.set_db_config(
            rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE,
            true,
        )
        .expect("leave the commit in the WAL");
        drop(db);
        let wal = super::super::speleodb_sidecars::sidecar_path(&dest, "-wal");
        let committed = std::fs::read(&wal).expect("wal");
        let result =
            super::super::speleodb_reload::install_cache_bytes(&dest, b"remote", expected, || {
                Ok(None)
            });
        assert!(matches!(
            result,
            Err(SpeleoDbError::WouldDiscardLocalEdits { .. })
        ));
        assert_eq!(std::fs::read(&dest).expect("main"), main);
        assert_eq!(std::fs::read(wal).expect("restored"), committed);
    }

    #[test]
    fn explicit_discard_can_replace_an_oversized_cache() {
        let temp = tempfile::tempdir().expect("temp");
        let state = AppState::new().expect("state");
        let dest = temp.path().join("project.stalx");
        std::fs::File::create(&dest)
            .expect("file")
            .set_len(MAX_PROJECT_FILE_BYTES + 1)
            .expect("oversized");
        install(
            &state,
            server_stalx().path(),
            &dest,
            LocalEditsPolicy::Discard,
            InheritedUndo::Drop,
        )
        .expect("replace");
        assert_eq!(name_at(&dest), "Server Copy");
    }

    #[test]
    fn damaged_sync_metadata_protects_the_cached_project() {
        let temp = tempfile::tempdir().expect("temp");
        let state = AppState::new().expect("state");
        let dest = temp.path().join("project.stalx");
        let native = server_stalx();
        write_v2(&dest, "Local", Some(&fixture_link("https://x", false)));
        let file = std::fs::read_to_string(&dest).expect("read");
        for sync in [r#"{"unpushed":"corrupt"}"#, "false"] {
            let bytes = file.replacen(r#"{"base":"abc123"}"#, sync, 1).into_bytes();
            std::fs::write(&dest, &bytes).expect("damage");
            assert!(
                matches!(read_cached_link(&dest), CachedLink::Linked(link) if link.has_unpushed_edits)
            );
            assert!(
                super::super::stalx_fixtures::decoded(&dest)
                    .extras
                    .local
                    .speleodb
                    .unpushed_edits
            );
            assert!(matches!(
                install(
                    &state,
                    native.path(),
                    &dest,
                    LocalEditsPolicy::Protect,
                    InheritedUndo::Drop
                ),
                Err(SpeleoDbError::WouldDiscardLocalEdits { .. })
            ));
            assert_eq!(std::fs::read(&dest).expect("read"), bytes);
        }
    }

    #[test]
    fn preserved_link_fields_are_scoped_to_one_project_and_server() {
        let mut file = FileState::default();
        let link = fixture_link("https://x", false);
        let mut other = link.clone();
        other.project_id = "other".into();
        let server = fixture_link("https://y", false);
        for next in [Some(&other), Some(&server), None] {
            file.set_speleo_link(Some(&link));
            let field = (
                "future".into(),
                crate::persistence::stalx_v2::RawJson::parse("1").expect("raw"),
            );
            file.extras.preserved.speleodb.push(field.clone());
            file.extras.local.speleodb.preserved.push(field);
            file.set_speleo_link(Some(&link));
            assert_eq!(file.extras.preserved.speleodb.len(), 1);
            file.set_speleo_link(next);
            assert!(file.extras.preserved.speleodb.is_empty());
            assert!(file.extras.local.speleodb.preserved.is_empty());
        }
    }

    #[test]
    fn only_a_named_discard_gets_a_replace_past_un_pushed_edits() {
        // The behaviour the policy exists for, pinned from both sides: `Protect`
        // refuses over un-pushed work and leaves the file alone, and `Discard` is the
        // ONLY thing that gets through. A caller that wants the destruction has to
        // name it.
        let temp = tempfile::TempDir::new().expect("temp");
        let dest = temp.path().join("project.stalx");
        write_v2(&dest, "Local", Some(&fixture_link("http://x/", true)));
        let before = std::fs::read(&dest).expect("read dest");
        let state = AppState::new().expect("state");
        let native = server_stalx();

        let err = install(
            &state,
            native.path(),
            &dest,
            LocalEditsPolicy::Protect,
            InheritedUndo::Drop,
        )
        .expect_err("un-pushed edits must refuse the protected replace");
        assert!(
            matches!(err, SpeleoDbError::WouldDiscardLocalEdits { .. }),
            "and refuse it with the typed routing signal, got {err:?}"
        );
        assert_eq!(
            std::fs::read(&dest).expect("read dest"),
            before,
            "a refusal must leave the local copy byte-identical"
        );

        install(
            &state,
            native.path(),
            &dest,
            LocalEditsPolicy::Discard,
            InheritedUndo::Drop,
        )
        .expect("the confirmed-discard waiver replaces the copy");
        assert_eq!(
            name_at(&dest),
            "Server Copy",
            "and only that waiver actually overwrites it"
        );
    }

    /// [#303] Spec item 15's behavioural half: a replace that carries
    /// `InheritedUndo::Drop` leaves the installed file with NO history and no chain
    /// metadata, and one that carries `Keep` keeps the downloaded undo history.
    ///
    /// Asserted on the FILE rather than on the in-memory stack, because that is where it
    /// has to be true: the load path reads the file's history into the live stack, so a
    /// clear that only touched memory would leave the history on disk for the next open.
    #[test]
    fn a_dropped_replace_empties_the_downloaded_history() {
        let temp = tempfile::TempDir::new().expect("temp");
        let native = temp.path().join("download.stalx");
        seed_with_history(
            &native,
            "Pushed",
            &fixture_link("https://server.example", false),
            2,
            1,
        );
        assert_eq!(history_counts(&native), (2, 1), "precondition: history");
        let state = AppState::new().expect("state");

        let kept = temp.path().join("kept.stalx");
        install(
            &state,
            &native,
            &kept,
            LocalEditsPolicy::Discard,
            InheritedUndo::Keep,
        )
        .expect("replace with Keep");
        assert_eq!(
            history_counts(&kept),
            (2, 0),
            "Keep leaves the downloaded undo history in place - what the Unwind needs \
             (a push never carries redo, and neither does an install)"
        );

        let dropped = temp.path().join("dropped.stalx");
        install(
            &state,
            &native,
            &dropped,
            LocalEditsPolicy::Discard,
            InheritedUndo::Drop,
        )
        .expect("replace with Drop");
        assert_eq!(
            history_counts(&dropped),
            (0, 0),
            "Drop empties the history, so no adopt path can inherit it (#194 b3)"
        );
        for path in [&kept, &dropped] {
            let link = link_on_disk(path).expect("linked");
            assert_eq!(link.base_commit_sha.as_deref(), Some("abc123"));
            let sync = crate::core::state::stalx_fixtures::decoded(path)
                .extras
                .local
                .speleodb;
            assert_eq!(
                (sync.unwound_from, sync.inherited_through),
                (None, None),
                "the other machine's chain position and watermark never ride along"
            );
        }
    }

    #[test]
    fn a_refused_download_leaves_the_existing_cache_untouched() {
        let temp = tempfile::TempDir::new().expect("temp");
        let native = temp.path().join("download.stalx");
        std::fs::write(&native, b"{\"format\":\"stalx\",\"version\":2,").expect("truncated");
        let dest = temp.path().join("project.stalx");
        std::fs::write(&dest, b"original cache").expect("seed destination");
        let before = std::fs::read(&dest).expect("read destination");
        let state = AppState::new().expect("state");

        let err = install(
            &state,
            &native,
            &dest,
            LocalEditsPolicy::Discard,
            InheritedUndo::Drop,
        )
        .expect_err("a truncated download must not be adopted");
        assert!(
            err.to_string()
                .contains("the downloaded project file was refused"),
            "{err}"
        );
        assert_eq!(std::fs::read(&dest).expect("read destination"), before);
        let mut remaining: Vec<_> = std::fs::read_dir(temp.path())
            .expect("directory")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        remaining.sort();
        assert_eq!(
            remaining,
            vec![
                std::ffi::OsString::from("download.stalx"),
                std::ffi::OsString::from("project.stalx")
            ],
            "a refused download leaves no staging file behind"
        );
    }

    #[test]
    fn a_clean_copy_is_replaced_without_any_waiver() {
        // The other half: `Protect` is not "always refuse". With nothing un-pushed
        // there is no work to lose, so an ordinary re-pull goes straight through.
        let temp = tempfile::TempDir::new().expect("temp");
        let dest = temp.path().join("project.stalx");
        write_v2(&dest, "Local", Some(&fixture_link("http://x/", false)));
        let state = AppState::new().expect("state");
        let native = server_stalx();

        install(
            &state,
            native.path(),
            &dest,
            LocalEditsPolicy::Protect,
            InheritedUndo::Drop,
        )
        .expect("a clean local copy needs no waiver");
        assert_eq!(name_at(&dest), "Server Copy", "the server copy landed");
    }

    /// A writable display store keeps the local view across replacement.
    /// The download never supplies this machine's preferences.
    #[test]
    fn local_view_toggles_survive_a_download_replace() {
        let temp = tempfile::TempDir::new().expect("temp");
        let dest = temp.path().join("project.stalx");
        write_v2(&dest, "Local", Some(&fixture_link("http://x/", false)));
        set_display(&dest, "showStationNames", "true");
        let native = temp.path().join("download.stalx");
        write_v2(
            &native,
            "Server Copy",
            Some(&fixture_link("http://x/", false)),
        );
        set_display(&native, "showStationNames", "false");
        set_display(&native, "showGrid", "true");
        let state = AppState::new().expect("state");

        install(
            &state,
            &native,
            &dest,
            LocalEditsPolicy::Protect,
            InheritedUndo::Drop,
        )
        .expect("install");
        assert!(
            display_at(&dest).is_empty(),
            "installed .stalx must not embed local.display"
        );
        assert!(state.open_project(dest.clone()).success, "open installed");
        let display = state.load_display_settings().expect("display");
        assert_eq!(
            display.get("showStationNames").map(String::as_str),
            Some("true")
        );
        assert!(
            !display.contains_key("showGrid"),
            "the downloaded file's own view state is not adopted"
        );
        let fresh = temp.path().join("fresh.stalx");
        let fresh_native = temp.path().join("download-fresh.stalx");
        write_v2(
            &fresh_native,
            "Fresh Server Copy",
            Some(&fixture_link("http://x/", false)),
        );
        set_display(&fresh_native, "showGrid", "true");
        install(
            &state,
            &fresh_native,
            &fresh,
            LocalEditsPolicy::Protect,
            InheritedUndo::Drop,
        )
        .expect("install");
        assert!(display_at(&fresh).is_empty());
        for path in [&dest, &fresh] {
            let raw: serde_json::Value =
                serde_json::from_slice(&std::fs::read(path).expect("installed file"))
                    .expect("JSON");
            assert!(raw["local"].get("display").is_none());
        }
        assert!(state.open_project(fresh).success, "open fresh");
        assert!(
            state.load_display_settings().expect("display").is_empty(),
            "a first install has defaults"
        );
    }

    /// [#649] A server `.stalx` a newer Stalagmight wrote (a higher major format
    /// version) never replaces the local copy: this build could not open it.
    #[test]
    fn a_download_from_a_newer_format_never_replaces_the_cache() {
        let temp = tempfile::TempDir::new().expect("temp");
        let source = temp.path().join("download.stalx");
        std::fs::write(
            &source,
            b"{\"format\":\"stalx\",\"version\":3,\"requires\":[],\"end\":true}\n",
        )
        .expect("a newer file");
        let dest = temp.path().join("project.stalx");
        write_v2(&dest, "Local", Some(&fixture_link("http://x/", false)));
        let before = std::fs::read(&dest).expect("destination");
        let state = AppState::new().expect("state");
        let err = install(
            &state,
            &source,
            &dest,
            LocalEditsPolicy::Protect,
            InheritedUndo::Drop,
        )
        .expect_err("newer format refused");
        let SpeleoDbError::NewerSchema(newer) = &err else {
            panic!("wrong refusal: {err:?}");
        };
        assert_eq!(newer.file, "project.stalx");
        assert_eq!(newer.found, 3);
        assert_eq!(newer.supported, 2);
        assert_eq!(std::fs::read(&dest).expect("destination"), before);
        let mut names = std::fs::read_dir(temp.path())
            .expect("directory")
            .map(|entry| entry.expect("entry").file_name())
            .collect::<Vec<_>>();
        names.sort();
        assert_eq!(
            names,
            vec![
                std::ffi::OsString::from("download.stalx"),
                std::ffi::OsString::from("project.stalx")
            ]
        );
    }

    #[test]
    fn the_cache_reader_tells_absent_unreadable_and_read_apart() {
        let temp = tempfile::TempDir::new().expect("temp");
        assert_eq!(
            read_cache_file(&temp.path().join("missing.stalx")),
            CacheFile::Absent
        );
        let junk = temp.path().join("junk.stalx");
        std::fs::write(&junk, b"not a project").expect("junk");
        assert_eq!(read_cache_file(&junk), CacheFile::Unreadable);
        let legacy = temp.path().join("legacy.stalx");
        std::fs::write(&legacy, b"SQLite format 3\0 but nothing after it").expect("legacy");
        assert_eq!(
            read_cache_file(&legacy),
            CacheFile::Unreadable,
            "a legacy copy the frozen reader refuses is unreadable, never clean"
        );
        let linked = temp.path().join("linked.stalx");
        write_v2(&linked, "Linked", Some(&fixture_link("http://x/", true)));
        set_display(&linked, "gridSpacing", "25");
        let CacheFile::Read { link, display, .. } = read_cache_file(&linked) else {
            panic!("a version 2 copy reads");
        };
        let link = link.expect("linked");
        assert!(link.has_unpushed_edits);
        assert_eq!(link.project_id, ID);
        assert_eq!(display.get("gridSpacing").map(String::as_str), Some("25"));
    }

    /// A whole legacy cache copy as 0.6.0 left it: linked and dirty, with two view
    /// toggles in its `display_settings`.
    fn legacy_cache_copy(dir: &Path) -> std::path::PathBuf {
        let path = crate::core::state::stalx_fixtures::legacy_linked_project(
            &dir.join("project.stalx"),
            Some(&fixture_link("http://x/", true)),
        );
        let conn = rusqlite::Connection::open(&path).expect("open the copy");
        conn.execute_batch(
            "INSERT OR REPLACE INTO display_settings (key, value) VALUES ('showJumps', 'false');
             INSERT OR REPLACE INTO display_settings (key, value) VALUES ('gridSpacing', '25');",
        )
        .expect("view toggles");
        path
    }

    #[test]
    fn closed_sqlite_replacement_prefers_stored_views_for_both_project_ids() {
        for incoming_has_view in [false, true] {
            let temp = tempfile::TempDir::new().expect("temp");
            let dest = legacy_cache_copy(temp.path());
            let legacy = crate::persistence::migrate::migrate_path(&dest).expect("migrate");
            let old = DisplayKeys::for_project(legacy.project.id.as_deref(), None);
            let source = server_stalx();
            let header = crate::persistence::stalx_v2::probe_path(source.path()).expect("probe");
            let incoming =
                DisplayKeys::for_project(header.project.expect("project").id.as_deref(), None);
            assert_ne!(old, incoming);
            let state = AppState::new().expect("state");
            state.set_display_dir_for_tests(temp.path().join("store"));
            let view =
                |spacing: &str| BTreeMap::from([("gridSpacing".to_string(), spacing.to_string())]);
            state
                .display_store
                .save(&old, &view("50"))
                .expect("old view");
            if incoming_has_view {
                state
                    .display_store
                    .save(&incoming, &view("75"))
                    .expect("incoming view");
            }
            install(
                &state,
                source.path(),
                &dest,
                LocalEditsPolicy::Discard,
                InheritedUndo::Drop,
            )
            .expect("replace");
            let expected = if incoming_has_view { "75" } else { "50" };
            assert_eq!(state.display_store.load(&incoming), Some(view(expected)));
            assert_eq!(state.display_store.load(&old), Some(view("50")));
        }
    }

    #[test]
    fn a_legacy_cache_copy_reads_as_the_full_open_reads_it() {
        // Review G-speleodb-6: the cheap read answers what the full open answered.
        let temp = tempfile::TempDir::new().expect("temp");
        let path = legacy_cache_copy(temp.path());
        let migrated = crate::persistence::migrate::migrate_path(&path).expect("migrates");
        let CacheFile::Read { link, display, .. } = read_cache_file(&path) else {
            panic!("a legacy copy reads");
        };
        assert_eq!(link, migrated.extras.speleo_link);
        assert!(link.expect("linked").has_unpushed_edits);
        assert_eq!(display, migrated.extras.display_settings);
        assert_eq!(display.get("showJumps").map(String::as_str), Some("false"));
    }

    #[test]
    fn a_legacy_cache_copy_reads_its_link_without_the_full_open() {
        // Review G-speleodb-6: reading a cache copy's link and view toggles ran the
        // whole legacy open (copy, heal, migrate, two solves, verify), so a copy that
        // open refuses lost its toggles and its offline fallback. Here the survey
        // tables are gone, which the full open refuses; the two rows still read.
        // Injection: route the legacy arm back through `migrate_path` and this reads
        // Unreadable.
        let temp = tempfile::TempDir::new().expect("temp");
        let path = legacy_cache_copy(temp.path());
        rusqlite::Connection::open(&path)
            .expect("open the copy")
            .execute_batch("DROP TABLE shots;")
            .expect("break the survey");
        assert!(crate::persistence::migrate::migrate_path(&path).is_err());
        let CacheFile::Read { link, display, .. } = read_cache_file(&path) else {
            panic!("the link and the toggles still read");
        };
        assert_eq!(link.expect("linked").project_id, ID);
        assert_eq!(display.get("gridSpacing").map(String::as_str), Some("25"));
        assert_eq!(display.get("showJumps").map(String::as_str), Some("false"));
    }

    #[cfg(unix)]
    #[test]
    fn replace_guard_capture_refuses_a_symlink_without_following_it() {
        let temp = tempfile::TempDir::new().expect("temp");
        let outside = temp.path().join("outside.stalx");
        write_v2(&outside, "Outside", Some(&fixture_link("https://x", false)));
        let dest = temp.path().join("project.stalx");
        std::os::unix::fs::symlink(&outside, &dest).expect("symlink");
        assert!(matches!(
            ReplaceGuard::capture(ID, &dest),
            Err(SpeleoDbError::WouldDiscardLocalEdits { .. })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn discard_replace_does_not_follow_planted_symlink_at_dest() {
        let temp = tempfile::TempDir::new().expect("temp");
        let outside = temp.path().join("outside.stalx");
        write_v2(&outside, "Outside", Some(&fixture_link("https://x", false)));
        let outside_before = std::fs::read(&outside).expect("outside bytes");
        let outside_id = crate::persistence::stalx_v2::probe_path(&outside)
            .expect("probe")
            .project
            .expect("project")
            .id;

        let dest = temp.path().join("project.stalx");
        std::os::unix::fs::symlink(&outside, &dest).expect("symlink");

        let state = AppState::new().expect("state");
        state.set_display_dir_for_tests(temp.path().join("store"));
        let secret_keys = DisplayKeys::for_project(outside_id.as_deref(), Some(&outside));
        let secret_view = BTreeMap::from([("gridSpacing".to_string(), "999".to_string())]);
        state
            .display_store
            .save(&secret_keys, &secret_view)
            .expect("save outside view");

        assert_eq!(read_cache_file(&dest), CacheFile::Unreadable);
        assert!(state.outgoing_display_for_path(&dest).is_empty());
        assert!(state.outgoing_display(None, &dest).is_empty());

        let source = server_stalx();
        let incoming_id = crate::persistence::stalx_v2::probe_path(source.path())
            .expect("probe source")
            .project
            .expect("project")
            .id;
        install(
            &state,
            source.path(),
            &dest,
            LocalEditsPolicy::Discard,
            InheritedUndo::Drop,
        )
        .expect("discard replaces symlink");

        assert!(
            std::fs::symlink_metadata(&dest)
                .expect("dest meta")
                .is_file(),
            "dest must be replaced by a regular file"
        );
        assert_eq!(
            std::fs::read(&outside).expect("outside untouched"),
            outside_before
        );
        let incoming_keys = DisplayKeys::for_project(incoming_id.as_deref(), Some(&dest));
        assert_eq!(
            state.display_store.load(&incoming_keys),
            None,
            "display preferences from the symlink target must not leak into the new cache"
        );
    }
}
