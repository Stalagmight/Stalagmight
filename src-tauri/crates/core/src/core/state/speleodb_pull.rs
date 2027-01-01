//! Native Stalagmight downloads and cache installation.
//!
//! Every download is read into memory and checked before anything is replaced
//! (`speleodb_cache_install::PreparedDownload`): a version 2 file decoded, a
//! legacy SQLite revision migrated, the link and the history rule applied. The
//! cache file a pull or a fast-forward installs is always version 2.
use super::speleodb::{local_dto, validate_project_id};
use super::speleodb_cache::{
    read_cache_file, CacheFile, InheritedUndo, LocalEditsPolicy, OpenProjectToken,
};
use super::speleodb_cache_install::{AgreedDiscard, ShownLocalEdits};
use super::speleodb_cached::copy_recorded_for_other_account;
use super::speleodb_discard::no_unique_tip;
use super::speleodb_lock_loss::holder_of;
use super::speleodb_push::head_with_empty_retry;
use super::speleodb_revisions::validate_hexsha;
use super::AppState;
use crate::persistence::stalx_v2::DecodeOptions;
use crate::speleodb::auth::same_server;
use crate::speleodb::contract::{dto_for_error, Endpoint};
use crate::speleodb::models::SpeleoProjectSummary;
use crate::speleodb::{
    client, sync, SpeleoDbError, SpeleoErrorDto, SpeleoOpenResult, SpeleoReadOnlyOpen,
    SpeleoReleaseContext,
};
pub(super) fn usable_tip(tip: Option<String>, project_id: &str) -> Option<String> {
    let sha = tip?;
    if validate_hexsha(&sha).is_ok() {
        return Some(sha);
    }
    tracing::warn!(
        project_id = %project_id,
        len = sha.len(),
        "server history reported a tip that is not a usable revision id; falling back \
         to an undated HEAD download"
    );
    None
}

/// The largest single value an untrusted legacy (SQLite) download may hold, and
/// the deadline its SQLite reads run under (the revision undo-mode probe).
pub(super) const DOWNLOADED_VALUE_LIMIT: i32 = 64 * 1024 * 1024;
pub(super) const DOWNLOADED_PROCESSING_DEADLINE: std::time::Duration =
    std::time::Duration::from_secs(30);

/// The decoder's limits for a downloaded version 2 file: the decoder's count
/// caps, and no file larger than an untrusted download may be.
pub(super) fn download_decode_options() -> DecodeOptions {
    DecodeOptions {
        max_file_bytes: DOWNLOADED_VALUE_LIMIT.unsigned_abs().into(),
        ..DecodeOptions::default()
    }
}

/// How an in-place reload of the open project from SpeleoDB may commit
/// ([`AppState::speleodb_fast_forward`]).
pub(super) struct ReloadTransition {
    /// What it may do to un-uploaded local work.
    pub(super) policy: LocalEditsPolicy,
    /// The session generation the caller read the open link under.
    pub(super) generation: u64,
    /// The exact project the user's discard was agreed to over (#303, #840 S7):
    /// an edit or a reopen since refuses with `SessionMoved` before the download
    /// replaces anything. `None` protects the project as it is when the reload
    /// starts.
    pub(super) consent: Option<OpenProjectToken>,
    /// Whether an open edit session goes on over the reload.
    pub(super) carry_editing: bool,
}

struct DownloadOptions {
    limits: DecodeOptions,
    agreed: Option<AgreedDiscard>,
    /// The session generation the download was reserved under. The install refuses
    /// once a newer open or login has moved it (`replace_cache_for_session`).
    generation: u64,
}
impl DownloadOptions {
    fn for_session(generation: u64) -> Self {
        Self {
            limits: download_decode_options(),
            agreed: None,
            generation,
        }
    }
}

/// A download that got no complete reply is the only reason to open a cache
/// instead of downloading: the connection could not be made, the name did not
/// resolve, the time ran out, or the connection closed or reset before the whole
/// reply arrived ([`crate::speleodb::TransportCause::got_no_reply`], F1). Never use
/// cache availability to bypass access denial or invalid server content: a status,
/// a reply the app cannot read, a TLS failure and an unclassified transport
/// failure all report the error.
///
/// `tip` is the latest revision the history read before the download named, when
/// it answered. Then SpeleoDB was reached and the download alone was lost, so the
/// open says what it knows (`newer_on_server`) instead of calling SpeleoDB
/// unreachable: whether the copy holds that revision or is behind it
/// (F1-transport-5).
///
/// The copy must be this project's, from the server the session is on.
fn offline_open_result(
    dest: &std::path::Path,
    endpoint: &str,
    project_id: &str,
    error: &SpeleoDbError,
    tip: Option<&str>,
) -> Option<SpeleoOpenResult> {
    let SpeleoDbError::Transport { cause, .. } = error else {
        return None;
    };
    if !cause.got_no_reply() {
        return None;
    }
    let CacheFile::Read {
        link: Some(link), ..
    } = read_cache_file(dest)
    else {
        return None;
    };
    if link.project_id != project_id || !same_server(&link.endpoint, endpoint) {
        return None;
    }
    let newer_on_server = tip.map(|tip| {
        !link
            .base_commit_sha
            .as_deref()
            .is_some_and(|base| base.eq_ignore_ascii_case(tip))
    });
    Some(SpeleoOpenResult {
        local_path: dest.to_string_lossy().into_owned(),
        offline: Some(true),
        newer_on_server,
        has_unpushed_edits: Some(link.has_unpushed_edits),
        read_only: None,
        other_owner: None,
    })
}

/// An offline open of a copy that holds ANOTHER account's un-uploaded edits (its
/// owner record names someone else) opens read-only and says whose work it is: the
/// signed-in account must never take that work over (`speleodb_cached`). A clean
/// copy, or one with no owner record, opens as before.
fn other_accounts_work_read_only(
    mut opened: SpeleoOpenResult,
    dest: &std::path::Path,
    endpoint: &str,
    email: &str,
) -> SpeleoOpenResult {
    if opened.has_unpushed_edits == Some(true) {
        opened.other_owner = copy_recorded_for_other_account((endpoint, email), dest);
        if opened.other_owner.is_some() {
            opened.read_only = Some(SpeleoReadOnlyOpen::OtherAccount);
        }
    }
    opened
}

/// The guarded download's refusal names whose work the copy holds when its owner
/// record names another account, so the prompt does not call it "your changes" and
/// opens it read-only (`UnpushedLocalEdits::other_owner`).
fn name_other_owner(
    mut dto: SpeleoErrorDto,
    dest: &std::path::Path,
    endpoint: &str,
    email: &str,
) -> SpeleoErrorDto {
    if let Some(local) = dto
        .unpushed_local
        .as_mut()
        // An unlinked file belongs to whoever uses this computer, not to the account
        // the copy it came from was downloaded by.
        .filter(|local| local.unlinked != Some(true))
    {
        local.other_owner = copy_recorded_for_other_account((endpoint, email), dest);
    }
    dto
}

/// Without a usable session the server cannot be asked anything, and nothing it
/// could say would make the copy editable, so the cached copy of `project_id` opens
/// read-only as it is: no network call, nothing written, un-uploaded edits kept.
///
/// Only the cached copy of THIS project qualifies (any instance: with no session
/// there is no instance to compare against, and nothing is sent anywhere). No copy,
/// or a copy that cannot be read, is no fallback - the caller reports the original
/// error.
fn signed_out_open_result(
    dest: &std::path::Path,
    project_id: &str,
    reason: SpeleoReadOnlyOpen,
) -> Option<SpeleoOpenResult> {
    let CacheFile::Read {
        link: Some(link), ..
    } = read_cache_file(dest)
    else {
        return None;
    };
    if link.project_id != project_id {
        return None;
    }
    Some(SpeleoOpenResult {
        local_path: dest.to_string_lossy().into_owned(),
        offline: None,
        newer_on_server: None,
        has_unpushed_edits: Some(link.has_unpushed_edits),
        read_only: Some(reason),
        other_owner: None,
    })
}

impl AppState {
    pub fn speleodb_list_projects(&self) -> Result<Vec<SpeleoProjectSummary>, SpeleoErrorDto> {
        let (endpoint, token) = self.speleodb_active_token().map_err(local_dto)?;
        let insecure_http = self.speleodb_insecure_http();
        let watches = self.speleodb_watch_account_locks(&endpoint, &token);
        let projects = self
            .speleodb_handle_auth(
                Endpoint::ListProjects,
                (&endpoint, &token),
                client::list_projects(&endpoint, &token, insecure_http),
            )
            .map_err(|e| dto_for_error(Endpoint::ListProjects, &e))?;
        // The listing says who holds each project's lock, closed ones included, so it
        // settles this run's claims too (`speleodb_lock_loss`). A project it leaves
        // out, or whose lock it could not read, says nothing.
        for watch in &watches {
            if let Some(project) = projects
                .iter()
                .find(|project| watch.is_about(&project.id) && !project.lock_unreadable)
            {
                self.speleodb_settle_lock_watch(watch, holder_of(project));
            }
        }
        Ok(projects
            .into_iter()
            .map(SpeleoProjectSummary::from_project)
            .collect())
    }
    /// Open `project_id` from SpeleoDB: its latest revision, or this computer's copy
    /// where that is the right answer. Un-uploaded work refuses the open
    /// (`WouldDiscardLocalEdits`).
    ///
    /// `discard_unsaved`: the project is the one open now and the user agreed to
    /// lose its unsaved changes, as they were when asked. They are dropped, and only
    /// what the file has saved is protected.
    pub fn speleodb_open_project(
        &self,
        project_id: String,
        project_name: String,
        latest_commit_sha: Option<String>,
        discard_unsaved: Option<&SpeleoReleaseContext>,
    ) -> Result<SpeleoOpenResult, SpeleoErrorDto> {
        let policy = match discard_unsaved {
            Some(shown) => self
                .bind_unsaved_discard(&project_id, shown)
                .map_err(local_dto)?,
            None => LocalEditsPolicy::Protect,
        };
        self.speleodb_pull_project(project_id, project_name, latest_commit_sha, policy, None)
    }

    /// The consent to lose the open project's unsaved changes while reopening that
    /// same project, bound to exactly the changes `shown` names. Refused with
    /// `SessionMoved` when anything moved since the question was put on screen, or
    /// when the question was about another project.
    fn bind_unsaved_discard(
        &self,
        project_id: &str,
        shown: &SpeleoReleaseContext,
    ) -> Result<LocalEditsPolicy, SpeleoDbError> {
        let (token, link) = self.speleodb_bind_consent(Some(shown))?;
        if link.project_id != project_id {
            return Err(SpeleoDbError::SessionMoved);
        }
        Ok(LocalEditsPolicy::ProtectSaved(token))
    }

    /// The refused open's "Discard my changes". `shown_edit_at` is the edit time
    /// the prompt showed (`UnpushedLocalEdits::last_edit_at`): the agreement covers
    /// that work and no later edit, so a copy edited since refuses again
    /// (`WouldDiscardLocalEdits`, with what it holds now) and the user is asked
    /// about it (#840 S7).
    pub fn speleodb_open_project_discarding_local(
        &self,
        project_id: String,
        project_name: String,
        latest_commit_sha: Option<String>,
        shown_edit_at: Option<String>,
    ) -> Result<SpeleoOpenResult, SpeleoErrorDto> {
        self.speleodb_pull_project(
            project_id,
            project_name,
            latest_commit_sha,
            LocalEditsPolicy::Discard,
            Some(ShownLocalEdits {
                last_edit_at: shown_edit_at,
            }),
        )
    }
    fn speleodb_pull_project(
        &self,
        project_id: String,
        project_name: String,
        latest_commit_sha: Option<String>,
        policy: LocalEditsPolicy,
        shown: Option<ShownLocalEdits>,
    ) -> Result<SpeleoOpenResult, SpeleoErrorDto> {
        validate_project_id(&project_id).map_err(local_dto)?;
        let dest = self.speleodb_cache_path(&project_id).map_err(local_dto)?;
        self.speleodb_pull_project_to(
            &dest,
            project_id,
            project_name,
            latest_commit_sha,
            policy,
            shown,
        )
    }

    /// [`Self::speleodb_pull_project`] into an explicit cache path (`project_id`
    /// already validated), so tests can point it at a temporary cache.
    pub(super) fn speleodb_pull_project_to(
        &self,
        dest: &std::path::Path,
        project_id: String,
        project_name: String,
        latest_commit_sha: Option<String>,
        policy: LocalEditsPolicy,
        shown: Option<ShownLocalEdits>,
    ) -> Result<SpeleoOpenResult, SpeleoErrorDto> {
        let opened = self.speleodb_pull_or_open_local(
            dest,
            project_id,
            project_name,
            latest_commit_sha,
            policy,
            shown,
        )?;
        if let LocalEditsPolicy::ProtectSaved(given_up) = policy {
            self.close_given_up_session(dest, given_up)
                .map_err(local_dto)?;
        }
        Ok(opened)
    }

    /// Close the project open from `dest` without saving, once an open the user gave
    /// its unsaved changes up for has settled on that same copy: loading a file that
    /// is open already keeps the session, and the changes with it. A no-op when the
    /// open replaced the copy, which closed the session itself.
    fn close_given_up_session(
        &self,
        dest: &std::path::Path,
        given_up: OpenProjectToken,
    ) -> Result<(), SpeleoDbError> {
        let mut project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let open_here = project
            .as_ref()
            .and_then(|open| open.file_path.as_deref())
            .is_some_and(|open| super::project_io::same_file(open, dest));
        if !open_here {
            return Ok(());
        }
        if !given_up.same_edits(self.open_project_token_locked()) {
            return Err(SpeleoDbError::SessionMoved);
        }
        tracing::info!(
            path = %dest.display(),
            purpose = "reopen a copy without the unsaved changes the user discarded",
            "speleodb: closing the open copy without saving"
        );
        self.close_open_project_locked(&mut project);
        Ok(())
    }

    fn speleodb_pull_or_open_local(
        &self,
        dest: &std::path::Path,
        project_id: String,
        project_name: String,
        latest_commit_sha: Option<String>,
        policy: LocalEditsPolicy,
        shown: Option<ShownLocalEdits>,
    ) -> Result<SpeleoOpenResult, SpeleoErrorDto> {
        let generation = self.reserve_download_generation();
        let dest = dest.to_path_buf();
        // Endpoint, token and email from ONE session read, so the owner recorded
        // below is the account whose token did the download.
        let (endpoint, token, email) = match self.speleodb_active_account() {
            Ok(account) => account,
            Err(SpeleoDbError::NotAuthenticated) if policy.protects() => {
                return signed_out_open_result(&dest, &project_id, SpeleoReadOnlyOpen::SignedOut)
                    .ok_or_else(|| local_dto(SpeleoDbError::NotAuthenticated));
            }
            Err(e) => return Err(local_dto(e)),
        };
        let insecure_http = self.speleodb_insecure_http();

        // Checked here, before anything is asked of the server, and again where the
        // install commits (`replace_cache_as_agreed`). `command_lock` waits out an edit that
        // passed the gate before the reservation above shut it: an edit stamps its
        // time after releasing `project`, still inside its command.
        let agreed = match shown {
            Some(shown) => {
                let _commands = self
                    .command_lock
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                self.guard_shown_local_edits(&project_id, &dest, &shown)
                    .map_err(|e| name_other_owner(local_dto(e), &dest, &endpoint, &email))?;
                let _project = self
                    .project
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let edits = self.open_project_token_locked();
                Some(AgreedDiscard { shown, edits })
            }
            None => None,
        };

        // Download first so offline opens can recover unsynced cached work too.
        // install_linked_download_with_limits still refuses to replace unpushed edits.

        let history = if !policy.protects() {
            self.speleodb_history_to_discard_for(
                (&endpoint, &token, insecure_http),
                &project_id,
                &dest,
            )
        } else {
            self.speleodb_handle_auth(
                Endpoint::GetProject,
                (&endpoint, &token),
                client::get_revisions(&endpoint, &token, insecure_http, &project_id),
            )
            .map(|history| sync::tip_of(&history.commits).map(str::to_owned))
        };
        let tip = match history {
            Ok(tip) => usable_tip(tip, &project_id),
            Err(e @ SpeleoDbError::NoSingleLatestRevision) => return Err(local_dto(e)),
            Err(
                e @ SpeleoDbError::Status {
                    status: 401 | 403 | 404,
                    ..
                },
            ) => {
                if let Some(expired) = self.session_expired_open(&dest, &project_id, &e, policy) {
                    return Ok(expired);
                }
                return Err(dto_for_error(Endpoint::GetProject, &e));
            }
            // Another account signed in meanwhile: this open is over, and its
            // rejected token is not worth a download.
            Err(e @ SpeleoDbError::SessionMoved) => return Err(local_dto(e)),
            Err(e) if !policy.protects() => {
                return Err(dto_for_error(Endpoint::GetProject, &e));
            }
            Err(e) => {
                tracing::warn!(
                    error = %e,
                    project_id = %project_id,
                    purpose = "resolve server HEAD on pull",
                    "speleodb_open_project: could not resolve server HEAD; \
                     falling back to an undated HEAD download"
                );
                None
            }
        };
        // Un-uploaded local work of THIS account sitting on the server tip is a
        // fast-forward, not a conflict: open it as it is (see
        // `speleodb_local_fast_forward_open`). Another account's work, or work
        // nobody recorded an owner for, goes through the guarded download below
        // instead, whose refusal prompt asks, and its owner record is not touched.
        if policy.protects() {
            if let Some(local) = self.speleodb_local_fast_forward_open(
                &project_id,
                &dest,
                &endpoint,
                &email,
                tip.as_deref(),
                policy,
            ) {
                // Already recorded as this account's (the arm requires it): refresh
                // the record, which carries the project's current name.
                self.speleodb_record_cache_owner(&dest, &endpoint, &email, &project_name);
                return Ok(local);
            }
        }
        let download = self.speleodb_handle_auth(
            Endpoint::DownloadStalx,
            (&endpoint, &token),
            match tip.as_deref() {
                Some(sha) => client::download_stalx_at_hash(
                    &endpoint,
                    &token,
                    insecure_http,
                    &project_id,
                    sha,
                ),
                None => client::download_stalx(&endpoint, &token, insecure_http, &project_id),
            },
        );
        let native = match download {
            Ok(native) => native,
            Err(error) => {
                if policy.protects() {
                    if let Some(cached) =
                        offline_open_result(&dest, &endpoint, &project_id, &error, tip.as_deref())
                    {
                        return Ok(other_accounts_work_read_only(
                            cached, &dest, &endpoint, &email,
                        ));
                    }
                }
                if let Some(expired) = self.session_expired_open(&dest, &project_id, &error, policy)
                {
                    return Ok(expired);
                }
                return Err(dto_for_error(Endpoint::DownloadStalx, &error));
            }
        };

        let base_sha = tip;
        let _ = latest_commit_sha; // A list hint cannot date an unpinned download.
        let link = crate::models::SpeleoLink {
            endpoint: endpoint.clone(),
            project_id,
            project_name: project_name.clone(),
            base_commit_sha: base_sha,
            has_unpushed_edits: false,
            last_edit_at: None,
            last_verify_at: None,
            undo_mode: None,
        };
        self.install_linked_download_with_limits(
            native.path(),
            &dest,
            link,
            policy,
            InheritedUndo::Drop,
            DownloadOptions {
                agreed,
                ..DownloadOptions::for_session(generation)
            },
        )
        .map_err(|e| name_other_owner(local_dto(e), &dest, &endpoint, &email))?;
        self.speleodb_record_cache_owner(&dest, &endpoint, &email, &project_name);

        Ok(SpeleoOpenResult {
            local_path: dest.to_string_lossy().into_owned(),
            offline: None,
            newer_on_server: None,
            has_unpushed_edits: None,
            read_only: None,
            other_owner: None,
        })
    }

    /// The latest revision an open that destroys the local work at `dest` replaces
    /// it with. Unlike an ordinary open, which may download the undated HEAD, it
    /// must not guess: a history that forks, or that is empty for a copy with a
    /// BASE (re-read once, as every fence does), is refused. A copy whose BASE
    /// cannot be read counts as having one.
    fn speleodb_history_to_discard_for(
        &self,
        (endpoint, token, insecure_http): (&str, &str, bool),
        project_id: &str,
        dest: &std::path::Path,
    ) -> Result<Option<String>, SpeleoDbError> {
        let base = match read_cache_file(dest) {
            CacheFile::Read { link, .. } => link.and_then(|link| link.base_commit_sha),
            CacheFile::Absent => None,
            CacheFile::Unreadable => Some(String::new()),
        };
        let (tip, commits) = head_with_empty_retry(base.as_deref(), || {
            self.speleodb_server_head(endpoint, token, insecure_http, project_id)
        })?;
        // A tip whose id cannot be asked for by name is no better than none.
        let named = tip.and_then(|tip| usable_tip(Some(tip), project_id));
        if no_unique_tip(base.as_deref(), named.as_deref(), &commits) {
            return Err(SpeleoDbError::NoSingleLatestRevision);
        }
        Ok(named)
    }

    /// An open the server refused for the SESSION rather than for the project: a
    /// 401, or a 403 the whoami probe confirmed is a dead token. `speleodb_handle_auth`
    /// has already dropped the token, so the app is signed out now and the open
    /// continues as a signed-out one (read-only cached copy, no further calls).
    ///
    /// A 403 or 404 while the token is still good is the server saying this account
    /// may not have the project, and keeps the no-fallback rule: `None`.
    fn session_expired_open(
        &self,
        dest: &std::path::Path,
        project_id: &str,
        error: &SpeleoDbError,
        policy: LocalEditsPolicy,
    ) -> Option<SpeleoOpenResult> {
        if !policy.protects()
            || !matches!(
                error,
                SpeleoDbError::Status {
                    status: 401 | 403,
                    ..
                }
            )
            || self.speleodb_active_token().is_ok()
        {
            return None;
        }
        signed_out_open_result(dest, project_id, SpeleoReadOnlyOpen::SessionExpired)
    }
    /// Download the server copy at `tip` (the undated HEAD when `None`) and
    /// reload the open project from it in place: BASE = tip, clean, the undo
    /// history and the Unwind chain empty (a fast-forward, Take remote, the
    /// return to the tip). `transition` says over what and how it may commit
    /// ([`ReloadTransition`]).
    pub(super) fn speleodb_fast_forward(
        &self,
        endpoint: &str,
        token: &str,
        insecure_http: bool,
        link: &crate::models::SpeleoLink,
        tip: Option<&str>,
        transition: ReloadTransition,
    ) -> Result<String, SpeleoDbError> {
        let ReloadTransition {
            policy,
            generation,
            consent: agreed,
            carry_editing,
        } = transition;
        let consent = {
            let _project = self
                .project
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let token = self.open_project_token_locked();
            if token.generation != generation || agreed.is_some_and(|agreed| agreed != token) {
                return Err(SpeleoDbError::SessionMoved);
            }
            token
        };
        let was_editing = carry_editing && self.edit_enabled();
        let project_id = &link.project_id;
        // A verified revision must be downloaded by its exact identifier.
        let pinned = tip.map(str::to_owned);
        if let Some(sha) = pinned.as_deref() {
            validate_hexsha(sha)?;
        }
        let native = self.speleodb_handle_auth(
            Endpoint::DownloadStalx,
            (endpoint, token),
            match pinned.as_deref() {
                Some(sha) => {
                    client::download_stalx_at_hash(endpoint, token, insecure_http, project_id, sha)
                }
                None => client::download_stalx(endpoint, token, insecure_http, project_id),
            },
        )?;
        let dest = self.speleodb_cache_path(project_id)?;
        let expected = self.guard_replace(project_id, &dest, policy)?;
        let revision = pinned.clone();
        let new_link = crate::models::SpeleoLink {
            endpoint: endpoint.to_owned(),
            project_id: project_id.clone(),
            project_name: link.project_name.clone(),
            base_commit_sha: pinned,
            has_unpushed_edits: false,
            last_edit_at: None,
            last_verify_at: Some(chrono::Utc::now().to_rfc3339()),
            undo_mode: None,
        };
        // The installed copy carries no Unwind position or watermark (the prepared
        // download keeps no per-machine state), so the reopened project starts
        // with neither.
        let prepared = self
            .prepare_download(
                native.path(),
                new_link,
                InheritedUndo::Drop,
                &download_decode_options(),
            )?
            .holding_revision(revision.as_deref());
        let is_read_only = prepared.extras.read_only.is_some();
        self.open_project_download(prepared, dest.clone(), consent, was_editing, expected)?;
        // FC-1 / H5: if a reload/take-remote/discard pulled a newer-version
        // read-only tip while we held the edit lock, release the exclusive
        // server lock instead of stranding it on an uneditable copy.
        if was_editing && is_read_only {
            self.speleodb_release_held_lock_best_effort();
        }
        Ok(dest.to_string_lossy().into_owned())
    }

    /// Install the download at `source`, which is revision `link`'s BASE (a pull
    /// downloads by the tip it pins as BASE; `None` is an undated download).
    fn install_linked_download_with_limits(
        &self,
        source: &std::path::Path,
        dest: &std::path::Path,
        link: crate::models::SpeleoLink,
        policy: LocalEditsPolicy,
        undo: InheritedUndo,
        options: DownloadOptions,
    ) -> Result<(), SpeleoDbError> {
        let project_id = link.project_id.clone();
        let revision = link.base_commit_sha.clone();
        let prepared = self
            .prepare_download(source, link, undo, &options.limits)?
            .holding_revision(revision.as_deref());
        self.replace_cache_as_agreed(
            prepared,
            dest,
            &project_id,
            policy,
            options.generation,
            options.agreed.as_ref(),
        )
    }
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "synthetic native download regression fixtures"
)]
mod tests {
    use super::*;
    use crate::core::state::stalx_fixtures::{
        display_at, extras_for, link_on_disk, name_at, relink, set_display, write_file, write_v2,
    };
    use crate::models::survey::Project;
    use crate::models::{SpeleoLink, UndoMode};
    use crate::persistence::stalx_v2::temp_path;
    use crate::speleodb::TransportCause;

    fn link() -> SpeleoLink {
        SpeleoLink {
            endpoint: "https://example.com".into(),
            project_id: "11111111-1111-1111-1111-111111111111".into(),
            project_name: "Remote project".into(),
            base_commit_sha: Some("abc123".into()),
            has_unpushed_edits: false,
            last_edit_at: None,
            last_verify_at: None,
            undo_mode: None,
        }
    }

    #[test]
    fn authentication_rejection_invalidates_downloads_without_closing_the_project() {
        crate::test_helpers::with_isolated_config(|| {
            let dir = tempfile::tempdir().expect("temp");
            let source = dir.path().join("download.stalx");
            let dest = dir.path().join("working.stalx");
            write_v2(&source, "Remote", Some(&link()));
            write_v2(&dest, "Local", Some(&link()));
            let state = AppState::new().expect("state");
            assert!(state.open_project(dest.clone()).success);
            let generation = state.reserve_download_generation();
            state.speleodb_forget();
            let before = std::fs::read(&dest).expect("cache");
            assert!(matches!(
                state.install_linked_download_with_limits(
                    &source,
                    &dest,
                    link(),
                    LocalEditsPolicy::Protect,
                    InheritedUndo::Drop,
                    DownloadOptions::for_session(generation)
                ),
                Err(SpeleoDbError::SessionMoved)
            ));
            assert_eq!(std::fs::read(&dest).expect("cache"), before);
            assert_eq!(state.get_project_state().expect("open").name, "Local");
        });
    }

    #[test]
    fn a_newer_download_reservation_excludes_older_cache_installations() {
        crate::test_helpers::with_isolated_config(|| {
            let dir = tempfile::tempdir().expect("temp");
            let _cache = super::super::speleodb_local_state::TestCacheRoot::set(dir.path());
            let source = dir.path().join("download.stalx");
            let dest = dir.path().join("working.stalx");
            write_v2(&source, "New remote", None);
            let state = AppState::new().expect("state");
            let older = state.reserve_download_generation();
            let newer = state.reserve_download_generation();
            state
                .install_linked_download_with_limits(
                    &source,
                    &dest,
                    link(),
                    LocalEditsPolicy::Protect,
                    InheritedUndo::Drop,
                    DownloadOptions::for_session(newer),
                )
                .expect("newer installs");
            let before = std::fs::read(&dest).expect("cache");
            for generation in [older, newer] {
                assert!(matches!(
                    state.install_linked_download_with_limits(
                        &source,
                        &dest,
                        link(),
                        LocalEditsPolicy::Protect,
                        InheritedUndo::Drop,
                        DownloadOptions::for_session(generation)
                    ),
                    Err(SpeleoDbError::SessionMoved)
                ));
                assert_eq!(std::fs::read(&dest).expect("cache"), before);
            }
        });
    }

    #[test]
    fn hostile_downloads_and_resource_limits_preserve_the_working_cache() {
        crate::test_helpers::with_isolated_config(|| {
            let dir = tempfile::tempdir().expect("temp");
            let dest = dir.path().join("working.stalx");
            write_v2(&dest, "Unpushed local work", None);
            let before = std::fs::read(&dest).expect("bytes");
            let state = AppState::new().expect("state");
            for case in [
                "invalid",
                "bom",
                "truncated",
                "nan",
                "size",
                "count",
                "future",
                "legacy",
            ] {
                let source = dir.path().join(format!("{case}.stalx"));
                let mut limits = download_decode_options();
                match case {
                    "invalid" => std::fs::write(&source, b"not a project").expect("invalid"),
                    "bom" => {
                        let mut bytes = b"\xef\xbb\xbf".to_vec();
                        write_v2(&source, "X", None);
                        bytes.extend(std::fs::read(&source).expect("seed"));
                        std::fs::write(&source, bytes).expect("bom");
                    }
                    "truncated" => {
                        write_v2(&source, "X", None);
                        let bytes = std::fs::read(&source).expect("seed");
                        std::fs::write(&source, &bytes[..bytes.len() - 12]).expect("cut");
                    }
                    "nan" => {
                        write_v2(&source, "X", None);
                        let text = std::fs::read_to_string(&source).expect("seed");
                        let text = text.replacen("\"settings\":{", "\"settings\":{\"x\":NaN,", 1);
                        std::fs::write(&source, text).expect("nan");
                    }
                    "size" => {
                        write_v2(&source, &"X".repeat(4096), None);
                        limits.max_file_bytes = 1024;
                    }
                    "count" => {
                        write_file(
                            &source,
                            &crate::core::state::stalx_fixtures::line_survey("X"),
                            &extras_for(None),
                        );
                        limits.limits.shots = 1;
                    }
                    "future" => std::fs::write(
                        &source,
                        b"{\"format\":\"stalx\",\"version\":3,\"requires\":[],\"end\":true}\n",
                    )
                    .expect("newer"),
                    _ => std::fs::write(&source, b"SQLite format 3\0truncated").expect("legacy"),
                }
                let error = state
                    .install_linked_download_with_limits(
                        &source,
                        &dest,
                        link(),
                        LocalEditsPolicy::Protect,
                        InheritedUndo::Drop,
                        DownloadOptions {
                            agreed: None,
                            limits,
                            generation: state.speleodb_session_generation(),
                        },
                    )
                    .expect_err("download must be refused");
                if case == "future" {
                    let SpeleoDbError::NewerSchema(newer) = error else {
                        panic!("newer-format payload lost: {error:?}");
                    };
                    assert_eq!(newer.file, "project.stalx");
                    assert_eq!(newer.found, 3);
                }
                assert_eq!(std::fs::read(&dest).expect("cache bytes"), before, "{case}");
                assert!(!temp_path(&dest).exists(), "{case}: no staging left behind");
            }
        });
    }

    #[test]
    fn delayed_download_cannot_close_a_newer_open_of_the_same_cache() {
        crate::test_helpers::with_isolated_config(|| {
            let dir = tempfile::tempdir().expect("temp");
            let source = dir.path().join("download.stalx");
            let dest = dir.path().join("working.stalx");
            write_v2(&source, "Remote replacement", Some(&link()));
            write_v2(&dest, "Newer local open", Some(&link()));
            let state = AppState::new().expect("state");
            let generation = state.speleodb_session_generation();
            let (download_started, started) = std::sync::mpsc::channel();
            let (finish_download, finished) = std::sync::mpsc::channel();
            std::thread::scope(|scope| {
                let state = &state;
                let source = &source;
                let dest = &dest;
                let pull = scope.spawn(move || {
                    download_started.send(()).expect("start");
                    finished.recv().expect("download completion");
                    state.install_linked_download_with_limits(
                        source,
                        dest,
                        link(),
                        LocalEditsPolicy::Protect,
                        InheritedUndo::Drop,
                        DownloadOptions::for_session(generation),
                    )
                });
                started.recv().expect("download pending");
                assert!(state.open_project(dest.clone()).success);
                let before = std::fs::read(dest).expect("newer cache");
                finish_download.send(()).expect("finish");
                assert!(matches!(
                    pull.join().expect("thread"),
                    Err(SpeleoDbError::SessionMoved)
                ));
                assert_eq!(std::fs::read(dest).expect("unchanged"), before);
                assert_eq!(
                    state.get_project_state().expect("still open").name,
                    "Newer local open"
                );
            });
        });
    }

    #[test]
    fn a_confirmed_native_transition_invalidates_older_downloads_even_without_a_commit() {
        crate::test_helpers::with_isolated_config(|| {
            let dir = tempfile::tempdir().expect("temp");
            let source = dir.path().join("download.stalx");
            let dest = dir.path().join("working.stalx");
            for path in [&source, &dest] {
                write_v2(path, "Synthetic", Some(&link()));
            }
            let state = AppState::new().expect("state");
            let generation = state.speleodb_session_generation();
            state.cancel_loading(); // Every confirmed native open crosses this boundary.
            let before = std::fs::read(&dest).expect("cache");
            assert!(matches!(
                state.install_linked_download_with_limits(
                    &source,
                    &dest,
                    link(),
                    LocalEditsPolicy::Protect,
                    InheritedUndo::Drop,
                    DownloadOptions::for_session(generation)
                ),
                Err(SpeleoDbError::SessionMoved)
            ));
            assert_eq!(std::fs::read(dest).expect("unchanged"), before);
        });
    }

    #[test]
    fn a_pending_native_reader_excludes_cache_replacement() {
        crate::test_helpers::with_isolated_config(|| {
            let dir = tempfile::tempdir().expect("temp");
            let source = dir.path().join("download.stalx");
            let dest = dir.path().join("working.stalx");
            for path in [&source, &dest] {
                write_v2(path, "Synthetic", Some(&link()));
            }
            let state = AppState::new().expect("state");
            let generation = state.speleodb_session_generation();
            let token = state.start_new_load();
            let before = std::fs::read(&dest).expect("cache");
            assert!(matches!(
                state.install_linked_download_with_limits(
                    &source,
                    &dest,
                    link(),
                    LocalEditsPolicy::Protect,
                    InheritedUndo::Drop,
                    DownloadOptions::for_session(generation)
                ),
                Err(SpeleoDbError::SessionMoved)
            ));
            assert_eq!(std::fs::read(dest).expect("unchanged"), before);
            state.clear_active_load(&token);
        });
    }

    #[test]
    fn offline_fallback_requires_connection_failure_and_matching_cache_identity() {
        let dir = tempfile::tempdir().expect("temp");
        let dest = dir.path().join("project.stalx");
        let mut cached_link = link();
        cached_link.has_unpushed_edits = true;
        cached_link.last_edit_at = Some("2026-07-27T10:00:00+00:00".into());
        write_v2(&dest, "Cached", Some(&cached_link));
        for cause in [
            TransportCause::Refused,
            TransportCause::Dropped,
            TransportCause::Timeout,
            TransportCause::Dns,
        ] {
            let error = SpeleoDbError::Transport {
                cause,
                nothing_sent: false,
                detail: "offline".into(),
            };
            let result = offline_open_result(
                &dest,
                &cached_link.endpoint,
                &cached_link.project_id,
                &error,
                None,
            )
            .expect("matching cache opens offline");
            assert_eq!(result.offline, Some(true));
            assert_eq!(result.has_unpushed_edits, Some(true));
            assert!(offline_open_result(
                &dest,
                "https://other.example",
                &cached_link.project_id,
                &error,
                None
            )
            .is_none());
            assert!(offline_open_result(
                &dest,
                &cached_link.endpoint,
                "another-project",
                &error,
                None
            )
            .is_none());
            assert!(offline_open_result(
                &dir.path().join("missing.stalx"),
                &cached_link.endpoint,
                &cached_link.project_id,
                &error,
                None
            )
            .is_none());
        }
        let errors = [
            SpeleoDbError::Status {
                status: 401,
                message: "unauthorized".into(),
            },
            SpeleoDbError::Status {
                status: 403,
                message: "forbidden".into(),
            },
            SpeleoDbError::Status {
                status: 404,
                message: "gone".into(),
            },
            SpeleoDbError::Status {
                status: 500,
                message: "server error".into(),
            },
            SpeleoDbError::Parse("invalid download".into()),
            SpeleoDbError::Io("unreadable".into()),
            SpeleoDbError::Transport {
                cause: TransportCause::Tls,
                nothing_sent: false,
                detail: "certificate".into(),
            },
            SpeleoDbError::Transport {
                cause: TransportCause::Unknown,
                nothing_sent: false,
                detail: "unknown".into(),
            },
        ];
        for error in errors {
            assert!(offline_open_result(
                &dest,
                &cached_link.endpoint,
                &cached_link.project_id,
                &error,
                None
            )
            .is_none());
        }
        assert!(
            link_on_disk(&dest).expect("linked").has_unpushed_edits,
            "the probe never writes the copy"
        );
        relink(&dest, None);
        assert!(offline_open_result(
            &dest,
            &cached_link.endpoint,
            &cached_link.project_id,
            &SpeleoDbError::Transport {
                cause: TransportCause::Refused,
                nothing_sent: true,
                detail: "offline".into()
            },
            None
        )
        .is_none());
    }

    #[test]
    fn an_offline_http_hostname_endpoint_opens_its_cached_copy() {
        // sdk#6: an `http://` endpoint the transport policy allows behaves like
        // `https://` when it is offline. A hostname is outside the automatic HTTP
        // exceptions, so it is allowed only with the insecure-HTTP override; then a
        // host that does not resolve is the DNS transport failure, which is
        // offline-eligible exactly as it is for https. Without the override it is
        // refused before any request, and that refusal never opens the cache.
        // `.invalid` never resolves (RFC 6761), so this is offline by construction.
        let endpoint = "http://speleodb-offline.invalid:8000";
        let mut cached_link = link();
        cached_link.endpoint = endpoint.into();
        let dir = tempfile::tempdir().expect("temp");
        let dest = dir.path().join("project.stalx");
        write_v2(&dest, "Cached", Some(&cached_link));

        let refused = client::download_stalx(endpoint, "token", false, &cached_link.project_id)
            .expect_err("a plain-http hostname is refused without the override");
        assert!(
            matches!(refused, SpeleoDbError::InsecureEndpoint { .. }),
            "{refused:?}"
        );
        assert!(
            offline_open_result(&dest, endpoint, &cached_link.project_id, &refused, None).is_none(),
            "a refused endpoint is not offline"
        );

        let error = client::download_stalx(endpoint, "token", true, &cached_link.project_id)
            .expect_err("an unresolvable host cannot be downloaded from");
        assert!(
            matches!(
                error,
                SpeleoDbError::Transport {
                    cause: TransportCause::Dns,
                    ..
                }
            ),
            "an unresolvable http host must be an offline DNS failure, got {error:?}"
        );
        let opened = offline_open_result(&dest, endpoint, &cached_link.project_id, &error, None)
            .expect("the cached copy opens offline");
        assert_eq!(opened.offline, Some(true));
        assert_eq!(opened.local_path, dest.to_string_lossy());
    }

    #[test]
    fn first_download_creates_its_nested_cache_directory() {
        crate::test_helpers::with_isolated_config(|| {
            let dir = tempfile::tempdir().expect("temp");
            let _cache = super::super::speleodb_local_state::TestCacheRoot::set(
                &dir.path().join("cache/speleodb"),
            );
            let source = dir.path().join("download.stalx");
            let dest = dir.path().join("cache/speleodb/new-project/project.stalx");
            write_v2(&source, "First download", None);
            assert!(!dest.parent().expect("cache directory").exists());

            let state = AppState::new().expect("state");
            state
                .install_linked_download_with_limits(
                    &source,
                    &dest,
                    link(),
                    LocalEditsPolicy::Protect,
                    InheritedUndo::Drop,
                    DownloadOptions::for_session(state.speleodb_session_generation()),
                )
                .expect("first download installs without a pre-existing cache");

            assert_eq!(name_at(&dest), "First download");
            let installed = link_on_disk(&dest).expect("linked");
            assert_eq!(installed.project_id, link().project_id);
            assert_eq!(installed.endpoint, link().endpoint);
        });
    }

    #[test]
    fn a_failed_install_keeps_the_previous_project_open_and_untouched() {
        crate::test_helpers::with_isolated_config(|| {
            let dir = tempfile::tempdir().expect("temp");
            let _cache = super::super::speleodb_local_state::TestCacheRoot::set(dir.path());
            let source = dir.path().join("download.stalx");
            let dest = dir.path().join("project.stalx");
            write_v2(&source, "Downloaded", None);
            write_v2(&dest, "Previous", None);
            // The install's write is refused (a directory holds its temp's name),
            // as a full disk or a permission denial would refuse it.
            std::fs::create_dir(temp_path(&dest)).expect("block the temp");
            std::fs::write(temp_path(&dest).join("keep"), b"x").expect("non-empty");
            let state = AppState::new().expect("state");
            assert!(state.open_project(dest.clone()).success);
            let before = std::fs::read(&dest).expect("previous bytes");
            let err = state
                .install_linked_download_with_limits(
                    &source,
                    &dest,
                    link(),
                    LocalEditsPolicy::Discard,
                    InheritedUndo::Drop,
                    DownloadOptions::for_session(state.speleodb_session_generation()),
                )
                .expect_err("a remote project must not half-install");
            assert!(
                err.to_string().contains("could not replace the project"),
                "{err}"
            );
            assert_eq!(std::fs::read(&dest).expect("unchanged cache"), before);
            assert_eq!(
                state.get_project_state().expect("still open").name,
                "Previous"
            );
        });
    }

    #[test]
    fn installed_download_keeps_remote_undo_policy_and_local_display_settings() {
        crate::test_helpers::with_isolated_config(|| {
            let dir = tempfile::tempdir().expect("temp");
            let _cache = super::super::speleodb_local_state::TestCacheRoot::set(dir.path());
            let source = dir.path().join("download.stalx");
            let dest = dir.path().join("project.stalx");
            let mut old_link = link();
            old_link.endpoint = "https://old.example.com".into();
            old_link.undo_mode = Some(UndoMode::Disabled);
            write_file(
                &source,
                &Project::new("Downloaded", None),
                &extras_for(Some(&old_link)),
            );
            write_v2(&dest, "Previous", Some(&link()));
            set_display(&dest, "gridSpacing", "25");
            let state = AppState::new().expect("state");
            state
                .install_linked_download_with_limits(
                    &source,
                    &dest,
                    link(),
                    LocalEditsPolicy::Protect,
                    InheritedUndo::Drop,
                    DownloadOptions::for_session(state.speleodb_session_generation()),
                )
                .expect("install");
            let actual = link_on_disk(&dest).expect("linked");
            assert_eq!(actual.endpoint, "https://example.com");
            assert_eq!(actual.base_commit_sha.as_deref(), Some("abc123"));
            assert_eq!(actual.undo_mode, Some(UndoMode::Disabled));
            assert!(
                display_at(&dest).is_empty(),
                "display settings live in app data, not .stalx"
            );
            assert!(state.open_project(dest.clone()).success);
            assert_eq!(
                state
                    .get_display_setting("gridSpacing")
                    .expect("display")
                    .as_deref(),
                Some("25")
            );
        });
    }
}
