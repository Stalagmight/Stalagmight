//! #840 S7: a discard covers what the user was asked about, and nothing since.
//!
//! One loopback SpeleoDB answers every request; a [`Hook`] runs in the middle of
//! a chosen one, on the server's thread, so "the user edited while SpeleoDB was
//! answering" is a certainty here and not a race. Every verb that destroys the
//! open project's un-uploaded work is put through the same interruptions, and
//! after each refusal the project, its file and its lock must be untouched.
//!
//! All data is synthetic.

use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use super::speleodb_local_state::{cache_path_in, TestCacheRoot};
use super::stalx_fixtures::{extras_for, line_survey, link_on_disk, name_at, write_file};
use super::AppState;
use crate::core::state::speleodb_cache::LocalEditsPolicy;
use crate::core::state::speleodb_cache_install::ShownLocalEdits;
use crate::models::{SpeleoLink, UndoMode};
use crate::speleodb::auth::TokenStore;
use crate::speleodb::{
    DiscardLock, DiscardResult, SpeleoDbAction, SpeleoErrorDto, SpeleoReleaseContext,
    StartEditingResult, UpdateResult,
};

const ID: &str = "11111111-1111-1111-1111-111111111111";
const OTHER_ID: &str = "22222222-2222-2222-2222-222222222222";
const ME: &str = "diver@example.com";
const BASE: &str = "abc1234";
const TIP: &str = "def4567";
const FORK: &str = "fed7890";
const EDITED_AT: &str = "2026-07-27T10:00:00+00:00";

type Hook = (&'static str, Box<dyn FnOnce() + Send>);

/// The loopback SpeleoDB.
struct Remote {
    holder: Option<String>,
    /// `(id, parent)`, newest first.
    commits: Vec<(&'static str, Option<&'static str>)>,
    lines: Vec<String>,
    hook: Option<Hook>,
    /// Answer requests whose line contains the route with this status.
    fail: Option<(&'static str, u16)>,
    file: String,
}

impl Remote {
    fn sent(&self, route: &str) -> usize {
        self.lines.iter().filter(|l| l.contains(route)).count()
    }
}

type Shared = Arc<Mutex<Remote>>;

fn serve(file: String) -> (String, Shared) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let port = listener.local_addr().expect("addr").port();
    let remote = Arc::new(Mutex::new(Remote {
        holder: Some(ME.to_owned()),
        commits: vec![(TIP, Some(BASE)), (BASE, None)],
        lines: Vec::new(),
        hook: None,
        fail: None,
        file,
    }));
    let shared = Arc::clone(&remote);
    std::thread::spawn(move || {
        while let Ok((mut stream, _)) = listener.accept() {
            let line = request_line(&mut stream);
            let hook = {
                let mut remote = shared.lock().expect("remote");
                remote.lines.push(line.clone());
                remote.hook.take_if(|(route, _)| line.contains(*route))
            };
            // With the remote unlocked: the hook uses the app, never the server.
            if let Some((_, run)) = hook {
                crate::test_helpers::with_isolated_config(run);
            }
            let (status, kind, body) = answer(&line, &mut shared.lock().expect("remote"));
            let _ = write!(
                stream,
                "HTTP/1.1 {status} Test\r\nContent-Type: {kind}\r\nContent-Length: {}\r\n\
                 Connection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.flush();
        }
    });
    (format!("http://127.0.0.1:{port}"), remote)
}

fn request_line(stream: &mut std::net::TcpStream) -> String {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
    let mut request = Vec::new();
    let mut chunk = [0u8; 4096];
    while let Ok(count) = stream.read(&mut chunk) {
        request.extend_from_slice(chunk.get(..count).unwrap_or_default());
        if count == 0 || request.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let text = String::from_utf8_lossy(&request).into_owned();
    text.lines().next().unwrap_or_default().to_owned()
}

fn answer(line: &str, remote: &mut Remote) -> (u16, &'static str, String) {
    const JSON: &str = "application/json";
    if let Some((_, status)) = remote.fail.filter(|(route, _)| line.contains(*route)) {
        return (
            status,
            JSON,
            r#"{"detail":"Synthetic failure."}"#.to_owned(),
        );
    }
    if line.contains("/download/") {
        return (200, "application/octet-stream", remote.file.clone());
    }
    if line.contains("/release/") {
        remote.holder = None;
    }
    if line.contains("/acquire/") {
        if remote.holder.as_deref().is_some_and(|holder| holder != ME) {
            return (400, JSON, r#"{"detail":"Locked."}"#.to_owned());
        }
        remote.holder = Some(ME.to_owned());
    }
    let body = if line.contains("/user/") {
        format!(r#"{{"email":"{ME}"}}"#)
    } else {
        let commits: Vec<_> = remote
            .commits
            .iter()
            .map(|(id, parent)| {
                serde_json::json!({
                    "id": id,
                    "parent_ids": parent.iter().collect::<Vec<_>>(),
                    "author_email": "someone@example.com",
                })
            })
            .collect();
        serde_json::json!({
            "id": ID,
            "name": "Remote",
            "permission": "READ_AND_WRITE",
            "active_mutex": remote.holder.as_ref().map(|user| serde_json::json!({ "user": user })),
            "commits": commits,
        })
        .to_string()
    };
    (200, JSON, super::tests_support::sdk_fixture(&body))
}

/// The open project: the managed copy of [`ID`], edited since [`BASE`], in an
/// edit session under the account's lock.
struct Fixture {
    state: Arc<AppState>,
    remote: Shared,
    endpoint: String,
    root: PathBuf,
    copy: PathBuf,
    _cache: TestCacheRoot,
    _temp: tempfile::TempDir,
}

fn link(endpoint: &str, id: &str, dirty: bool) -> SpeleoLink {
    SpeleoLink {
        endpoint: endpoint.to_owned(),
        project_id: id.to_owned(),
        project_name: "Remote".to_owned(),
        base_commit_sha: Some(BASE.to_owned()),
        has_unpushed_edits: dirty,
        last_edit_at: dirty.then(|| EDITED_AT.to_owned()),
        last_verify_at: Some(chrono::Utc::now().to_rfc3339()),
        undo_mode: Some(UndoMode::Full),
    }
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().expect("temp");
        let root = temp.path().join("cache");
        let served = temp.path().join("served.stalx");
        write_file(&served, &line_survey("Server version"), &extras_for(None));
        let (endpoint, remote) = serve(std::fs::read_to_string(&served).expect("served"));
        let copy = cache_path_in(&root, ID);
        write_file(
            &copy,
            &line_survey("My work"),
            &extras_for(Some(&link(&endpoint, ID, true))),
        );
        let cache = TestCacheRoot::set(&root);
        let state = AppState::new().expect("state");
        assert!(state.open_project(copy.clone()).success, "open the copy");
        {
            let mut session = state.speleodb.lock().expect("session");
            session.endpoint = Some(endpoint.clone());
            session.email = Some(ME.to_owned());
            session.token_store = TokenStore::from_in_memory_token("tok-1");
            session.rehydrate_attempted = true;
        }
        state.set_edit_enabled(true);
        assert!(state.edit_enabled(), "precondition: editing");
        Self {
            state: Arc::new(state),
            remote,
            endpoint,
            root,
            copy,
            _cache: cache,
            _temp: temp,
        }
    }

    /// Another linked project's copy, to switch to.
    fn other_copy(&self) -> PathBuf {
        let path = cache_path_in(&self.root, OTHER_ID);
        write_file(
            &path,
            &line_survey("Other project"),
            &extras_for(Some(&link(&self.endpoint, OTHER_ID, false))),
        );
        path
    }

    fn asked(&self) -> SpeleoReleaseContext {
        self.state.speleodb_consent_context().expect("a consent")
    }

    fn during(&self, route: &'static str, run: impl FnOnce(&AppState) + Send + 'static) {
        let state = Arc::clone(&self.state);
        self.remote.lock().expect("remote").hook = Some((route, Box::new(move || run(&state))));
    }

    fn sent(&self, route: &str) -> usize {
        self.remote.lock().expect("remote").sent(route)
    }

    fn open_name(&self) -> String {
        self.state.get_project_state().expect("open").name
    }
}

fn isolated(test: impl FnOnce()) {
    crate::test_helpers::with_isolated_config(test);
}

/// Every verb that replaces the open project's un-uploaded work with a download.
#[derive(Clone, Copy, Debug)]
enum Verb {
    DiscardAndKeep,
    DiscardAndRelease,
    TakeRemote,
    Reload,
    Restore,
}

const VERBS: [Verb; 5] = [
    Verb::DiscardAndKeep,
    Verb::DiscardAndRelease,
    Verb::TakeRemote,
    Verb::Reload,
    Verb::Restore,
];

fn run(verb: Verb, state: &AppState, asked: &SpeleoReleaseContext) -> Result<(), SpeleoErrorDto> {
    match verb {
        Verb::DiscardAndKeep | Verb::DiscardAndRelease => {
            let keep = matches!(verb, Verb::DiscardAndKeep);
            match state.speleodb_discard_changes(keep, true, Some(asked))? {
                DiscardResult::Discarded { .. } => Ok(()),
                DiscardResult::DivergenceNeeded => panic!("a linear history"),
            }
        }
        Verb::TakeRemote => state.speleodb_take_remote(Some(asked)).map(|_| ()),
        Verb::Reload => state.speleodb_reload(true, Some(asked.clone())).map(|_| ()),
        Verb::Restore => state
            .speleodb_restore_revision(
                ID.to_owned(),
                "Remote".to_owned(),
                BASE.to_owned(),
                true,
                Some(asked),
                false,
                false,
                false,
            )
            .map(|_| ()),
    }
}

/// What can happen between the question and the replacement.
#[derive(Clone, Copy, Debug)]
enum Meanwhile {
    Edit,
    Undo,
    IgnoredWarning,
    Reopened,
    SwitchedProject,
    SignedOut,
}

const MEANWHILE: [Meanwhile; 6] = [
    Meanwhile::Edit,
    Meanwhile::Undo,
    Meanwhile::IgnoredWarning,
    Meanwhile::Reopened,
    Meanwhile::SwitchedProject,
    Meanwhile::SignedOut,
];

fn interrupt(what: Meanwhile, state: &AppState, copy: PathBuf, other: PathBuf) {
    match what {
        Meanwhile::Edit => assert!(state.set_surface_elevation(Some(99.0)).success),
        Meanwhile::Undo => assert!(state.undo().success, "there is an edit to undo"),
        Meanwhile::IgnoredWarning => {
            let project = state.get_project_state().expect("open");
            let line = project.lines().first().expect("the fixture line").clone();
            state
                .save_resolved_warning_gated(&crate::persistence::ResolvedWarning {
                    line_id: line.id,
                    shot_id: line.shots.first().expect("a shot").id,
                    warning_code: "synthetic".to_owned(),
                    resolved_at: chrono::Utc::now(),
                    resolved_comment: None,
                    shot_uuid: None,
                })
                .expect("ignored");
        }
        Meanwhile::Reopened => {
            assert!(state.open_project(other).success);
            assert!(state.open_project(copy).success);
        }
        Meanwhile::SwitchedProject => assert!(state.open_project(other).success),
        Meanwhile::SignedOut => state.speleodb_forget(),
    }
}

/// The open project as a refusal must leave it.
fn snapshot(state: &AppState) -> (crate::models::survey::Project, Option<bool>, bool) {
    let mut project = state
        .project
        .lock()
        .expect("project")
        .clone()
        .expect("open");
    project.modified_at = project.created_at;
    (
        project,
        state.speleo_link().map(|link| link.has_unpushed_edits),
        state.edit_enabled(),
    )
}

/// The report's own case and its whole class: revision 12 was agreed to, and
/// something changed before SpeleoDB's version could replace it. Nothing is
/// replaced, nothing is handed back, and the change is still there.
///
/// Injection: bind the token on entry instead of to the consent (the old
/// `speleodb_take_remote`), and "asked" cases are discarded; drop the token from
/// the fast-forward (the old Discard) and the `/download/` ones are too; drop
/// `dirty_seq` from the token and the ignored warning is lost.
#[test]
fn whatever_changes_after_the_question_stops_every_discarding_verb() {
    for verb in VERBS {
        for what in MEANWHILE {
            for when in ["asked", "/revisions/", "/download/"] {
                // A Restore downloads first and reads the history afterwards.
                isolated(|| {
                    let case = format!("{verb:?}, {what:?} at {when}");
                    let f = Fixture::new();
                    assert!(f.state.set_surface_elevation(Some(12.0)).success);
                    let asked = f.asked();
                    let other = f.other_copy();
                    let after = Arc::new(Mutex::new(None));
                    let (seen, copy) = (Arc::clone(&after), f.copy.clone());
                    let change = move |state: &AppState| {
                        interrupt(what, state, copy, other);
                        *seen.lock().expect("seen") = Some(snapshot(state));
                    };
                    if when == "asked" {
                        change(&f.state);
                    } else {
                        f.during(when, change);
                    }

                    let refused = run(verb, &f.state, &asked).expect_err(&case);

                    let expected = after.lock().expect("after").take().expect(&case);
                    assert_eq!(snapshot(&f.state), expected, "{case}: left as it was");
                    assert_eq!(name_at(&f.copy), "My work", "{case}: the copy on disk");
                    assert_eq!(f.sent("/release/"), 0, "{case}: no lock handed back");
                    let other_words = matches!(what, Meanwhile::SignedOut)
                        || matches!((verb, what), (Verb::Restore, Meanwhile::SwitchedProject));
                    if !other_words {
                        assert_eq!(refused.project_changed, Some(true), "{case}");
                        assert_eq!(refused.action, SpeleoDbAction::Retry, "{case}");
                    }
                    if when == "asked" {
                        assert_eq!(f.sent("/download/"), 0, "{case}: nothing downloaded");
                    }
                });
            }
        }
    }
}

/// The same project and revision: the approved discard goes ahead.
#[test]
fn an_unchanged_project_is_discarded_by_every_verb() {
    for verb in VERBS {
        isolated(|| {
            let f = Fixture::new();
            let asked = f.asked();
            run(verb, &f.state, &asked).expect("discarded");
            assert_eq!(f.open_name(), "Server version", "{verb:?}");
            assert_eq!(name_at(&f.copy), "Server version", "{verb:?}");
            let base = link_on_disk(&f.copy).expect("linked").base_commit_sha;
            assert_eq!(base.as_deref(), Some(TIP), "{verb:?}");
            // Consent is spent: the same answer cannot discard twice.
            run(verb, &f.state, &asked).expect_err("a used consent");
        });
    }
}

/// Without a consent there is nothing a discard was agreed to over.
#[test]
fn no_consent_or_another_accounts_consent_discards_nothing() {
    isolated(|| {
        let f = Fixture::new();
        f.state
            .speleodb_discard_changes(true, true, None)
            .expect_err("no consent");
        f.state.speleodb_take_remote(None).expect_err("no consent");
        let asked = f.asked();
        for stale in [
            SpeleoReleaseContext {
                user_email: "someone@example.com".to_owned(),
                ..asked.clone()
            },
            SpeleoReleaseContext {
                endpoint: "https://other.example".to_owned(),
                ..asked.clone()
            },
            SpeleoReleaseContext {
                project_id: OTHER_ID.to_owned(),
                ..asked
            },
        ] {
            for verb in VERBS {
                run(verb, &f.state, &stale).expect_err("not what was asked");
            }
        }
        assert_eq!(f.open_name(), "My work");
        assert!(f.remote.lock().expect("remote").lines.is_empty());
    });
}

/// Two heads, or no history at all for a copy downloaded from a revision: no
/// verb picks a version. Discard answers as Reload Project does.
#[test]
fn a_history_without_one_latest_revision_replaces_nothing() {
    for commits in [
        vec![(FORK, Some(BASE)), (TIP, Some(BASE)), (BASE, None)],
        Vec::new(),
    ] {
        isolated(|| {
            let f = Fixture::new();
            f.remote
                .lock()
                .expect("remote")
                .commits
                .clone_from(&commits);
            let before = snapshot(&f.state);
            let asked = f.asked();
            for keep in [true, false] {
                let result = f.state.speleodb_discard_changes(keep, true, Some(&asked));
                assert!(
                    matches!(result, Ok(DiscardResult::DivergenceNeeded)),
                    "{result:?}"
                );
            }
            assert!(matches!(
                f.state.speleodb_reload(true, Some(asked.clone())),
                Ok(UpdateResult::DivergenceNeeded)
            ));
            let refused = f
                .state
                .speleodb_take_remote(Some(&asked))
                .expect_err("no single version to take");
            assert!(
                refused.message.starts_with("SpeleoDB does not name"),
                "{}",
                refused.message
            );
            assert_eq!(snapshot(&f.state), before, "nothing changed");
            assert_eq!(name_at(&f.copy), "My work");
            assert_eq!(f.sent("/download/") + f.sent("/release/"), 0);
        });
    }
}

fn discard(f: &Fixture, keep_lock: bool) -> DiscardLock {
    let asked = f.asked();
    match f
        .state
        .speleodb_discard_changes(keep_lock, true, Some(&asked))
    {
        Ok(DiscardResult::Discarded { local_path, lock }) => {
            assert_eq!(Path::new(&local_path), f.copy);
            assert_eq!(f.open_name(), "Server version", "discarded");
            assert!(!f.state.speleo_link().expect("linked").has_unpushed_edits);
            lock
        }
        other => panic!("the discard itself succeeds: {other:?}"),
    }
}

#[test]
fn keeping_the_lock_goes_on_editing_without_touching_it() {
    isolated(|| {
        let f = Fixture::new();
        let lock = discard(&f, true);
        assert!(matches!(lock, DiscardLock::Editing), "{lock:?}");
        assert!(f.state.edit_enabled());
        assert_eq!(f.sent("/release/") + f.sent("/acquire/"), 0);
    });
}

/// Handing back is one step with the discard: no other lock operation can run
/// between them, and the fresh copy cannot be edited under a lock on its way out.
#[test]
fn releasing_hands_the_lock_back_in_the_same_lock_operation() {
    isolated(|| {
        let f = Fixture::new();
        for route in ["/revisions/", "/download/", "/release/"] {
            let state = Arc::clone(&f.state);
            f.during(route, move |app| {
                assert!(state.speleodb_lock_ops.try_lock().is_err(), "{route}");
                if route == "/release/" {
                    assert!(!app.edit_enabled(), "read-only before the release");
                    assert!(!app.set_surface_elevation(Some(1.0)).success);
                }
            });
            if route != "/release/" {
                let asked = f.asked();
                // Stop these two after the hook, so the last one does the discard.
                f.remote.lock().expect("remote").fail = Some((route, 503));
                f.state
                    .speleodb_discard_changes(false, true, Some(&asked))
                    .expect_err("the server failed");
                f.remote.lock().expect("remote").fail = None;
                assert!(f.state.edit_enabled(), "a failed discard changes nothing");
                assert_eq!(f.open_name(), "My work");
            }
        }
        let lock = discard(&f, false);
        assert!(matches!(lock, DiscardLock::Released), "{lock:?}");
        assert!(!f.state.edit_enabled());
        assert_eq!(f.sent("/release/"), 1);
        assert_eq!(f.remote.lock().expect("remote").holder, None);
        let remote = f.remote.lock().expect("not poisoned: every hook passed");
        assert!(remote.hook.is_none(), "every hook ran");
    });
}

/// A failed hand-back is its own outcome: the changes are gone, the lock is not,
/// and the next attempt still has the claim to release it with.
#[test]
fn a_failed_hand_back_is_reported_apart_from_the_discard() {
    isolated(|| {
        let f = Fixture::new();
        f.state.speleodb_keep_lock_deliberately(ID);
        f.remote.lock().expect("remote").fail = Some(("/release/", 503));
        let lock = discard(&f, false);
        let DiscardLock::HandBackFailed { error } = lock else {
            panic!("the lock is still out: {lock:?}");
        };
        assert_eq!(error.status, Some(503));
        assert!(!f.state.edit_enabled(), "read-only over a lock in doubt");
        assert!(f.state.speleodb_holds_claim(ID), "the claim is kept");
        assert!(f.state.speleodb_close_would_hand_back(), "a close retries");

        f.remote.lock().expect("remote").fail = None;
        f.state
            .speleodb_release_current_lock(Some(f.asked()))
            .expect("the retry");
        assert_eq!(f.remote.lock().expect("remote").holder, None);
        assert!(!f.state.speleodb_holds_claim(ID));
    });
}

/// "Discard and release the lock" names the lock, so a claim kept back on
/// purpose earlier goes too. A lock this session never took is left alone: it
/// may be another computer's edit session of the same account.
#[test]
fn releasing_covers_a_kept_claim_and_never_a_lock_not_taken_here() {
    isolated(|| {
        let f = Fixture::new();
        f.state.speleodb_keep_lock_deliberately(ID);
        let lock = discard(&f, false);
        assert!(matches!(lock, DiscardLock::Released), "{lock:?}");
    });
    isolated(|| {
        let f = Fixture::new();
        f.state.speleodb_forget_lock_acquired_for(ID);
        let lock = discard(&f, false);
        assert!(matches!(lock, DiscardLock::NotHeld), "{lock:?}");
        assert_eq!(f.sent("/release/"), 0);
        assert_eq!(
            f.remote.lock().expect("remote").holder.as_deref(),
            Some(ME),
            "the other computer still holds it"
        );
    });
}

/// Keeping on editing after the lock went elsewhere: the discard stands, and the
/// answer about the lock is its own.
#[test]
fn a_lock_that_cannot_be_kept_does_not_undo_the_discard() {
    isolated(|| {
        let f = Fixture::new();
        f.remote.lock().expect("remote").holder = Some("someone@example.com".to_owned());
        let lock = discard(&f, true);
        assert!(
            matches!(
                &lock,
                DiscardLock::StartEditing {
                    result: StartEditingResult::LockedBy { email: Some(email) }
                } if email == "someone@example.com"
            ),
            "{lock:?}"
        );
        assert!(!f.state.edit_enabled());
    });
    isolated(|| {
        let f = Fixture::new();
        {
            let mut remote = f.remote.lock().expect("remote");
            remote.holder = None;
            remote.fail = Some(("/acquire/", 403));
        }
        let lock = discard(&f, true);
        assert!(
            matches!(&lock, DiscardLock::StartEditingFailed { error } if error.status == Some(403)),
            "{lock:?}"
        );
        assert!(!f.state.edit_enabled());
    });
    isolated(|| {
        // Handed back elsewhere meanwhile: taken again, as asked.
        let f = Fixture::new();
        f.remote.lock().expect("remote").holder = None;
        let lock = discard(&f, true);
        assert!(
            matches!(
                lock,
                DiscardLock::StartEditing {
                    result: StartEditingResult::Editing
                }
            ),
            "{lock:?}"
        );
        assert!(f.state.edit_enabled());
    });
}

/// The exit and sign-out prompts' Discard: same consent, no network before the
/// copy goes, and a refusal leaves the project open.
#[test]
fn a_close_that_discards_covers_only_what_was_asked_about() {
    for what in MEANWHILE {
        isolated(|| {
            let f = Fixture::new();
            assert!(f.state.set_surface_elevation(Some(12.0)).success);
            let asked = f.asked();
            interrupt(what, &f.state, f.copy.clone(), f.other_copy());
            let after = snapshot(&f.state);
            let result = f
                .state
                .speleodb_close_discarding_local_in(&f.root, Some(&asked));
            assert!(!result.success, "{what:?}");
            assert_ne!(result.session_closed, Some(true), "{what:?}");
            assert_eq!(snapshot(&f.state), after, "{what:?}: still open");
            assert_eq!(name_at(&f.copy), "My work", "{what:?}: still there");
            assert_eq!(f.sent("/release/"), 0, "{what:?}");
        });
    }
    isolated(|| {
        let f = Fixture::new();
        assert!(
            !f.state
                .speleodb_close_discarding_local_in(&f.root, None)
                .success
        );
        let asked = f.asked();
        let closed = f
            .state
            .speleodb_close_discarding_local_in(&f.root, Some(&asked));
        assert!(closed.success, "{:?}", closed.error);
        assert!(!f.copy.exists());
        assert_eq!(f.sent("/release/"), 1);
    });
}

fn open_discarding(f: &Fixture, shown: &str) -> Result<(), SpeleoErrorDto> {
    f.state
        .speleodb_pull_project_to(
            &f.copy,
            ID.to_owned(),
            "Remote".to_owned(),
            None,
            LocalEditsPolicy::Discard,
            Some(ShownLocalEdits {
                last_edit_at: Some(shown.to_owned()),
            }),
        )
        .map(|_| ())
}

/// The refused open's "Discard my changes" names the edits by the time the prompt
/// showed. Later edits (in the open copy, or in the file) raise the prompt again
/// with their own time instead of going with the old ones.
/// During the download itself the project cannot be edited.
#[test]
fn an_open_that_discards_replaces_only_the_edits_the_prompt_showed() {
    isolated(|| {
        let f = Fixture::new();
        assert!(f.state.set_surface_elevation(Some(99.0)).success);
        let refused = open_discarding(&f, EDITED_AT).expect_err("edited since");
        assert_eq!(refused.action, SpeleoDbAction::UnpushedLocalEdits);
        let now = refused.unpushed_local.expect("what it holds now");
        let live = f.state.speleo_link().expect("linked").last_edit_at;
        assert_eq!(now.last_edit_at, live);
        assert_ne!(live.as_deref(), Some(EDITED_AT));
        assert_eq!(f.open_name(), "My work");
        assert_eq!(f.sent("/revisions/") + f.sent("/download/"), 0);

        f.during("/download/", |app| {
            assert!(!app.set_surface_elevation(Some(1.0)).success, "paused");
        });
        open_discarding(&f, &live.expect("edited")).expect("asked again and agreed");
        assert_eq!(name_at(&f.copy), "Server version");
        assert!(f.remote.lock().expect("remote").hook.is_none(), "it ran");
    });
    isolated(|| {
        // The same for a copy that is not open.
        let f = Fixture::new();
        assert!(f.state.open_project(f.other_copy()).success);
        open_discarding(&f, "2026-07-27T09:00:00+00:00").expect_err("not what was shown");
        assert_eq!(name_at(&f.copy), "My work");
        open_discarding(&f, EDITED_AT).expect("what was shown");
        assert_eq!(name_at(&f.copy), "Server version");
    });
}

/// An open that destroys local work needs one version to replace it with: neither
/// a fork nor a history that could not be read falls back to an undated download.
#[test]
fn an_open_that_discards_never_guesses_the_server_version() {
    isolated(|| {
        let f = Fixture::new();
        for commits in [
            vec![(FORK, Some(BASE)), (TIP, Some(BASE)), (BASE, None)],
            Vec::new(),
            vec![("not/an/id", Some(BASE)), (BASE, None)],
        ] {
            f.remote.lock().expect("remote").commits = commits;
            let refused = open_discarding(&f, EDITED_AT).expect_err("no one version");
            assert!(refused.message.starts_with("SpeleoDB does not name"));
        }
        f.remote.lock().expect("remote").fail = Some(("/revisions/", 503));
        open_discarding(&f, EDITED_AT).expect_err("no history");
        assert_eq!(name_at(&f.copy), "My work");
        assert_eq!(f.sent("/download/"), 0);
    });
}

/// The consent as the frontend reads it, through the access preflight.
fn asked_by_the_frontend(f: &Fixture) -> Option<SpeleoReleaseContext> {
    let path = f.copy.to_string_lossy().into_owned();
    let access = f.state.speleodb_project_access_at(path, true);
    access
        .expect("a local read")
        .and_then(|a| a.release_context)
}

/// Pre-PR review: the consent is the open project's state, so a damaged or missing
/// file must not close the ways out of it.
/// Injection: return `None` for an unreadable file in `speleodb_project_access_at`.
#[test]
fn a_damaged_or_missing_copy_can_still_be_discarded() {
    for damage in [
        (|copy: &Path| std::fs::write(copy, b"not a project").expect("damage")) as fn(&Path),
        |copy: &Path| std::fs::remove_file(copy).expect("remove"),
    ] {
        isolated(|| {
            let f = Fixture::new();
            damage(&f.copy);
            let asked = asked_by_the_frontend(&f).expect("a consent");
            f.state
                .speleodb_take_remote(Some(&asked))
                .expect("the way out");
            assert_eq!(name_at(&f.copy), "Server version");
        });
        isolated(|| {
            let f = Fixture::new();
            damage(&f.copy);
            let asked = asked_by_the_frontend(&f).expect("a consent");
            let closed = f
                .state
                .speleodb_close_discarding_local_in(&f.root, Some(&asked));
            assert!(closed.success, "{:?}", closed.error);
        });
    }
}

/// Discarding on the way out asks SpeleoDB nothing, so a session that ended while
/// the project was open does not stop it. What needs SpeleoDB still says so.
#[test]
fn signed_out_the_close_can_still_discard_and_the_rest_ask_to_sign_in() {
    isolated(|| {
        let f = Fixture::new();
        f.state.speleodb_forget();
        let asked = asked_by_the_frontend(&f).expect("a consent while signed out");
        for verb in VERBS {
            let refused = run(verb, &f.state, &asked).expect_err("signed out");
            assert_eq!(refused.action, SpeleoDbAction::ReLogin, "{verb:?}");
        }
        assert_eq!(f.open_name(), "My work");
        let closed = f
            .state
            .speleodb_close_discarding_local_in(&f.root, Some(&asked));
        assert!(closed.success, "{:?}", closed.error);
        assert!(!f.copy.exists());
    });
}
