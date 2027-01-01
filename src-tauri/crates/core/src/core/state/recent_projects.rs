use std::path::{Path, PathBuf};

use crate::core::{CommandResult, ValidationWarning, WarningSeverity};
use crate::models::{GpsBounds, ProjectMetadata};
use crate::persistence::migrate::legacy_header;
use crate::persistence::stalx_v2::{
    self, decode, encode, probe_path_listing, read_capped, read_v2_or_sniff, rename_project,
    write_atomic, DecodeOptions, Fingerprint, Format, Guard, Header, History, Mode, SniffedRead,
    Summary, WriteError, MAX_PROJECT_FILE_BYTES, MAX_V2_FILE_BYTES,
};

use super::legacy_upgrade::{self, UpgradeError};
use super::open_file::{guard_refusal, FileOrigin, LocalSaveError, SavedV2, READ_ONLY_FILE_CODE};
use super::project_io::{generator, same_file};
use super::project_load::decode_error;
use super::speleodb_cache::OpenProjectToken;
use super::AppState;

impl AppState {
    /// Whether a project is currently open, without cloning it.
    pub fn has_open_project(&self) -> bool {
        self.project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
    }

    /// A clone of the open project (the station-graph survey), for the
    /// callers that compute on it outside the lock (exports, the IPC).
    pub fn get_project_state(&self) -> Option<crate::models::survey::Project> {
        self.project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// `get_project_state`'s IPC payload (the TS `ProjectState`): the wire
    /// project, per-slot raw stations, stats and frozen shots, from the raw
    /// layout memoised for this revision.
    pub fn project_state_wire(&self) -> Option<crate::models::survey::wire::ProjectStateWire> {
        let include_reference_legs = self.get_config().gas.include_reference_legs;
        let guard = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let project = guard.as_ref()?;
        let raw = self.raw_positions_of(project);
        let aligned = self.closure_alignment_of(project, &raw);
        let frozen = self.frozen_shots_of(project, &aligned);
        let penetration = self.penetration_distance_of(project, include_reference_legs);
        Some(project.project_state_wire_cached(&raw, &aligned, (*frozen).clone(), penetration))
    }

    /// `get_project_state_binary`'s IPC payload: the open project's state,
    /// stats, frozen shots and validation warnings packed directly from the
    /// open `Project` and its memoised raw layout in one snapshot (no
    /// `ProjectWire` shot clones, no intermediate `Vec<Station>`, and msgpack
    /// encoding runs after the project lock is released). Returns `Ok(None)`
    /// when no project is open.
    pub fn project_state_binary(&self) -> anyhow::Result<Option<Vec<u8>>> {
        // Read config before locking `self.project` (strict lock ordering).
        let config = self.get_config();
        let include_reference_legs = config.gas.include_reference_legs;
        let config_key = super::app_state::adjusted_config_hash(&config.closure_adjustment);
        let envelope = {
            let guard = self
                .project
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let Some(project) = guard.as_ref() else {
                return Ok(None);
            };
            let raw = self.raw_positions_of(project);
            let aligned = self.closure_alignment_of(project, &raw);
            let frozen = self.frozen_shots_of(project, &aligned);
            let penetration = self.penetration_distance_of(project, include_reference_legs);
            let warnings =
                self.slot_warnings_with_raw_and_aligned(project, &raw, &aligned, config_key);
            crate::core::load_binary::pack_from_project_precomputed(
                project,
                &raw,
                &aligned,
                (*frozen).clone(),
                penetration,
                warnings,
                0,
                crate::core::loading::DisplaySettings::default(),
                false,
            )
        };
        crate::core::load_binary::encode_envelope(&envelope).map(Some)
    }

    /// Get recent projects list.
    ///
    /// Hot path on every navigation to the global view, so it never decodes
    /// a survey body: a version 2 file is read through its header
    /// (`stalx_v2::probe_path_listing`: the `summary` cache, `project` and `speleodb`
    /// from the first bytes, plan 6.1/10.4), a legacy SQLite file through
    /// [`legacy_header`] (aggregate queries on a read-only connection, F13).
    /// Only a version 2 file without a usable header (a third-party writer
    /// that left out `summary`) is decoded in full. An entry whose header
    /// cannot be read is skipped, as before.
    pub fn get_recent_projects(&self) -> Vec<ProjectMetadata> {
        let recent = match self.recent_projects.lock() {
            Ok(r) => r.clone(),
            Err(_) => return Vec::new(),
        };

        recent
            .iter()
            .filter_map(|path| match recent_metadata(path) {
                Ok(m) => Some(m),
                Err(e) => {
                    tracing::debug!(
                        path = ?path,
                        error = %e,
                        "Failed to read recent project metadata; skipping"
                    );
                    None
                }
            })
            .collect()
    }

    /// Remove a project from the recent projects list
    pub fn remove_from_recent_projects(&self, path: PathBuf) -> CommandResult {
        let Ok(mut recent) = self.recent_projects.lock() else {
            return CommandResult::failure("Failed to lock recent projects".to_string());
        };

        let mut updated = recent.clone();
        updated.retain(|p| p != &path);
        if updated.len() == recent.len() {
            return CommandResult::success();
        }

        // Publish neither in-memory list until persistence succeeds. Otherwise a
        // failed conversion cleanup makes its manual retry a false successful no-op.
        let Ok(mut config) = self.config.lock() else {
            return CommandResult::failure("Failed to lock config".into());
        };
        let previous = std::mem::replace(&mut config.general.recent_projects, updated.clone());
        if let Err(error) = config.save() {
            config.general.recent_projects = previous;
            return CommandResult::failure(format!("Failed to save config: {error}"));
        }
        *recent = updated;

        tracing::info!(path = ?path, "Removed project from recent list");
        CommandResult::success()
    }

    /// Permanently delete a project from disk and drop it from the recent list.
    ///
    /// The destructive counterpart to
    /// [`remove_from_recent_projects`](Self::remove_from_recent_projects), which
    /// only forgets the entry. The project's `.stalx` is handed to the OS's own
    /// delete via [`send_to_trash`]: on macOS it lands in the Trash, on Linux in
    /// the freedesktop trash where one exists. The app keeps no undo trail of its
    /// own - recovery, if any, is whatever the OS provides. A same-stem `.tml`
    /// next to the project is never touched: it is an unrelated file as far as
    /// this app is concerned.
    ///
    /// A path whose FINAL component is a symlink deletes THE LINK, and only the
    /// link: the OS delete never follows that last hop, and neither does this
    /// function's notion of identity. The session is torn down, and recents pruned,
    /// only for that exact path - never for the project the link pointed at, which
    /// is still on disk, still openable, and was never named. A symlink in a PARENT
    /// directory is a different thing entirely: the final component is then a real
    /// file, the delete really does destroy it, and referent identity
    /// ([`same_file`](super::project_io::same_file)) applies as usual. The stat that
    /// distinguishes the two is the first thing the body does.
    ///
    /// Tolerant of a file that is already gone (it still drops the entry from
    /// recents). If the deleted project is the one currently open in memory, the
    /// whole session is torn down through
    /// [`close_open_project_locked`](Self::close_open_project_locked) BEFORE the
    /// file is handed to the OS - see the call site for why the full teardown (and
    /// not just clearing `self.project`), why it has to happen first, and why the
    /// check and the teardown share one lock acquisition.
    ///
    /// A teardown that happened is reported back as
    /// [`CommandResult::session_closed`], on the failure return as well as the
    /// success one, because the frontend can predict it from neither `success` nor
    /// the path it asked to delete.
    ///
    /// A SpeleoDB write lock this session holds on the deleted project is handed back
    /// to the server as well - the delete is treated as an explicit abandon, so the
    /// un-pushed-edits veto does not apply. See the two call sites below for why the
    /// snapshot and the network release are split across the `project` guard, and why
    /// the release is sequenced last.
    ///
    /// The `.stalx` is trashed before recents are touched: if *that* fails the
    /// call returns a failure with recents untouched, so the entry stays
    /// re-openable. Once it succeeds the project is gone, so a later problem -
    /// the recents persist failing - is reported as a non-fatal
    /// [`CommandResult::warnings`] entry while the call still returns success and
    /// drops the recents entry. Returning a failure after the file is already
    /// trashed would strand a "File not found" zombie row in the UI.
    pub fn delete_project(&self, path: PathBuf) -> CommandResult {
        self.delete_project_as(path, None)
    }

    /// [`Self::delete_project`], handing a regular file to the trash under
    /// `trash_name` (a bare file name) instead of its own - see [`trash_under_name`].
    /// Everything else is identical: the identity decisions, the teardown and the
    /// recents prune all use `path`, made while the file is still there under it.
    pub(super) fn delete_project_as(
        &self,
        path: PathBuf,
        trash_name: Option<&str>,
    ) -> CommandResult {
        self.delete_project_impl(path, trash_name, IfOpen::CloseIt)
            .unwrap_or_else(|| {
                // Unreachable: `IfOpen::CloseIt` never declines to delete.
                CommandResult::failure("The project is open. Nothing was deleted.".to_owned())
            })
    }

    /// [`Self::delete_project_as`] for a file that must NOT be the open project: a
    /// removal of a cached SpeleoDB copy that is not open (Home's removal, the
    /// purge, sign-out's Discard). `None`, with nothing done at all, when `path` is
    /// the open project after all. The question is asked under the same `project`
    /// lock acquisition as the teardown would be, so a copy opened after the
    /// caller's own check is refused here instead of being closed and trashed.
    pub(super) fn delete_project_unless_open(
        &self,
        path: PathBuf,
        trash_name: Option<&str>,
    ) -> Option<CommandResult> {
        self.delete_project_impl(path, trash_name, IfOpen::Refuse)
    }

    /// [`Self::delete_project_as`] for the open project's own discard, agreed to
    /// over exactly `consent`. `None`, with nothing done at all, when `path` is not
    /// the open project any more or it changed since (#840 S7). Asked under the
    /// `project` acquisition the teardown uses, so nothing lands in between.
    pub(super) fn delete_open_project_if_unchanged(
        &self,
        path: PathBuf,
        trash_name: Option<&str>,
        consent: OpenProjectToken,
    ) -> Option<CommandResult> {
        self.delete_project_impl(path, trash_name, IfOpen::CloseIfUnchanged(consent))
    }

    /// The body of the deletes above. `None`, with nothing done, when `if_open`
    /// refuses: `path` is the open project under [`IfOpen::Refuse`], or is not
    /// the project [`IfOpen::CloseIfUnchanged`] was agreed to over.
    fn delete_project_impl(
        &self,
        path: PathBuf,
        trash_name: Option<&str>,
        if_open: IfOpen,
    ) -> Option<CommandResult> {
        // Does the FINAL component of `path` name a symlink? That one question decides
        // which notion of identity everything below uses, so it is answered once, up
        // front, while the file is still there to be stat'd.
        //
        // `symlink_metadata` is precisely the right stat: it resolves symlinks in the
        // PARENT directories but NOT the last component. That asymmetry is the whole
        // point, because it mirrors exactly what the removal below destroys:
        //
        // - `<dir>/link.stalx` -> `<real>/project.stalx`. The final component is the
        //   link, and the removal acts on that directory ENTRY rather than on what it
        //   points at: `fs::remove_file` (the trash fallback, and the deterministic path
        //   under `cfg(test)`) unlinks the LINK; `trash::delete` is believed to behave
        //   the same for a symlink, but no test config can reach that real arm BY
        //   DESIGN (see the `send_to_trash` doc comment below), so it is unverified
        //   from tests. The referent survives either way, so referent identity here
        //   would report a destruction that did not happen.
        // - `<linkdir>/project.stalx` where `linkdir` -> `<realdir>`. The final
        //   component is an ordinary file and the removal really does destroy
        //   `<realdir>/project.stalx`, so referent identity is not just safe but
        //   REQUIRED: this is only a second spelling of that file's path, and the
        //   Windows delete depends on recognizing it (see the teardown comment below).
        //
        // A path with nothing on it at all - which this function tolerates - reports no
        // symlink, and that is the consistent answer rather than an arbitrary fallback:
        // with the file gone `same_file` can canonicalize neither side and degrades to
        // the same plain path comparison the symlink branch performs, so both notions of
        // identity already agree there.
        //
        // The RESULT is kept, not just the boolean, because this one stat is also the
        // answer to "is there anything here to remove?" further down, and those are two
        // different questions when the stat FAILS. `is_ok_and` and `Path::exists` both
        // flatten a failure into `false`, which reads an access denial - the file is
        // there, we simply may not look at it (a lost macOS folder permission, a parent
        // directory whose `+x` went away) - as "already gone". Everything downstream
        // then behaved as though the delete had succeeded: the trash was skipped, the
        // recents row was pruned, and an open managed project had its captured server
        // lock handed back under the EXPLICIT-ABANDON policy, which exists precisely
        // because destroying the `.stalx` forfeits its un-pushed edits. Nothing had
        // been destroyed, so those edits - and the file - were still there, now behind
        // a released mutex any other diver could take.
        let entry = std::fs::symlink_metadata(&path);
        let deleting_the_symlink_itself = entry
            .as_ref()
            .is_ok_and(|meta| meta.file_type().is_symlink());

        // Only a definitive "there is nothing here" may be tolerated as absence.
        // Anything else is refused BEFORE a single thing is torn down or released -
        // the session stays open, the lock stays held, recents keeps its row, and the
        // user gets the access error to act on.
        if let Err(e) = &entry {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(
                    path = ?path,
                    error = %e,
                    purpose = "delete a project",
                    "Refusing to delete: cannot determine whether the file is there"
                );
                return Some(CommandResult::failure(format!(
                    "Failed to delete {}: {e}",
                    path.display()
                )));
            }
        }

        // "Does `candidate` name the file this delete is about to destroy?" - the single
        // predicate behind BOTH the open-project teardown and the recents prune, so the
        // two can never disagree about what was deleted.
        //
        // For a symlink the answer is EXACT-PATH identity, because the link is all we
        // remove. Applying referent identity there was destructive-by-report: deleting
        // `<dir>/link.stalx` removed only the link, yet tore down a session opened
        // through `<real>/project.stalx` and pruned THAT project's recents row - so the
        // user lost their open session and their way back to a project whose `.stalx`
        // was still sitting on disk, and the call reported success. The delete dialog
        // promises to remove the file at the path the user named: nothing else is
        // destroyed, and nothing else is treated as destroyed. The teardown still fires
        // when the open project was opened THROUGH the link, so we also never leave a
        // live session whose `file_path` is a link we just removed.
        //
        // Everything else keeps referent identity - see the two comments below for what
        // each of the callers needs it for.
        let names_the_deleted_file = |candidate: &Path| {
            if deleting_the_symlink_itself {
                candidate == path.as_path()
            } else {
                same_file(candidate, &path)
            }
        };

        // Deleting the file backing the OPEN project tears the whole session down
        // first. The station-graph core keeps no handle on the file (0.6.0's live
        // SQLite handle, whose Windows open lacked `FILE_SHARE_DELETE`, made the
        // trash fail with "Access is denied" until it was closed), but a session
        // left open over a deleted file would let the next save or autosave write
        // it back, and its local-only durable saves would fail against a file that
        // is gone.
        //
        // It has to be the FULL teardown, not just `*self.project.lock() = None`:
        // that left the entire undo/redo stack in place so an undo could replay
        // against the deleted project. The teardown also resets the file state
        // (the guard fingerprint, the SpeleoDB link and local state), drops the
        // derived-view cache, and resets the read-only edit gate so it cannot leak
        // into the next open.
        //
        // ONE acquisition of the `project` lock covers BOTH the identity check and
        // the teardown, and that is load-bearing rather than tidiness. Reading the
        // open path through `open_project_path` (which RELEASES the lock) and only
        // then calling `close_project` (which re-acquires it) is a TOCTOU: a load
        // that finished installing project B in the gap made the close tear down
        // B's file state and undo stack while this call went on to delete A's
        // file. The other half of the atom lives in the installers (round 5):
        // every path that installs a project WITH a file path - `open_project`,
        // `do_load_project_full`, `create_project_full` - commits the slot, the
        // gates, the file state, the undo stack AND the recents row under
        // one unbroken acquisition of this same lock, so holding it here orders
        // this delete strictly before that whole finalization or strictly after
        // it. Before: we see the pre-load world, match nothing of the loader's,
        // and the load lands intact. After: the teardown finds every handle
        // installed and drops them all. When the slot commit sat in its OWN
        // span, a delete of the very path being loaded landed in between -
        // matching the freshly-installed project, tearing down the half-built
        // session, and leaving the loader to install handles into an empty
        // world and report success. (`create_project` commits a project with no
        // `file_path`, which this check can never match.) `close_project` would
        // self-deadlock under the guard, so this goes through
        // `close_open_project_locked` - the same teardown with the guard passed
        // in. (`replace_cache_for_session` uses the same one-acquisition shape.)
        //
        // The cost of closing first: if the trash below fails for an unrelated
        // reason (no write access to the parent directory), the project is now
        // closed and its undo history dropped even though the file survives.
        // Recents is untouched in that branch, so the user reopens it from there.
        // That branch is exactly why the verdict is REPORTED to the frontend
        // (`with_session_closed` on both returns): the teardown has happened there
        // and `success` is false, so a frontend that keyed the close off `success`
        // kept rendering a phantom project with no backend behind it.
        //
        // Matched on file identity, not `==`, for the same reason
        // `replace_cache_for_session` does: `same_file`'s canonicalization resolves
        // `.`/`..`, symlinked parent directories and (on Windows) case/short-name
        // differences, so a second spelling of the open project's path still tears
        // the session down. A plain comparison was survivable while this check only
        // kept an autosave from resurrecting the file, but the Windows delete now
        // DEPENDS on it firing - miss it and the trash fails with "Access is
        // denied". When neither side canonicalizes (the file is already gone, which
        // this function tolerates) `same_file` falls back to comparing the paths.
        // It canonicalizes under the lock, i.e. two `stat`-class syscalls inside
        // the critical section; that is the price of the atomicity above, and it is
        // bounded work on a path we are about to delete anyway. (Deleting a symlink
        // ITSELF is the one case that does not get referent identity - the removal
        // leaves the referent alive, so tearing down a session opened through it
        // would be a teardown for nothing. See `names_the_deleted_file` above.)
        let mut cleared_claim = None;
        let mut plans = None;
        let (session_closed, held_lock) = {
            let mut open = self
                .project
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            // A never-saved project has no `file_path` and so can never be the file
            // being deleted - same predicate `open_project_path` encodes.
            let deleting_open_project = open
                .as_ref()
                .and_then(|p| p.file_path.as_deref())
                .is_some_and(names_the_deleted_file);
            if deleting_open_project && if_open == IfOpen::Refuse {
                // The caller removes only a project that is NOT open, and it is
                // now: refuse with nothing torn down, deleted or released. Asked
                // here, under the same acquisition the teardown would use, so a
                // project opened after the caller's own check cannot slip past it.
                tracing::info!(
                    path = ?path,
                    purpose = "never close and delete a project opened since the check",
                    "Refusing to delete: the file is the open project"
                );
                return None;
            }
            if let IfOpen::CloseIfUnchanged(consent) = if_open {
                if !deleting_open_project || !self.open_project_token_holds_locked(consent) {
                    tracing::info!(
                        path = ?path,
                        purpose = "a discard covers only what the user was asked about (#840 S7)",
                        "Refusing to delete: the open project changed since the user agreed"
                    );
                    return None;
                }
            }
            let mut held_lock = None;
            if let Some(project) = open.as_ref().filter(|_| deleting_open_project) {
                let (is_legacy_origin, parity) = self.with_file(|file| {
                    (
                        file.origin == FileOrigin::Legacy,
                        file.legacy_parity.clone(),
                    )
                });
                plans = match super::dive_plan::upgrade_dive_plan_anchors_from_baseline(
                    &path,
                    project,
                    is_legacy_origin,
                    parity.as_ref(),
                ) {
                    Ok(plans) => plans,
                    Err(error) => {
                        tracing::warn!(
                            %error,
                            path = ?path,
                            "Could not upgrade dive plans before deleting open legacy project; proceeding"
                        );
                        None
                    }
                };
                // Snapshot what releasing a held SpeleoDB write lock needs, HERE,
                // while the file state still holds the link. Three constraints pin
                // this shape:
                //
                // - It must precede the teardown. The snapshot reads the
                //   SpeleoDB link from the open project's file state, and
                //   `close_open_project_locked` resets it, so a release attempted
                //   afterwards finds no link, gets `NoRemoteProject`, and silently
                //   does nothing. That was the bug (on the database handle then):
                //   the `.stalx` and its link row were destroyed and the frontend
                //   cleared its link state, while the SERVER mutex stayed held and
                //   blocked every other diver until it timed out.
                //   `close_project_impl` gets this right by releasing before it
                //   issues `Command::CloseProject`; this path bypasses that command
                //   entirely, so it has to do the same thing for itself.
                // - The NETWORK half must not happen under this guard - see the
                //   release below. What makes splitting the two halves possible is
                //   that the snapshot is deliberately local-only: one `speleo_link`
                //   read plus the session and config locks, no network at all (see
                //   `speleodb_held_lock_release_params`). Bounded work, and the same
                //   read every close already performs.
                // - It is the ABANDON snapshot, not the silent one. Destroying the
                //   file forfeits any un-pushed edits by the user's own instruction,
                //   so the veto that protects them on close / quit / switch has
                //   nothing left to protect here and would only strand the server
                //   lock. Same reasoning as `speleodb_unlink`, which likewise drops
                //   the local link and so could never release from this project
                //   again.
                held_lock = self.speleodb_abandon_lock_release_params();
                // End OUR claim now, while the identity decision above is still
                // atomic under this guard. After the guard drops, a successor Start
                // Editing on the SAME remote project can mint a claim of its own in
                // this slot (a same-account re-acquire is a server-side no-op), and
                // the deferred release must be able to read "a claim exists" as
                // "the successor's, stand down" - see
                // `speleodb_release_unless_reclaimed`. Clearing here is also what
                // the old post-release clear did, just moved to where it cannot be
                // confused with someone else's record (F8).
                // Kept, not dropped: nothing has been destroyed yet, and the
                // trash below can still fail. A claim cleared over a file that
                // survived is a mutex left held with no local pointer to it -
                // the session is closed, so the refresh's catch-alls never see it,
                // and the no-project janitor has nothing to retry. See the
                // trash-failure return, which puts it back.
                cleared_claim = held_lock
                    .as_ref()
                    .and_then(|p| self.speleodb_forget_lock_acquired_for(&p.project_id));
                tracing::info!(
                    path = ?path,
                    purpose = "close the session before deleting the file",
                    "Closing the open project because its .stalx is being deleted"
                );
                self.close_open_project_locked(&mut open);
            }
            (deleting_open_project, held_lock)
        };

        // Which recents entries name the file we are about to trash - decided BEFORE
        // it is trashed, because the answer becomes unobtainable afterwards.
        //
        // The prune has to ask the same identity question the open-project check
        // above did, and it asks it through the same predicate. A delete spelled with
        // a `..` segment, through a symlinked parent directory, or (on Windows) in a
        // different case is still a delete of that row's project, and a `!=` on raw
        // paths trashed the file and left the row behind - the "File not found"
        // zombie this function's doc promises to avoid, and an unusually sticky one,
        // since the row's own file no longer exists for a second delete to remove.
        // But `same_file` CANONICALIZES, and canonicalization fails on a path whose
        // file is gone: run it after the trash and both sides fall back to a plain
        // comparison, i.e. back to the `!=` bug. So the identity comparison happens
        // while the file is still there, and the prune below only has to match the
        // paths it produced.
        //
        // Matching on file identity rather than spelling is also what keeps this from
        // over-pruning: two different projects can never canonicalize to one path. An
        // entry whose own file is missing still matches by exact spelling, through
        // `same_file`'s own fallback. (What that fallback cannot do is match a
        // DIFFERENT spelling of an ALREADY-missing file - there is nothing left to
        // canonicalize on either side - but that entry is re-openable-then-deletable
        // and "Remove from recent" still clears it.)
        //
        // Deleting a symlink ITSELF prunes only rows naming that exact path, because
        // that is the only file being destroyed: the referent's own row must survive,
        // or "delete this link" would silently cost the user their way back to a
        // project that is still on disk.
        let doomed: Vec<PathBuf> = self
            .recent_projects
            .lock()
            .map(|recent| {
                recent
                    .iter()
                    .filter(|entry| names_the_deleted_file(entry.as_path()))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();

        // Hand the primary `.stalx` to the OS trash FIRST. If this fails, nothing
        // on disk has changed yet, so abort cleanly - recents stay untouched and
        // the caller can retry. (Tolerant of a file that's already gone.)
        //
        // The stat taken at the top is what decides this, and it is the only thing
        // allowed to: `Path::exists` FOLLOWS symlinks, so it answers `false` for a
        // DANGLING link (the row would leave recents while the broken link stayed on
        // disk) AND for a file it merely cannot reach (see the top of this function
        // for what that cost). `symlink_metadata` answered both questions honestly
        // there, an unreadable path has already been refused, so what is left here is
        // exactly "there is an entry" versus "there is provably nothing".
        if let Ok(meta) = &entry {
            // Only a regular file is renamed: a symlink's own name is what it is.
            let rename_to = trash_name.filter(|_| meta.file_type().is_file());
            if let Err(e) = trash_under_name(&path, rename_to, send_to_trash) {
                // Nothing was destroyed, so the lock is still ours and still
                // guarding a project that is still there. Put the claim back -
                // without it the mutex has no local pointer at all: this call
                // closed the session, so the refresh's catch-alls will never run
                // over it, and the deferred release below is not reached from
                // here either.
                self.speleodb_restore_lock_claim(cleared_claim);
                let mut message = format!("Failed to delete {}: {e}", path.display());
                if let Some(plans) = plans {
                    if let Err(error) = plans.rollback() {
                        message = format!("{message}. Could not restore the dive plans. {error:#}");
                    }
                }
                return Some(CommandResult::failure(message).with_session_closed(session_closed));
            }
        }

        drop(plans);
        // From here on the project IS deleted as far as the user is concerned, so
        // the rest is best-effort and MUST still drop the recents entry - otherwise
        // a later failure (the config persist) would strand a "File not found"
        // zombie row, because the frontend skips its refresh on `!success`.
        // Collect non-fatal problems as warnings and still report overall success
        // so the UI prunes the deleted project from its list.
        let mut warnings: Vec<ValidationWarning> = Vec::new();

        // Drop it from the recent list, matching the entries identified as the same
        // file above rather than re-testing the (now deleted) path. Best-effort: a
        // project that was never in recents (or already removed) leaves `doomed`
        // empty and should still delete cleanly.
        if let Ok(mut recent) = self.recent_projects.lock() {
            let before = recent.len();
            recent.retain(|p| !doomed.contains(p));
            if recent.len() != before {
                if let Ok(mut config) = self.config.lock() {
                    config.general.recent_projects.clone_from(&recent);
                    if let Err(e) = config.save() {
                        // The `.stalx` is already trashed and the in-memory recents
                        // are pruned; a failed persist must NOT report the whole
                        // delete as a failure (that strands the zombie row). Warn.
                        tracing::warn!("Failed to save config after deleting project: {}", e);
                        warnings.push(ValidationWarning {
                            code: "delete_project_persist_failed".to_string(),
                            message: format!("Project deleted, but the recent-projects list could not be saved: {e}"),
                            severity: WarningSeverity::Warning,
                            parts: None,
                        });
                    }
                }
            }
        }

        // Everything local is settled, so now hand back the server lock snapshotted
        // above. LAST, for two reasons:
        //
        // - AFTER the trash, so the release only happens if the abandon that licenses
        //   it actually did. The early return on a failed trash therefore skips this,
        //   which is the wanted behaviour: the file, its recents entry and its lock
        //   are all still the user's to come back to (only the session was torn
        //   down). Releasing FIRST and then failing to remove the file would hand the
        //   project's mutex back while un-pushed edits survive locally on a file the
        //   user still has - exactly the "work stranded behind a freed lock" outcome
        //   the silent-release veto exists to prevent, arrived at by a different
        //   route.
        // - AFTER the recents prune, because this is the only unbounded step in the
        //   function: an HTTP round trip to a server that may be slow or gone. Doing
        //   the local work first means a process killed mid-release still leaves a
        //   consistent recents list rather than a zombie row.
        //
        // Best-effort, like every other release: the `.stalx` is already trashed, so
        // a failure here cannot un-delete it and must not fail the call. It is
        // surfaced as a warning rather than only logged because the local end of that
        // lock no longer exists - nothing will retry it from this project, and the
        // user's only remaining route to the stranded mutex is the held-lock prompt.
        if let Some(params) = held_lock {
            if let Err(e) = self.speleodb_release_captured_lock(&params) {
                tracing::warn!(
                    error = %e,
                    purpose = "surrender the write lock of a project being deleted",
                    "speleodb: could not release the deleted project's lock"
                );
                warnings.push(ValidationWarning {
                    code: "delete_project_lock_release_failed".to_string(),
                    // The cause in plain words, never the raw diagnostic (the
                    // log line above has it).
                    message: format!(
                        "Project deleted, but its SpeleoDB write lock could not be released: {}. \
                         Other divers stay locked out until it is released; you can release it \
                         from the held-lock prompt or on the SpeleoDB website.",
                        e.user_reason()
                    ),
                    severity: WarningSeverity::Warning,
                    parts: None,
                });
            }
        }

        tracing::info!(path = ?path, "Deleted project");
        Some(
            CommandResult::success()
                .with_warnings(warnings)
                .with_session_closed(session_closed),
        )
    }

    /// Rename a project's display name on disk by path, without requiring it to
    /// be the open project (the recent-projects metadata panel).
    ///
    /// - A CLOSED version 2 file is rewritten with `project.name` and
    ///   `summary.name` replaced and every other member copied verbatim
    ///   (`stalx_v2::rename_project`, plan 6.5), guarded against a change
    ///   between the read and the rename. A file that requires a feature this
    ///   build does not know, or a newer format, is refused untouched.
    /// - A CLOSED legacy SQLite file is upgraded first, exactly as its first
    ///   save would (the conversion, the original copied into the backups
    ///   folder with its sidecars moved beside it), and written as version 2
    ///   with the new name (plan 6.5, R2 H4).
    /// - The OPEN project (any spelling of its path) is renamed in memory and,
    ///   when its file is a version 2 file this session read or wrote, on disk
    ///   at once the same way, so the rename is durable without saving the
    ///   session's other unsaved edits (0.6.0 wrote the name into the open
    ///   database). A legacy or never-saved open project keeps the name in
    ///   memory for its first save. Gated like every survey-content edit
    ///   (#191): the name is pushed to SpeleoDB. No undo entry, as before.
    pub fn set_project_name_for_path(&self, path: PathBuf, name: String) -> CommandResult {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return CommandResult::failure("Project name cannot be empty".to_string());
        }
        let opened = self
            .open_file_path()
            .is_some_and(|open| same_file(&open, &path));
        let result = if opened {
            self.rename_open_project(&path, trimmed)
        } else {
            self.rename_closed_project(&path, trimmed)
        };
        if result.success {
            tracing::info!(path = ?path, open = opened, "Renamed project");
        }
        result
    }

    /// The open project's half of [`Self::set_project_name_for_path`].
    fn rename_open_project(&self, path: &Path, name: &str) -> CommandResult {
        // Read-only edit gate (#191, D-B6): the open project's name is remote
        // content, so a rename of a locked remote project is a real edit. A
        // closed remote file is not gated (deferred to the issue that owns
        // closed-file remote state).
        let _permit = match self.begin_edit("Rename project") {
            Ok(permit) => permit,
            Err(refused) => return refused,
        };
        {
            let mut proj = self
                .project
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let Some(project) = proj.as_mut() else {
                return CommandResult::failure("No project open".to_string());
            };
            let Some(open_path) = project
                .file_path
                .clone()
                .filter(|open| same_file(open, path))
            else {
                // Closed (or switched) since the check: nothing of ours to rename.
                return CommandResult::failure(
                    "The project changed while renaming it; try again".to_string(),
                );
            };
            if project.name == name {
                return CommandResult::success().with_no_change();
            }
            let _io_guard = self
                .file_io_lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let rename_target = {
                let mut file = self
                    .file
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if file.extras.read_only.is_some() {
                    return CommandResult::failure(format!(
                        "{READ_ONLY_FILE_CODE}: this project was made with a newer Stalagmight; \
                         it is open read-only and cannot be renamed"
                    ));
                }
                match (file.origin, file.fingerprint.clone()) {
                    (FileOrigin::V2, Some(expected)) => {
                        let saved = file.saved_for(&expected);
                        Some((expected, saved))
                    }
                    // A legacy file is upgraded by its first save, and a project
                    // never saved has nothing on disk: the name rides that save.
                    _ => {
                        file.mark_dirty();
                        None
                    }
                }
            };
            if let Some((expected, saved)) = rename_target {
                let cached = match saved {
                    Some(saved) => match saved.into_indexed() {
                        Ok(cached) => cached,
                        Err(e) => {
                            return CommandResult::failure(format!("Failed to rename project: {e}"))
                        }
                    },
                    None => {
                        let original = match super::open_file::read_unchanged(&open_path, &expected)
                        {
                            Ok(bytes) => bytes,
                            Err(e) => return rename_local_save_failure(&e),
                        };
                        match stalx_v2::CachedV2::parse(std::sync::Arc::from(original)) {
                            Ok(cached) => cached,
                            Err(e) => {
                                return CommandResult::failure(format!(
                                    "Failed to rename project: {e}"
                                ))
                            }
                        }
                    }
                };
                let private = super::project_io::is_under_cache_root(&open_path);
                if private {
                    if let Some(parent) = open_path.parent().filter(|p| !p.as_os_str().is_empty()) {
                        if let Err(e) = super::project_io::create_private_parent_dir(parent) {
                            return CommandResult::failure(format!(
                                "Failed to rename project: {e}"
                            ));
                        }
                    }
                }
                let renamed = if private {
                    cached.rename_atomic_private(&open_path, name, Guard::Expect(&expected))
                } else {
                    cached.rename_atomic(&open_path, name, Guard::Expect(&expected))
                };
                match renamed {
                    Ok((fingerprint, next_cached)) => {
                        let mut file = self
                            .file
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        file.saved_bytes =
                            Some((fingerprint.clone(), SavedV2::Indexed(next_cached)));
                        file.fingerprint = Some(fingerprint);
                    }
                    Err(stalx_v2::CachedWriteError::Encode(e)) => {
                        return CommandResult::failure(format!("Failed to rename project: {e}"))
                    }
                    Err(stalx_v2::CachedWriteError::Write(e)) => return rename_write_failure(&e),
                }
            }
            name.clone_into(&mut project.name);
            self.bump_metadata_revision();
        }
        // Dirty-bit flip (#191, D-B16): the gated open project was mutated.
        // Set-only; no-op for local-only (no SpeleoDB link).
        self.mark_remote_forward_edit();
        CommandResult::success()
    }

    /// The closed file's half of [`Self::set_project_name_for_path`].
    fn rename_closed_project(&self, path: &Path, name: &str) -> CommandResult {
        let resolved = if std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
        {
            match path.canonicalize() {
                Ok(resolved) => resolved,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return rename_local_save_failure(&LocalSaveError::Missing(format!(
                        "{} was moved or deleted by another program",
                        path.display()
                    )));
                }
                Err(e) => return CommandResult::failure(format!("Failed to open project: {e}")),
            }
        } else {
            path.to_path_buf()
        };
        let path = resolved.as_path();
        // The sniffer applies the tighter v2 limit before buffering the body.
        let read = match read_v2_or_sniff(path, MAX_PROJECT_FILE_BYTES) {
            Ok(read) => read,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return rename_local_save_failure(&LocalSaveError::Missing(format!(
                    "{} was moved or deleted by another program",
                    path.display()
                )));
            }
            Err(e) => return CommandResult::failure(format!("Failed to open project: {e}")),
        };
        match read {
            SniffedRead::V2 { bytes, modified } => {
                let fingerprint = Fingerprint::of(&bytes, modified);
                let mut extras = match decode(&bytes, &DecodeOptions::default()) {
                    Ok(decoded) if decoded.read_only().is_none() => decoded.extras,
                    Ok(_) => {
                        return CommandResult::failure(format!(
                            "{READ_ONLY_FILE_CODE}: this project is read-only and cannot be renamed"
                        ));
                    }
                    Err(e) => return CommandResult::failure(decode_error(path, &e).message),
                };
                let renamed = rename_project(&bytes, name).and_then(|renamed| {
                    let drop_ambiguous_history = extras.local.speleodb.unwound_from.is_some()
                        && extras.local.speleodb.inherited_through.is_none();
                    if stamp_linked_rename(&mut extras) {
                        extras.local.keep_legacy_display = true;
                        if super::speleodb_base_survey::holds_base_survey(
                            &renamed,
                            &extras.local.speleodb,
                        ) {
                            extras.local.speleodb.unpushed_edits = false;
                        }
                        if drop_ambiguous_history {
                            extras.history = History::default();
                            stalx_v2::rewrite_local(&renamed, &extras)
                        } else {
                            stalx_v2::rewrite_local_keeping_history(&renamed, &extras)
                        }
                    } else {
                        Ok(renamed)
                    }
                });
                let renamed = match renamed {
                    Ok(renamed) => renamed,
                    Err(e) => {
                        return CommandResult::failure(format!("Failed to rename project: {e}"))
                    }
                };
                self.while_closed(path, || {
                    let private = super::project_io::is_under_cache_root(path);
                    if private {
                        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                            if let Err(e) = super::project_io::create_private_parent_dir(parent) {
                                return CommandResult::failure(format!(
                                    "Failed to rename project: {e}"
                                ));
                            }
                        }
                    }
                    let write = if private {
                        stalx_v2::write_atomic_private
                    } else {
                        write_atomic
                    };
                    match write(path, &renamed, Guard::Expect(&fingerprint)) {
                        Ok(_) => CommandResult::success().with_no_change(),
                        Err(e) => rename_write_failure(&e),
                    }
                })
            }
            SniffedRead::Legacy => self.upgrade_and_rename(path, name),
            SniffedRead::InvalidVersion { found } => CommandResult::failure(format!(
                "Failed to open project: {}",
                decode_error(path, &stalx_v2::DecodeError::UnsupportedVersion { found }).message
            )),
            SniffedRead::Unknown { .. } => CommandResult::failure(
                "Failed to open project: this is not a Stalagmight project file".to_string(),
            ),
        }
    }

    fn while_closed(&self, path: &Path, write: impl FnOnce() -> CommandResult) -> CommandResult {
        let project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let loading = self
            .active_loading
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if loading.is_some()
            || project
                .as_ref()
                .and_then(|p| p.file_path.as_deref())
                .is_some_and(|open| same_file(open, path))
        {
            return CommandResult::failure(
                "Cannot rename this project while it is opening or open".to_string(),
            );
        }
        write()
    }

    /// Upgrade a closed legacy file to version 2 the way its first save would
    /// (plan 7.2.10, `legacy_upgrade`: the original made whole and kept in the
    /// backups folder before the rename), with `name` as its name.
    fn upgrade_and_rename(&self, path: &Path, name: &str) -> CommandResult {
        let resolved = match path.canonicalize() {
            Ok(resolved) => resolved,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return rename_local_save_failure(&LocalSaveError::Missing(format!(
                    "{} was moved or deleted by another program",
                    path.display()
                )));
            }
            Err(e) => return CommandResult::failure(format!("Failed to open project: {e}")),
        };
        let path = resolved.as_path();
        let mut opened = match self.read_project_file(path) {
            Ok(opened) => opened,
            Err(e) => {
                return CommandResult::failure(format!("Failed to open project: {}", e.message))
            }
        };
        let Some(expected) = opened.file.fingerprint.clone() else {
            return CommandResult::failure("Failed to open project: nothing was read".to_string());
        };
        let mut project = opened.project;
        name.clone_into(&mut project.name);
        let mut extras = opened.file.extras.clone();
        opened.file.preserve_display_for_save(&mut extras);
        extras.generator = generator();
        stamp_linked_rename(&mut extras);
        // The legacy history is dropped by the conversion (plan 7.2.8).
        extras.history = History::default();
        let bytes = match encode(&project, &extras, Mode::Normal) {
            Ok(bytes) => bytes,
            Err(e) => return CommandResult::failure(format!("Failed to rename project: {e}")),
        };
        let private = super::project_io::is_under_cache_root(path);
        self.while_closed(path, || {
            if private {
                if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                    if let Err(e) = super::project_io::create_private_parent_dir(parent) {
                        return CommandResult::failure(format!("Failed to rename project: {e}"));
                    }
                }
            }
            match legacy_upgrade::upgrade(
                path,
                &bytes,
                Guard::Expect(&expected),
                &opened.file.legacy_sidecars,
                private,
                || {
                    super::dive_plan::upgrade_dive_plan_anchors_beside(
                        path,
                        &project,
                        opened.file.legacy_parity.as_ref(),
                    )
                },
            ) {
                Ok(_) => {
                    tracing::info!(
                        path = ?path,
                        purpose = "rename a closed legacy project",
                        "Upgraded a legacy project to version 2 to rename it"
                    );
                    self.display_persist.seed_if_needed(&mut opened.file);
                    self.finish_closed_upgrade(path, opened.file.conversion);
                    CommandResult::success().with_no_change()
                }
                Err(failure) => match &failure.error {
                    UpgradeError::Write(e) => rename_write_failure(e),
                    e => CommandResult::failure(format!("Failed to rename project: {e}")),
                },
            }
        })
    }
}

fn stamp_linked_rename(extras: &mut stalx_v2::Extras) -> bool {
    if extras.speleodb.is_none() {
        return false;
    }
    super::speleodb_base_survey::record_forward_edit(
        &mut extras.local.speleodb,
        chrono::Utc::now(),
    );
    true
}

/// A rename's pre-write check failed; preserve the guard's leading error code
/// (`EXTERNALLY_MODIFIED`, `FILE_MISSING`, `FILE_EXISTS`) so callers classify
/// it the same way as a save or write refusal.
pub(super) fn rename_local_save_failure(e: &LocalSaveError) -> CommandResult {
    match e {
        LocalSaveError::ExternallyModified(_)
        | LocalSaveError::Missing(_)
        | LocalSaveError::Exists(_) => CommandResult::failure(e.to_string()),
        LocalSaveError::Io(_) | LocalSaveError::Encode(_) => {
            CommandResult::failure(format!("Failed to rename project: {e}"))
        }
    }
}

/// A rename's write failed; the file is unchanged.
pub(super) fn rename_write_failure(e: &WriteError) -> CommandResult {
    match e {
        WriteError::ExternallyModified { .. } | WriteError::Exists { .. } => {
            CommandResult::failure(guard_refusal(e))
        }
        WriteError::Io { .. } => CommandResult::failure(format!("Failed to rename project: {e}")),
    }
}

/// The Recents entry of the file at `path`, from its header (see
/// [`AppState::get_recent_projects`]).
fn recent_metadata(path: &Path) -> Result<ProjectMetadata, String> {
    recent_metadata_with_max_v2_bytes(path, MAX_V2_FILE_BYTES)
}

/// [`recent_metadata`] with an explicit byte cap for the headerless-v2 decode
/// fallback (production passes [`MAX_V2_FILE_BYTES`]; tests pin the exact
/// boundary without writing 256 MiB).
pub(super) fn recent_metadata_with_max_v2_bytes(
    path: &Path,
    max_v2_bytes: u64,
) -> Result<ProjectMetadata, String> {
    // Display only: the listing read stops at the first survey member (a
    // file that puts its link after the body is listed without it).
    let header = probe_path_listing(path).map_err(|e| e.to_string())?;
    let header = match header.format {
        Format::V2 => header,
        Format::Legacy => legacy_header(path).map_err(|e| e.to_string())?,
        Format::Unknown => return Err("not a Stalagmight project file".to_string()),
    };
    let (summary, project, speleodb) = if let Header {
        complete: true,
        summary: Some(summary),
        project: Some(project),
        speleodb,
        ..
    } = header
    {
        (summary, project, speleodb)
    } else {
        // A version 2 file without a usable header: decode it under the v2
        // byte cap (rare; a third-party writer may leave the cache out).
        let bytes = read_capped(path, max_v2_bytes).map_err(|e| e.to_string())?;
        let decode_opts = DecodeOptions {
            max_file_bytes: max_v2_bytes,
            ..DecodeOptions::default()
        };
        let decoded = decode(&bytes, &decode_opts).map_err(|e| e.to_string())?;
        let link = decoded.extras.speleodb.clone();
        let p = &decoded.project;
        (
            Summary::of(p, link.as_ref()),
            stalx_v2::ProjectInfo {
                id: p.id.clone(),
                name: p.name.clone(),
                location: p.location.clone(),
                created: Some(p.created_at),
                modified: Some(p.modified_at),
            },
            link,
        )
    };
    let modified_at = project
        .modified
        .or(project.created)
        .or_else(|| {
            std::fs::metadata(path)
                .and_then(|m| m.modified())
                .ok()
                .map(chrono::DateTime::<chrono::Utc>::from)
        })
        .ok_or_else(|| "the file records no modification time".to_string())?;
    let speleodb_project_id = speleodb
        .map(|link| link.project_id)
        .or_else(|| summary.speleodb.clone());
    Ok(ProjectMetadata {
        name: project.name,
        location: project.location,
        file_path: path.to_path_buf(),
        modified_at,
        line_count: usize::try_from(summary.lines).unwrap_or(usize::MAX),
        total_length: summary.length.unwrap_or(0.0),
        station_count: usize::try_from(summary.stations).unwrap_or(usize::MAX),
        gps_center: summary
            .center
            .map(|[longitude, latitude]| (longitude, latitude)),
        gps_bounds: summary.bounds.map(|[west, south, east, north]| GpsBounds {
            north,
            south,
            east,
            west,
        }),
        is_remote: speleodb_project_id.is_some(),
        speleodb_project_id,
    })
}

/// Delete a single file by handing it to the OS's native delete.
///
/// Production prefers the platform trash (`trash::delete`) - macOS Trash, Windows
/// Recycle Bin, freedesktop trash on most Linux - so deletes are recoverable where
/// the OS supports it. When there's no usable trash for the file's filesystem (a
/// NAS / removable mount, `HOME` unset, a read-only FS), the trash call fails and
/// we fall back to a permanent `fs::remove_file` so the delete still happens - the
/// user asked for a real delete, and the OS provides recovery only where it can.
///
/// Test builds skip all of that and take the deterministic `fs::remove_file`
/// directly, so `cargo test` neither pollutes the developer's real Trash nor
/// depends on a trash directory existing on a headless CI runner; the Android
/// `cdylib` target does the same in production, since it has no desktop trash
/// and excludes the `trash` crate. Test builds still COMPILE the `trash` crate -
/// only the call to it is skipped.
///
/// The gate is `test-support` as well as `cfg(test)`: a dependent crate's tests
/// (the app crate's `command_tests`) compile this crate WITHOUT `cfg(test)`, and
/// on macOS the `trash` crate's `delete` can raise a per-binary Automation
/// consent prompt (observed as focus-stealing TCC dialogs during test runs).
/// The gate is unconditional across all platforms, not just macOS: headless CI
/// runners and deterministic test output matter everywhere `trash::delete`
/// would otherwise touch a real, environment-dependent trash implementation.
///
/// `test-support` is further gated on `debug_assertions`: a release build
/// (`debug_assertions` off) that somehow still has `test-support` enabled has
/// NO arm here at all and fails to compile, rather than silently taking the
/// deterministic-delete stub in a shipped binary. That configuration -
/// release-profile with `test-support` - is deliberately uninhabited; the
/// only way to reach it is a mis-wired dependency edge that pulls a dev/test
/// feature into a release build, and that should be a compile error, not a
/// behavior change.
#[cfg(all(not(test), not(feature = "test-support"), not(target_os = "android")))]
fn send_to_trash(path: &Path) -> Result<(), String> {
    after_trash_attempt(trash::delete(path), path)
}

// Android has no desktop trash and the `trash` crate isn't built there (the
// dependency is gated off `target_os = "android"` in Cargo.toml), so fall straight
// through to a permanent remove. The app ships desktop-only; this just keeps the
// Android `cdylib` target compiling.
#[cfg(all(not(test), not(feature = "test-support"), target_os = "android"))]
fn send_to_trash(path: &Path) -> Result<(), String> {
    std::fs::remove_file(path).map_err(|e| e.to_string())
}

#[cfg(any(test, all(feature = "test-support", debug_assertions)))]
fn send_to_trash(path: &Path) -> Result<(), String> {
    #[cfg(test)]
    TRASHED.with(|trashed| trashed.borrow_mut().push(path.to_path_buf()));
    #[cfg(test)]
    if FAIL_TRASH.take() {
        return Err("Synthetic trash failure".to_owned());
    }
    std::fs::remove_file(path).map_err(|e| e.to_string())
}

#[cfg(test)]
thread_local! {
    pub(super) static FAIL_TRASH: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Every path this thread handed to the test build's [`send_to_trash`]: the
    /// name a file went to the trash under, which the removal leaves no trace of.
    static TRASHED: std::cell::RefCell<Vec<PathBuf>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Test-only: take the paths this thread has handed to the trash so far.
#[cfg(test)]
pub(super) fn take_trashed_for_tests() -> Vec<PathBuf> {
    TRASHED.with(std::cell::RefCell::take)
}

/// What a delete does when the file is the open project.
#[derive(Clone, Copy, PartialEq, Eq)]
enum IfOpen {
    /// Tear the session down first (the delete the user asked for by path).
    CloseIt,
    /// Refuse with nothing done (a removal of a copy that must not be open).
    Refuse,
    /// Tear it down only while it is still exactly this project and state.
    CloseIfUnchanged(OpenProjectToken),
}

/// Hand `path` to `trash` under the bare file name `name`, when given: the file is
/// renamed in place first (same directory, so the rename cannot cross a volume).
/// In the OS trash every cached SpeleoDB copy is otherwise a `project.stalx`
/// (`project.stalx.2`, ...), and the user restoring one cannot tell which is which.
///
/// The name is a courtesy, never a reason to fail or to touch another file: when it
/// is the file's own name, is already taken, or the rename is refused, the file is
/// trashed under its own name. When the trash itself fails, the file is renamed
/// back, so a failed delete leaves it where it was.
fn trash_under_name(
    path: &Path,
    name: Option<&str>,
    trash: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    let named = name.and_then(|name| path.parent().map(|dir| dir.join(name)));
    let Some(named) = named.filter(|named| {
        named.as_path() != path
            && std::fs::symlink_metadata(named).is_err()
            && std::fs::rename(path, named).is_ok()
    }) else {
        return trash(path);
    };
    trash(&named).map_err(|e| match std::fs::rename(&named, path) {
        Ok(()) => e,
        Err(back) => format!(
            "{e}; it is now at {} and could not be renamed back ({back})",
            named.display()
        ),
    })
}

/// Turns the result of a platform trash attempt into this module's `Result`,
/// falling back to a permanent `fs::remove_file` when the trash could not take
/// the file. Split out of [`send_to_trash`]'s real (desktop, non-test) arm so
/// the fallback branch and its message format stay covered by a unit test even
/// though that arm itself never runs in a test build.
///
/// Compiled in test builds (for the unit tests below) and in the real desktop
/// production arm (where it is actually called); not compiled anywhere else, so
/// it is never dead code.
#[cfg(any(test, all(not(feature = "test-support"), not(target_os = "android"))))]
fn after_trash_attempt(result: Result<(), trash::Error>, path: &Path) -> Result<(), String> {
    match result {
        Ok(()) => Ok(()),
        Err(trash_err) => std::fs::remove_file(path).map_err(|fs_err| {
            format!("trash failed ({trash_err}); permanent delete also failed ({fs_err})")
        }),
    }
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "unit test fixtures fail loudly on setup errors"
)]
mod tests {
    use super::{after_trash_attempt, trash_under_name, AppState};
    use std::path::{Path, PathBuf};

    /// A cached copy goes to the trash under the project's name, and only the
    /// renamed file is handed over: the trash sees `<name>.stalx`, with the
    /// copy's bytes, and nothing is left under the old name.
    #[test]
    fn trash_under_name_hands_over_the_renamed_file() {
        let temp = tempfile::TempDir::new().expect("temp");
        let path = temp.path().join("project.stalx");
        std::fs::write(&path, b"synthetic copy").expect("seed the file");

        let mut seen: Option<PathBuf> = None;
        trash_under_name(&path, Some("Synthetic Cave.stalx"), |trashed: &Path| {
            assert_eq!(
                std::fs::read(trashed).expect("the renamed file"),
                b"synthetic copy"
            );
            seen = Some(trashed.to_path_buf());
            std::fs::remove_file(trashed).map_err(|e| e.to_string())
        })
        .expect("trashed");

        assert_eq!(seen, Some(temp.path().join("Synthetic Cave.stalx")));
        assert!(!path.exists() && !temp.path().join("Synthetic Cave.stalx").exists());
    }

    /// A failed trash puts the file back under its own name: the delete reports
    /// a failure and the copy is exactly where it was.
    #[test]
    fn trash_under_name_renames_back_when_the_trash_fails() {
        let temp = tempfile::TempDir::new().expect("temp");
        let path = temp.path().join("project.stalx");
        std::fs::write(&path, b"synthetic copy").expect("seed the file");

        let err = trash_under_name(&path, Some("Synthetic Cave.stalx"), |_| {
            Err("synthetic trash failure".to_owned())
        })
        .expect_err("the trash failed");

        assert_eq!(err, "synthetic trash failure");
        assert_eq!(
            std::fs::read(&path).expect("back in place"),
            b"synthetic copy"
        );
        assert!(!temp.path().join("Synthetic Cave.stalx").exists());
    }

    /// The name never displaces another file: a taken name (or none) trashes the
    /// file under its own name and leaves the other file alone.
    #[test]
    fn trash_under_name_never_overwrites_and_falls_back_to_the_own_name() {
        let temp = tempfile::TempDir::new().expect("temp");
        let path = temp.path().join("project.stalx");
        let taken = temp.path().join("owner.json");
        std::fs::write(&path, b"synthetic copy").expect("seed the file");
        std::fs::write(&taken, b"{}").expect("seed the other file");

        for name in [Some("owner.json"), Some("project.stalx"), None] {
            std::fs::write(&path, b"synthetic copy").expect("reseed");
            let mut seen: Option<PathBuf> = None;
            trash_under_name(&path, name, |trashed: &Path| {
                seen = Some(trashed.to_path_buf());
                std::fs::remove_file(trashed).map_err(|e| e.to_string())
            })
            .expect("trashed");
            assert_eq!(seen.as_deref(), Some(path.as_path()), "{name:?}");
            assert_eq!(std::fs::read(&taken).expect("untouched"), b"{}");
        }
    }

    /// The stub arm covers the happy path everywhere; this re-covers
    /// `after_trash_attempt`'s pass-through of a successful trash call, since
    /// the real `send_to_trash` arm that calls it never runs in a test build.
    #[test]
    fn after_trash_attempt_passes_through_success() {
        let temp = tempfile::TempDir::new().expect("temp");
        let path = temp.path().join("unused.stalx");
        assert_eq!(after_trash_attempt(Ok(()), &path), Ok(()));
    }

    /// When the platform trash fails, the fallback permanently removes the
    /// file and still reports success - this is the branch the production
    /// `send_to_trash` arm exercises but no test config compiles it (see the
    /// arm's doc comment), so it is covered here directly.
    #[test]
    fn after_trash_attempt_falls_back_to_remove_file_on_trash_error() {
        let temp = tempfile::TempDir::new().expect("temp");
        let path = temp.path().join("project.stalx");
        std::fs::write(&path, b"fallback should remove this").expect("seed the file");

        let trash_err = trash::Error::Unknown {
            description: "synthetic trash failure".to_string(),
        };
        let result = after_trash_attempt(Err(trash_err), &path);

        assert_eq!(result, Ok(()));
        assert!(
            !path.exists(),
            "the fallback must have permanently removed the file"
        );
    }

    /// When the platform trash AND the fallback both fail, the error message
    /// pins the "trash failed" prefix and includes both underlying errors -
    /// the format the frontend surfaces to the user.
    #[test]
    fn after_trash_attempt_reports_both_errors_when_fallback_also_fails() {
        let temp = tempfile::TempDir::new().expect("temp");
        let path = temp.path().join("missing.stalx");
        assert!(!path.exists(), "precondition: nothing to remove");

        let trash_err = trash::Error::Unknown {
            description: "synthetic trash failure".to_string(),
        };
        let result = after_trash_attempt(Err(trash_err), &path);

        let err = result.expect_err("both the trash call and the fallback failed");
        assert!(
            err.starts_with("trash failed ("),
            "message must be prefixed with 'trash failed (': {err}"
        );
        assert!(
            err.contains("synthetic trash failure"),
            "message must include the trash error text: {err}"
        );
        assert!(
            err.contains("permanent delete also failed"),
            "message must include the fs::remove_file error: {err}"
        );
    }

    /// A path the app cannot STAT is not an absent path, and reading it as one
    /// was destructive-by-report. `Path::exists` and `is_ok_and` both flatten an
    /// access denial into `false`, so a project behind a lost folder permission
    /// looked exactly like a project already gone: the trash was skipped, the
    /// recents row was pruned, and an open managed project had its captured
    /// server lock released under the EXPLICIT-ABANDON policy - the policy that
    /// exists because destroying the `.stalx` forfeits its un-pushed edits. The
    /// file and those edits were still sitting there, now behind a mutex any
    /// other diver could take.
    #[cfg(unix)]
    #[test]
    fn a_path_that_cannot_be_stat_ed_is_refused_rather_than_read_as_already_gone() {
        use std::os::unix::fs::PermissionsExt as _;

        let temp = tempfile::TempDir::new().expect("temp");
        let dir = temp.path().join("locked");
        std::fs::create_dir(&dir).expect("mkdir");
        let path = dir.join("project.stalx");
        std::fs::write(&path, b"still here, and never read").expect("seed the file");

        // Deny everything on the PARENT, which is what a lost folder permission
        // looks like from here: the file is still on disk, we simply cannot look
        // at it.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o000))
            .expect("lock the directory");
        let stat_denied = std::fs::symlink_metadata(&path).is_err();
        let state = AppState::new().expect("state");
        let result = stat_denied.then(|| state.delete_project(path.clone()));
        // Unlocked before any assertion, so a failing assert cannot leave a
        // directory the temp-dir cleanup is unable to remove.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755))
            .expect("unlock the directory");

        let Some(result) = result else {
            // Running as root, where permission bits do not apply - there is no
            // unreadable path to be had, so there is nothing to assert.
            return;
        };
        assert!(
            !result.success,
            "a path we cannot read must not report a successful delete"
        );
        assert!(
            path.exists(),
            "and nothing may have been removed on the strength of a failed stat"
        );
    }
}
