//! A confirmed lock loss ends the claim, and only that claim (#840 S2).
//!
//! Computer A (the `AppState` here) edits under the account's lock. SpeleoDB then
//! answers one of A's reads with "that lock is gone". Computer B, signed in to the
//! SAME account, takes the lock next, so from there on every holder check A makes
//! says "held by this account". Nothing A does on its way out may release B's lock,
//! a close may not need the network for a lock that is gone, and a reopen may not
//! take B's session over. The other direction is pinned beside it: an answer that
//! proves nothing keeps the claim, and an old answer never ends a newer one.
//!
//! B is played by the loopback server's `holder`. All data is synthetic.

use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::stalx_fixtures::write_v2;
use super::tests_support::sdk_fixture;
use super::AppState;
use crate::core::command::EDIT_REVERIFY_DIVERGED_CODE;
use crate::core::LockReleaseOutcome;
use crate::models::SpeleoLink;
use crate::speleodb::auth::TokenStore;
use crate::speleodb::StartEditingResult;
use crate::test_helpers::with_isolated_config;

const ID: &str = "84000002-0000-4000-8000-000000000001";
const ELSEWHERE_ID: &str = "84000002-0000-4000-8000-000000000002";
const BASE: &str = "abc123";
const ME: &str = "diver@example.com";
const OTHER: &str = "someone.else@example.com";

/// Runs after the server has worked out its answer and before it sends it: what
/// happens in the world while an old reply is still on its way.
type WhileInFlight = Box<dyn FnOnce() + Send>;

struct Remote {
    holder: Option<String>,
    permission: &'static str,
    /// Answer project reads and listings with this status instead.
    read_status: Option<u16>,
    /// Hang up on every request: no connection to SpeleoDB.
    offline: bool,
    /// Answer an acquire with this status, granting nothing.
    acquire_status: Option<u16>,
    /// Answer a release with this status, releasing nothing.
    release_status: Option<u16>,
    /// The next read whose path contains the key is held up by the hook.
    in_flight: Option<(&'static str, WhileInFlight)>,
    /// The holder changes to this after so many more project reads.
    after_reads: Option<(usize, Option<String>)>,
    /// The listing carries this in place of the lock.
    listed_lock: Option<serde_json::Value>,
    lines: Vec<String>,
}

type Shared = Arc<Mutex<Remote>>;

fn project_json(remote: &Remote) -> serde_json::Value {
    let mutex = remote.holder.as_ref().map_or(
        serde_json::Value::Null,
        |user| serde_json::json!({ "user": user }),
    );
    let fixture = sdk_fixture(
        &serde_json::json!({
            "id": ID, "name": "Remote", "permission": remote.permission, "active_mutex": mutex,
        })
        .to_string(),
    );
    serde_json::from_str(&fixture).expect("the fixture is JSON")
}

fn answer(remote: &mut Remote, line: &str) -> (u16, String) {
    let refused = |status: u16| (status, r#"{"detail":"Synthetic."}"#.to_owned());
    if line.contains("/release/") {
        if let Some(status) = remote.release_status {
            return refused(status);
        }
        remote.holder = None;
        return (200, project_json(remote).to_string());
    }
    if line.contains("/acquire/") {
        if let Some(status) = remote.acquire_status {
            return refused(status);
        }
        if remote.holder.as_deref().is_some_and(|holder| holder != ME) {
            return refused(400);
        }
        remote.holder = Some(ME.to_owned());
        return (200, project_json(remote).to_string());
    }
    if line.contains("/revisions/") {
        let commits = serde_json::json!({ "commits": [
            { "id": BASE, "parent_ids": [], "author_email": ME, "message": "First" },
        ]});
        return (200, sdk_fixture(&commits.to_string()));
    }
    if let Some(status) = remote.read_status {
        return refused(status);
    }
    let mut project = project_json(remote);
    if !line.contains(ID) {
        // The listing.
        if let Some(lock) = &remote.listed_lock {
            project["active_mutex"] = lock.clone();
        }
        return (200, serde_json::json!([project]).to_string());
    }
    if let Some((left, next)) = remote.after_reads.take() {
        if left <= 1 {
            remote.holder = next;
        } else {
            remote.after_reads = Some((left - 1, next));
        }
    }
    (200, project.to_string())
}

/// A loopback SpeleoDB with a real lock, held by the account to begin with. Each
/// connection has its own thread, so a held-up answer holds up nothing else.
fn server() -> (String, Shared) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let port = listener.local_addr().expect("addr").port();
    let remote = Arc::new(Mutex::new(Remote {
        holder: Some(ME.to_owned()),
        permission: "READ_AND_WRITE",
        read_status: None,
        offline: false,
        acquire_status: None,
        release_status: None,
        in_flight: None,
        after_reads: None,
        listed_lock: None,
        lines: Vec::new(),
    }));
    let shared = Arc::clone(&remote);
    std::thread::spawn(move || {
        while let Ok((mut stream, _)) = listener.accept() {
            let shared = Arc::clone(&shared);
            std::thread::spawn(move || {
                let _ = stream.set_read_timeout(Some(Duration::from_millis(150)));
                let mut request = Vec::new();
                let mut chunk = [0u8; 4096];
                while let Ok(n) = stream.read(&mut chunk) {
                    if n == 0 {
                        break;
                    }
                    request.extend_from_slice(chunk.get(..n).unwrap_or_default());
                }
                let line = String::from_utf8_lossy(&request)
                    .lines()
                    .next()
                    .unwrap_or_default()
                    .to_owned();
                let (reply, hook) = {
                    let mut remote = shared.lock().expect("remote");
                    remote.lines.push(line.clone());
                    if remote.offline {
                        return;
                    }
                    let reply = answer(&mut remote, &line);
                    let held_up = remote
                        .in_flight
                        .as_ref()
                        .is_some_and(|(path, _)| line.contains(path));
                    let hook = held_up
                        .then(|| remote.in_flight.take().map(|(_, hook)| hook))
                        .flatten();
                    (reply, hook)
                };
                if let Some(hook) = hook {
                    hook();
                }
                let (status, body) = reply;
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.flush();
            });
        }
    });
    (format!("http://127.0.0.1:{port}"), remote)
}

fn set(remote: &Shared, change: impl FnOnce(&mut Remote)) {
    change(&mut remote.lock().expect("remote"));
}

fn hold_up(remote: &Shared, path: &'static str, hook: impl FnOnce() + Send + 'static) {
    set(remote, |r| r.in_flight = Some((path, Box::new(hook))));
}

fn sent(remote: &Shared, path: &str) -> usize {
    remote
        .lock()
        .expect("remote")
        .lines
        .iter()
        .filter(|line| line.contains(path))
        .count()
}

fn holder(remote: &Shared) -> Option<String> {
    remote.lock().expect("remote").holder.clone()
}

/// Computer B, same account, takes the free lock.
fn b_takes_the_lock(remote: &Shared) {
    set(remote, |r| {
        r.holder = Some(ME.to_owned());
        r.lines.clear();
    });
}

fn link(server: &str) -> SpeleoLink {
    SpeleoLink {
        endpoint: server.to_owned(),
        project_id: ID.to_owned(),
        project_name: "Remote".to_owned(),
        base_commit_sha: Some(BASE.to_owned()),
        has_unpushed_edits: false,
        last_edit_at: None,
        last_verify_at: None,
        undo_mode: None,
    }
}

/// Computer A: the project open in an edit session it acquired itself.
fn editing(dir: &Path, server: &str) -> (Arc<AppState>, PathBuf) {
    let path = dir.join("remote.stalx");
    write_v2(&path, "Remote", Some(&link(server)));
    let state = AppState::new().expect("state");
    {
        let mut session = state.speleodb_session_lock().expect("session");
        session.endpoint = Some(server.to_owned());
        session.email = Some(ME.to_owned());
        session.token_store = TokenStore::from_in_memory_token("tok");
        session.rehydrate_attempted = true;
    }
    assert!(state.open_project(path.clone()).success, "open");
    acquire(&state);
    (Arc::new(state), path)
}

/// Start Editing's commit, as its answered acquire makes it.
fn acquire(state: &AppState) {
    let (generation, link) = state.speleodb_session_snapshot().expect("snapshot");
    state
        .speleodb_commit_editing(Some(generation), &link.project_id, true)
        .expect("commit");
    assert!(state.edit_enabled(), "fixture: an edit session");
}

/// The background re-verify, from the edit that starts it to the verdict collected:
/// the refusal the next edit gets, if any.
fn reverify(state: &AppState) -> Option<String> {
    start_reverify(state);
    wait_for_reverify(state);
    state
        .speleodb_collect_reverify()
        .err()
        .map(|refused| refused.error.unwrap_or_default())
}

fn start_reverify(state: &AppState) {
    state
        .speleodb_mutate_link(|link| link.last_verify_at = None)
        .expect("due");
    state.speleodb_verify_lock_if_expired();
}

fn wait_for_reverify(state: &AppState) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !state
        .speleodb_reverify
        .lock()
        .expect("slot")
        .as_ref()
        .is_some_and(|pending| pending.probe.is_finished())
    {
        assert!(Instant::now() < deadline, "the re-verify finished");
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Every way this computer reads who holds the lock.
type Read = fn(&AppState, &Path);
const READS: [(&str, Read); 7] = [
    ("status refresh", |state, _| {
        let _ = state.speleodb_link_status();
    }),
    ("check before a write", |state, _| {
        let link = state.speleodb_open_link().expect("link");
        let _ = state.speleodb_require_owned_lock(&link);
    }),
    ("check before a reload", |state, _| {
        let (endpoint, token) = state.speleodb_active_token().expect("token");
        let _lock_ops = state.speleodb_lock_ops_guard();
        let _ = state.speleodb_confirm_lock_for_reload((&endpoint, &token, false), ID);
    }),
    ("project listing", |state, _| {
        let _ = state.speleodb_list_projects();
    }),
    ("file access", |state, path| {
        let _ = state.speleodb_project_access_at(path.to_string_lossy().into_owned(), false);
    }),
    ("background re-verify", |state, _| {
        let _ = reverify(state);
    }),
    ("refused Start Editing", |state, _| {
        let _ = state.speleodb_start_editing();
    }),
];

/// Every way to leave the project, or the account.
type Exit = fn(&AppState, &Path);
const EXITS: [(&str, Exit); 6] = [
    ("Close", |state, _| {
        let closed = state.speleodb_close_releasing_lock();
        assert!(closed.success, "the close is not held up: {closed:?}");
        assert_eq!(closed.lock_release, None, "there was nothing to hand back");
        assert!(state.get_project_state().is_none(), "closed");
    }),
    ("Switch or Quit", |state, _| {
        let settled = state.speleodb_settle_open_lock(true);
        assert!(settled.success, "nothing to ask about: {settled:?}");
        assert_eq!(settled.lock_release, None);
    }),
    ("process exit", |state, _| {
        state.speleodb_release_held_lock_bounded(Duration::from_secs(5));
    }),
    ("Disconnect", |state, _| {
        let _ = state.speleodb_logout();
    }),
    ("Unlink", |state, _| {
        state.speleodb_unlink().expect("unlink");
    }),
    ("cleanup after a plain close", |state, _| {
        assert!(state.close_project().success);
        let _ = state.speleodb_link_status();
    }),
];

#[test]
fn no_exit_releases_the_lock_taken_after_ours_was_confirmed_gone() {
    for (read_name, read) in READS {
        for (exit_name, exit) in EXITS {
            with_isolated_config(|| {
                let case = format!("{read_name}, then {exit_name}");
                let temp = tempfile::tempdir().expect("temp");
                let (endpoint, remote) = server();
                let (state, path) = editing(temp.path(), &endpoint);
                set(&remote, |r| {
                    r.holder = None;
                    r.acquire_status = Some(403);
                });
                read(&state, &path);
                assert!(!state.edit_enabled(), "{case}: editing stopped");
                assert!(!state.speleodb_holds_claim(ID), "{case}: the claim is over");
                // The shell is told so, even by a status that gets no answer.
                set(&remote, |r| r.offline = true);
                let told = state.speleodb_link_status().expect("status").lock_lost;
                set(&remote, |r| r.offline = false);
                assert_eq!(told, Some(true), "{case}");

                b_takes_the_lock(&remote);
                exit(&state, &path);

                assert_eq!(sent(&remote, "/release/"), 0, "{case}");
                assert_eq!(holder(&remote).as_deref(), Some(ME), "{case}: B edits on");
            });
        }
    }
}

#[test]
fn no_exit_needs_the_network_for_a_lock_confirmed_gone() {
    for taken_by in [None, Some(OTHER.to_owned())] {
        for (exit_name, exit) in EXITS {
            with_isolated_config(|| {
                let temp = tempfile::tempdir().expect("temp");
                let (endpoint, remote) = server();
                let (state, path) = editing(temp.path(), &endpoint);
                set(&remote, |r| r.holder.clone_from(&taken_by));
                state.speleodb_link_status().expect("status");
                set(&remote, |r| {
                    r.offline = true;
                    r.lines.clear();
                });
                exit(&state, &path);
                assert_eq!(
                    remote.lock().expect("remote").lines,
                    Vec::<String>::new(),
                    "{exit_name}: SpeleoDB is not even asked"
                );
            });
        }
    }
}

#[test]
fn an_answer_that_proves_nothing_keeps_the_claim_for_the_next_exit() {
    // (what SpeleoDB answers, whether editing goes on)
    type Change = fn(&mut Remote);
    let answers: [(&str, Change, bool); 5] = [
        ("no reply", |r| r.offline = true, true),
        ("a 503", |r| r.read_status = Some(503), true),
        ("a 404", |r| r.read_status = Some(404), true),
        ("a 403", |r| r.read_status = Some(403), false),
        (
            "our lock, the write permission gone",
            |r| r.permission = "READ_ONLY",
            false,
        ),
    ];
    for (case, change, editing_on) in answers {
        with_isolated_config(|| {
            let temp = tempfile::tempdir().expect("temp");
            let (endpoint, remote) = server();
            let (state, _path) = editing(temp.path(), &endpoint);
            set(&remote, change);
            let _ = state.speleodb_link_status();
            assert!(state.speleodb_holds_claim(ID), "{case}: the claim stays");
            assert_eq!(state.edit_enabled(), editing_on, "{case}");

            // Back in reach: the lock is still ours, and the close hands it back.
            set(&remote, |r| {
                r.offline = false;
                r.read_status = None;
            });
            let closed = state.speleodb_close_releasing_lock();
            assert_eq!(
                closed.lock_release,
                Some(LockReleaseOutcome::Released),
                "{case}"
            );
            assert_eq!(sent(&remote, "/release/"), 1, "{case}");
            assert_eq!(holder(&remote), None, "{case}");
        });
    }
}

#[test]
fn an_old_answer_never_ends_a_lock_acquired_while_it_was_on_its_way() {
    let slow_reads: [(&str, &'static str, Read); 3] = [
        ("project listing", "/projects/", |state, _| {
            let _ = state.speleodb_list_projects();
        }),
        ("file access", ID, |state, path| {
            let _ = state.speleodb_project_access_at(path.to_string_lossy().into_owned(), false);
        }),
        ("background re-verify", ID, |state, _| {
            assert_eq!(reverify(state), None, "the edit in hand is not refused");
        }),
    ];
    for (case, held_up, read) in slow_reads {
        with_isolated_config(|| {
            let temp = tempfile::tempdir().expect("temp");
            let (endpoint, remote) = server();
            let (state, path) = editing(temp.path(), &endpoint);
            set(&remote, |r| r.holder = None);
            // The reply says "free". Before it arrives, A acquires the lock again.
            let (a, b) = (Arc::clone(&state), Arc::clone(&remote));
            hold_up(&remote, held_up, move || {
                set(&b, |r| r.holder = Some(ME.to_owned()));
                // As Start Editing leaves the slot when a verdict was collected
                // before its commit: the tag alone has to tell the two apart.
                let pending = a.speleodb_reverify.lock().expect("slot").take();
                acquire(&a);
                *a.speleodb_reverify.lock().expect("slot") = pending;
            });
            read(&state, &path);
            assert!(state.edit_enabled(), "{case}: the new session edits on");
            assert!(state.speleodb_holds_claim(ID), "{case}");

            let closed = state.speleodb_close_releasing_lock();
            assert_eq!(closed.lock_release, Some(LockReleaseOutcome::Released));
            assert_eq!(holder(&remote), None, "{case}: and its lock is handed back");
        });
    }
}

#[test]
fn an_old_answer_never_ends_the_pointer_a_failed_start_editing_leaves() {
    // The listing leaves while A's lock is free. A asks for it again; the request
    // lands, but neither its reply nor the holder read after it arrives, so A keeps
    // its claim as the pointer to a lock it may hold. The old listing must not take
    // that pointer away.
    with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let (endpoint, remote) = server();
        let (state, _path) = editing(temp.path(), &endpoint);
        state.speleodb_shut_edit_gate();
        set(&remote, |r| r.holder = None);
        let (a, b) = (Arc::clone(&state), Arc::clone(&remote));
        hold_up(&remote, "/projects/", move || {
            set(&b, |r| r.offline = true);
            assert!(a.speleodb_start_editing().is_err());
            set(&b, |r| {
                r.offline = false;
                r.holder = Some(ME.to_owned());
            });
        });
        state.speleodb_list_projects().expect("listing");
        assert!(state.speleodb_holds_claim(ID), "the pointer stays");
        let closed = state.speleodb_close_releasing_lock();
        assert_eq!(closed.lock_release, Some(LockReleaseOutcome::Released));
        assert_eq!(holder(&remote), None);
    });
}

#[test]
fn a_close_waiting_behind_the_read_that_finds_the_lock_gone_sends_no_release() {
    // The status read has left and holds the lock-ops span; A closes meanwhile, so
    // the claim is already out of the list and the release waits its turn. The
    // answer says "free", B takes the lock, and only then does the release run.
    with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let (endpoint, remote) = server();
        let (state, _path) = editing(temp.path(), &endpoint);
        set(&remote, |r| r.holder = None);
        let (closing, closed) = std::sync::mpsc::channel();
        let (a, b) = (Arc::clone(&state), Arc::clone(&remote));
        hold_up(&remote, ID, move || {
            let closer = Arc::clone(&a);
            std::thread::spawn(move || {
                let _ = closing.send(closer.speleodb_close_releasing_lock());
            });
            let deadline = Instant::now() + Duration::from_secs(10);
            while a.speleodb_holds_claim(ID) {
                assert!(Instant::now() < deadline, "the close captured the claim");
                std::thread::sleep(Duration::from_millis(5));
            }
            b_takes_the_lock(&b);
        });
        let _ = state.speleodb_link_status();
        let closed = closed
            .recv_timeout(Duration::from_secs(15))
            .expect("the close answered");
        assert!(closed.success, "{closed:?}");
        assert_eq!(closed.lock_release, Some(LockReleaseOutcome::NotHeld));
        assert_eq!(sent(&remote, "/release/"), 0);
        assert_eq!(holder(&remote).as_deref(), Some(ME), "B edits on");
        assert!(!state.speleodb_holds_claim(ID), "and nothing is put back");
    });
}

#[test]
fn a_sign_out_release_captured_before_the_loss_is_stood_down() {
    // Changing the SpeleoDB instance captures the release, then sends it later.
    with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let (endpoint, remote) = server();
        let (state, _path) = editing(temp.path(), &endpoint);
        let captured = state
            .speleodb_logout_drop_gates_deferring_release()
            .expect("a lock to hand back");
        set(&remote, |r| r.holder = None);
        state.speleodb_list_projects().expect("listing");
        b_takes_the_lock(&remote);

        assert!(state.speleodb_release_best_effort(&captured), "settled");
        assert_eq!(sent(&remote, "/release/"), 0);
        assert_eq!(holder(&remote).as_deref(), Some(ME));
    });
}

#[test]
fn reopening_does_not_take_over_the_session_that_locked_after_ours_was_gone() {
    // The automatic Start Editing after an open stops at a lock this run never
    // claimed. A stale claim used to pass for one, and A edited under B's lock.
    with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let (endpoint, remote) = server();
        let (state, path) = editing(temp.path(), &endpoint);
        set(&remote, |r| r.holder = None);
        state.speleodb_link_status().expect("status");
        b_takes_the_lock(&remote);
        assert!(state.speleodb_close_releasing_lock().success);
        assert!(state.open_project(path).success);

        let resumed = state.speleodb_start_editing_after_open().expect("answers");
        assert!(
            matches!(&resumed, StartEditingResult::LockedBy { email: Some(email) } if email == ME),
            "{resumed:?}"
        );
        assert!(!state.edit_enabled());
        assert_eq!(sent(&remote, "/acquire/"), 0, "nothing is taken over");

        // Resume editing is the user's own decision, and claims no authorship of
        // what B did under that lock.
        let resumed = state.speleodb_start_editing().expect("answers");
        assert!(
            matches!(resumed, StartEditingResult::Editing),
            "{resumed:?}"
        );
        assert!(state.edit_enabled());
        let status = state.speleodb_link_status().expect("status");
        assert_eq!(status.lock_lost, None, "a new session has lost nothing");
        assert!(
            !state.speleodb_lock_acquired_here(ID),
            "B took this lock, not this computer"
        );
    });
}

#[test]
fn the_listing_ends_a_kept_claim_on_a_closed_project() {
    // "Close and keep the lock", then the lock is handed back on the website. The
    // kept claim guards nothing any more.
    with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let (endpoint, remote) = server();
        let (state, path) = editing(temp.path(), &endpoint);
        assert!(state.speleodb_settle_open_lock(false).success);
        assert!(state.close_project().success);
        state.speleodb_list_projects().expect("listing");
        assert!(state.speleodb_claim_is_kept(ID), "still held: still kept");

        set(&remote, |r| r.holder = None);
        state.speleodb_list_projects().expect("listing");
        assert!(!state.speleodb_holds_claim(ID));

        b_takes_the_lock(&remote);
        assert!(state.open_project(path).success);
        assert!(matches!(
            state.speleodb_start_editing_after_open(),
            Ok(StartEditingResult::LockedBy { .. })
        ));
        assert!(state.speleodb_close_releasing_lock().success);
        assert_eq!(sent(&remote, "/release/"), 0);
    });
}

#[test]
fn a_listing_that_does_not_say_who_holds_the_lock_proves_nothing() {
    for unreadable in [
        serde_json::json!({ "holder": "a shape this build does not know" }),
        serde_json::json!(7),
    ] {
        with_isolated_config(|| {
            let temp = tempfile::tempdir().expect("temp");
            let (endpoint, remote) = server();
            let (state, _path) = editing(temp.path(), &endpoint);
            set(&remote, |r| r.listed_lock = Some(unreadable.clone()));
            state.speleodb_list_projects().expect("listing");
            assert!(
                state.edit_enabled() && state.speleodb_holds_claim(ID),
                "{unreadable}"
            );
        });
    }
}

#[test]
fn a_loss_ends_only_this_accounts_claim_on_this_project() {
    with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let (endpoint, remote) = server();
        let (state, _path) = editing(temp.path(), &endpoint);
        state.speleodb_record_unbound_claim(ELSEWHERE_ID);
        let sign_in = |email: &str| {
            state.speleodb_session_lock().expect("session").email = Some(email.to_owned());
        };
        sign_in(OTHER);
        state.speleodb_record_unbound_claim(ID);
        sign_in(ME);

        set(&remote, |r| r.holder = None);
        state.speleodb_link_status().expect("status");
        state.speleodb_list_projects().expect("listing");

        assert!(!state.speleodb_holds_claim(ID));
        assert!(
            state.speleodb_holds_claim(ELSEWHERE_ID),
            "the listing does not mention this project, so says nothing about it"
        );
        sign_in(OTHER);
        assert!(
            state.speleodb_holds_claim(ID),
            "another account's claim is not this answer's business"
        );
    });
}

#[test]
fn the_reverify_verdict_refuses_the_edit_and_ends_the_claim() {
    with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let (endpoint, remote) = server();
        let (state, _path) = editing(temp.path(), &endpoint);
        set(&remote, |r| r.holder = Some(OTHER.to_owned()));
        let refused = reverify(&state).expect("the edit in hand is refused");
        assert!(
            refused.starts_with(EDIT_REVERIFY_DIVERGED_CODE),
            "{refused}"
        );
        assert!(!state.edit_enabled() && !state.speleodb_holds_claim(ID));
    });
}

#[test]
fn unuploaded_work_survives_the_loss_and_the_close_after_it() {
    with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let (endpoint, remote) = server();
        let (state, path) = editing(temp.path(), &endpoint);
        state.mark_remote_dirty();
        set(&remote, |r| r.holder = None);
        state.speleodb_link_status().expect("status");
        b_takes_the_lock(&remote);

        assert!(state.speleodb_close_releasing_lock().success);
        assert_eq!(sent(&remote, "/release/"), 0);
        assert!(!state.speleodb_holds_claim(ID));
        assert!(
            super::stalx_fixtures::link_on_disk(&path)
                .expect("link")
                .has_unpushed_edits,
            "the work is still marked as not uploaded"
        );
    });
}

#[test]
fn an_upload_stops_when_the_lock_goes_after_its_ownership_check() {
    with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let (endpoint, remote) = server();
        let (state, _path) = editing(temp.path(), &endpoint);
        state.mark_remote_dirty();
        // The ownership check still sees our lock; the next project read does not.
        set(&remote, |r| r.after_reads = Some((1, None)));

        let refused = state.speleodb_push_only(None).expect_err("refused");
        assert!(
            refused.message.starts_with("the editing lock"),
            "said as it is, not as a filesystem error: {}",
            refused.message
        );

        assert_eq!(sent(&remote, "/upload/"), 0, "nothing goes up without it");
        assert!(!state.edit_enabled() && !state.speleodb_holds_claim(ID));
        assert!(
            state.speleodb_open_link().expect("link").has_unpushed_edits,
            "the work is kept"
        );
    });
}

#[test]
fn a_failed_switch_to_read_only_does_not_reopen_editing_over_a_lost_lock() {
    // The release fails, which gives the session its editing back - unless the
    // listing has said in the meantime that the lock is gone.
    with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let (endpoint, remote) = server();
        let (state, path) = editing(temp.path(), &endpoint);
        let context = state
            .speleodb_project_access_at(path.to_string_lossy().into_owned(), true)
            .expect("access")
            .and_then(|access| access.release_context);
        set(&remote, |r| r.release_status = Some(503));
        let (a, b) = (Arc::clone(&state), Arc::clone(&remote));
        // The listing left before the switch; its answer lands during the release.
        let watches = {
            let (endpoint, token) = state.speleodb_active_token().expect("token");
            state.speleodb_watch_account_locks(&endpoint, &token)
        };
        hold_up(&remote, "/release/", move || {
            set(&b, |r| r.holder = Some(ME.to_owned()));
            for watch in &watches {
                a.speleodb_settle_lock_watch(watch, None);
            }
        });
        assert!(state.speleodb_release_current_lock(context).is_err());
        assert!(!state.edit_enabled(), "editing stays off");
        assert!(!state.speleodb_holds_claim(ID), "and nothing is put back");
    });
}

#[test]
fn taking_the_speleodb_version_holds_the_lock_ops_span() {
    // Its holder read decides whether editing goes on, so no Start Editing may
    // acquire between that read and the reload.
    with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let (endpoint, remote) = server();
        let (state, _path) = editing(temp.path(), &endpoint);
        let excluded = Arc::new(Mutex::new(None));
        let (a, saw) = (Arc::clone(&state), Arc::clone(&excluded));
        hold_up(&remote, "/revisions/", move || {
            *saw.lock().expect("saw") = Some(a.speleodb_lock_ops.try_lock().is_err());
        });
        let _ = state.speleodb_take_remote(state.speleodb_consent_context().as_ref());
        assert_eq!(*excluded.lock().expect("saw"), Some(true));
    });
}

/// Every production read of a project's lock takes down the claim it is about
/// first. The release's own holder check is the exception: its caller has already
/// taken the claim out. A new read site that ignores what it learned brings #840 S2
/// back.
#[test]
fn every_read_of_the_lock_settles_the_claim_it_is_about() {
    let mut reads = 0;
    for (file, source) in super::tests_support::speleodb_prod_sources() {
        if file == "speleodb_lock_release.rs" {
            continue;
        }
        let code: String = source
            .split("\n#[cfg(test)]\n")
            .next()
            .expect("production region")
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .flat_map(|line| [line, "\n"])
            .collect();
        for needle in ["client::get_project", "client::list_projects("] {
            for (at, _) in code.match_indices(needle) {
                reads += 1;
                let before: Vec<&str> = code[..at].lines().rev().take(14).collect();
                assert!(
                    before.iter().any(|line| line.contains("speleodb_watch_"))
                        && code.contains("speleodb_settle_lock_watch("),
                    "{file}: `{needle}` whose answer settles no claim"
                );
            }
        }
    }
    assert_eq!(reads, 8, "a new read of the lock: settle it, then count it");
}
