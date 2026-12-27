//! Two sessions of ONE account against one loopback SpeleoDB (fuzzer finding
//! R3, same-account-overwrite). SpeleoDB locks are per account, so both
//! sessions hold the project's lock and the server cannot tell them apart: the
//! only thing between session B's upload and session A's revision is the
//! client's own check that the server's HEAD is still the copy's BASE.
//!
//! Each session is its own `AppState` on its own thread, with its own cache
//! root and config, as two machines would be. The server keeps a real history:
//! every upload it accepts lands as a new revision on top of the tip, authored
//! by the account, with the description it carried.
//!
//! All data is synthetic: the project is built by the encoder, the server is a
//! loopback listener.

use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use super::speleodb_local_state::{cache_path_in, TestCacheRoot};
use super::stalx_fixtures::{extras_for, line_survey, link_on_disk, write_file};
use super::AppState;
use crate::core::Command;
use crate::models::{SpeleoLink, UndoMode};
use crate::speleodb::auth::TokenStore;
use crate::speleodb::{DoneResult, PushResult};

const ID: &str = "11111111-1111-1111-1111-111111111111";
const ME: &str = "diver@example.com";
/// The revision both sessions downloaded.
const BASE: &str = "base000";

/// One revision on the loopback server.
#[derive(Clone, Debug)]
struct Rev {
    id: String,
    parent: Option<String>,
    message: String,
}

/// How the server answers the next upload.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Next {
    /// Land it and answer 200 with its revision.
    #[default]
    Accept,
    /// Land it, then drop the connection without an answer: the upload is
    /// on the server, the client cannot know.
    LandSilently,
    /// Drop the connection before landing anything: an unanswered upload that
    /// made no revision.
    DropUnlanded,
    /// Land nothing of this upload and answer 304 (its content is HEAD's), after
    /// landing `meanwhile` if it is set.
    NotModified,
}

/// The server's state, shared with the test.
#[derive(Default)]
struct Remote {
    /// Oldest first.
    history: Vec<Rev>,
    holder: Option<String>,
    /// Every upload request, whole.
    uploads: Vec<String>,
    lines: Vec<String>,
    next: Next,
    /// Lands just before the next accepted upload does: another session's
    /// revision, pushed while that upload was on its way (the lost race).
    meanwhile: Option<String>,
    minted: u32,
    /// Answer a release with this status instead of releasing.
    release_status: Option<u16>,
    /// The `.stalx` each accepted upload carried, by the revision it made: what
    /// a download of that revision serves (Take the SpeleoDB version).
    files: std::collections::HashMap<String, String>,
    /// Drop every project read (the holder read) without a reply.
    drop_project_reads: bool,
    /// Go away between the push's last read and its upload: the server stops
    /// listening, so the upload's connection is refused and nothing of it is
    /// sent (S8). It listens again on the same port once this is `Back`.
    outage: Outage,
}

/// [`Remote::outage`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Outage {
    #[default]
    None,
    /// Set by the test: start one at the next push.
    BeforeTheNextUpload,
    /// Not listening.
    Away,
}

/// End the outage and wait until the server listens again.
fn reconnect(remote: &Shared, endpoint: &str) {
    remote.lock().expect("remote").outage = Outage::None;
    let address = endpoint.trim_start_matches("http://");
    for _ in 0..500 {
        if std::net::TcpStream::connect(address).is_ok() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    panic!("the server did not come back");
}

impl Remote {
    fn tip(&self) -> Option<String> {
        self.history.last().map(|r| r.id.clone())
    }

    fn land(&mut self, message: &str) -> String {
        self.minted += 1;
        // Hex, as SpeleoDB's are: a download names its revision, and the client
        // refuses an id that is not one.
        let id = format!("fed{:04}", self.minted);
        let parent = self.tip();
        self.history.push(Rev {
            id: id.clone(),
            parent,
            message: message.to_owned(),
        });
        id
    }

    fn commits_json(&self) -> String {
        let commits: Vec<_> = self
            .history
            .iter()
            .rev()
            .map(|r| {
                serde_json::json!({
                    "id": r.id,
                    "parent_ids": r.parent.iter().collect::<Vec<_>>(),
                    "author_email": ME,
                    "message": r.message,
                })
            })
            .collect();
        serde_json::json!({ "commits": commits }).to_string()
    }
}

type Shared = Arc<Mutex<Remote>>;

/// The upload's description: the multipart `message` part.
fn upload_message(request: &str) -> String {
    request
        .split("name=\"message\"")
        .nth(1)
        .and_then(|part| part.split_once("\r\n\r\n"))
        .and_then(|(_, rest)| rest.split_once("\r\n--"))
        .map(|(message, _)| message.to_owned())
        .unwrap_or_default()
}

/// The `.stalx` an upload carries: its file part, from the first member to the
/// end marker.
fn upload_file(request: &str) -> String {
    let start = request.find("{\"format\":\"stalx\"").unwrap_or(0);
    let marker = "\"end\":true}\n";
    let end = request
        .find(marker)
        .map_or(request.len(), |at| at + marker.len());
    request.get(start..end).unwrap_or_default().to_owned()
}

/// A loopback SpeleoDB whose history starts at [`BASE`] and whose lock the
/// account [`ME`] holds.
fn server() -> (String, Shared) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let port = listener.local_addr().expect("addr").port();
    let remote = Arc::new(Mutex::new(Remote {
        history: vec![Rev {
            id: BASE.to_owned(),
            parent: None,
            message: "First survey".to_owned(),
        }],
        holder: Some(ME.to_owned()),
        ..Remote::default()
    }));
    let shared = Arc::clone(&remote);
    std::thread::spawn(move || {
        let mut listening = Some(listener);
        loop {
            // Away: wait for the test to end the outage, then listen again.
            let Some(listener) = listening.as_ref() else {
                if shared.lock().is_ok_and(|r| r.outage == Outage::None) {
                    listening = std::net::TcpListener::bind(("127.0.0.1", port)).ok();
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
                continue;
            };
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let request = read_request(&mut stream);
            let line = request.lines().next().unwrap_or_default().to_owned();
            let Ok(mut remote) = shared.lock() else {
                return;
            };
            // The project read right after the history read is the push's last
            // request before the upload (the name fold). Stop listening before
            // answering it, so the upload cannot connect.
            let last_read = line.starts_with("GET")
                && !line.contains("/revisions/")
                && remote
                    .lines
                    .last()
                    .is_some_and(|l| l.contains("/revisions/"));
            if remote.outage == Outage::BeforeTheNextUpload && last_read {
                remote.outage = Outage::Away;
                listening = None;
            }
            remote.lines.push(line.clone());
            let mutex = remote
                .holder
                .as_ref()
                .map_or_else(|| "null".to_owned(), |h| format!(r#"{{"user":"{h}"}}"#));
            let project = super::tests_support::sdk_fixture(&format!(
                r#"{{"id":"{ID}","name":"Remote","permission":"READ_AND_WRITE","active_mutex":{mutex}}}"#
            ));
            let mut kind = "application/json";
            let (status, body) = if line.contains("/user/") {
                (
                    200,
                    super::tests_support::sdk_fixture(&format!(r#"{{"email":"{ME}"}}"#)),
                )
            } else if line.contains("/revisions/") {
                (
                    200,
                    super::tests_support::sdk_fixture(&remote.commits_json()),
                )
            } else if line.contains("/download/") {
                // The revision the download names, as its upload carried it.
                let named = remote
                    .files
                    .iter()
                    .find(|(id, _)| line.contains(id.as_str()))
                    .map(|(_, file)| file.clone());
                match named {
                    Some(file) => {
                        kind = "application/octet-stream";
                        (200, file)
                    }
                    None => (404, r#"{"detail":"No such revision."}"#.to_owned()),
                }
            } else if line.contains("/upload/") {
                remote.uploads.push(request.clone());
                let next = std::mem::take(&mut remote.next);
                if next == Next::DropUnlanded {
                    continue;
                }
                if let Some(message) = remote.meanwhile.take() {
                    remote.land(&message);
                }
                if next == Next::NotModified {
                    drop(remote);
                    let _ = stream.write_all(
                        b"HTTP/1.1 304 Not Modified\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                    let _ = stream.flush();
                    continue;
                }
                let landed = remote.land(&upload_message(&request));
                remote.files.insert(landed.clone(), upload_file(&request));
                if next == Next::LandSilently {
                    continue;
                }
                (
                    200,
                    format!(
                        r#"{{"project":{project},"hexsha":"{landed}","files":["project.stalx"],"message":"Saved","browser_url":null}}"#
                    ),
                )
            } else if let (true, Some(status)) = (line.contains("/release/"), remote.release_status)
            {
                (status, r#"{"detail":"Synthetic failure."}"#.to_owned())
            } else if line.contains("/release/") {
                remote.holder = None;
                (
                    200,
                    super::tests_support::sdk_fixture(&format!(
                        r#"{{"id":"{ID}","name":"Remote","permission":"READ_AND_WRITE"}}"#
                    )),
                )
            } else if line.contains("/acquire/") {
                remote.holder = Some(ME.to_owned());
                (200, project)
            } else if remote.drop_project_reads && line.starts_with("GET") {
                continue;
            } else {
                (200, project)
            };
            drop(remote);
            let reply = format!(
                "HTTP/1.1 {status} Test\r\nContent-Type: {kind}\r\nContent-Length: {}\r\n\
                 Connection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(reply.as_bytes());
            let _ = stream.flush();
        }
    });
    (format!("http://127.0.0.1:{port}"), remote)
}

/// One whole request (headers and the `Content-Length` body).
fn read_request(stream: &mut std::net::TcpStream) -> String {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
    let mut request = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    while let Ok(count) = stream.read(&mut chunk) {
        if count == 0 {
            break;
        }
        request.extend_from_slice(chunk.get(..count).unwrap_or_default());
        if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&request[..end]).to_lowercase();
            let length = headers
                .lines()
                .find_map(|l| {
                    l.strip_prefix("content-length:")
                        .and_then(|v| v.trim().parse::<usize>().ok())
                })
                .unwrap_or(0);
            if request.len() >= end + 4 + length {
                break;
            }
        }
    }
    String::from_utf8_lossy(&request).into_owned()
}

type Job = Box<dyn FnOnce(&AppState) + Send>;

/// One session of the account: an `AppState` on a thread of its own, with its
/// own cache root and config (both are per thread in tests), editing the
/// project it downloaded at [`BASE`].
struct Session {
    jobs: Option<mpsc::Sender<Job>>,
    worker: Option<std::thread::JoinHandle<()>>,
    path: PathBuf,
}

impl Session {
    fn start(root: &Path, endpoint: &str) -> Self {
        let (jobs, inbox) = mpsc::channel::<Job>();
        let root = root.to_path_buf();
        let path = cache_path_in(&root, ID);
        let endpoint = endpoint.to_owned();
        let worker = std::thread::spawn(move || {
            crate::test_helpers::with_isolated_config(|| {
                let _cache = TestCacheRoot::set(&root);
                let state = editing(&root, &endpoint);
                for job in inbox {
                    job(&state);
                }
            });
        });
        Self {
            jobs: Some(jobs),
            worker: Some(worker),
            path,
        }
    }

    /// Run `f` on this session's thread and wait for its answer.
    fn run<R: Send + 'static>(&self, f: impl FnOnce(&AppState) -> R + Send + 'static) -> R {
        let (answer, reply) = mpsc::channel();
        self.jobs
            .as_ref()
            .expect("session open")
            .send(Box::new(move |state: &AppState| {
                let _ = answer.send(f(state));
            }))
            .expect("session alive");
        reply
            .recv()
            .expect("the session answered (see its panic above)")
    }

    /// The link as this session's copy holds it on disk.
    fn link_on_disk(&self) -> SpeleoLink {
        link_on_disk(&self.path).expect("linked")
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        drop(self.jobs.take());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

/// A Full-mode linked copy at its cache path under `root`, at [`BASE`], open in
/// a signed-in edit session against `endpoint`.
fn editing(root: &Path, endpoint: &str) -> AppState {
    let path = cache_path_in(root, ID);
    let link = SpeleoLink {
        endpoint: endpoint.to_owned(),
        project_id: ID.to_owned(),
        project_name: "Remote".to_owned(),
        base_commit_sha: Some(BASE.to_owned()),
        has_unpushed_edits: false,
        last_edit_at: None,
        last_verify_at: Some(chrono::Utc::now().to_rfc3339()),
        undo_mode: Some(UndoMode::Full),
    };
    write_file(&path, &line_survey("Remote"), &extras_for(Some(&link)));
    let state = AppState::new().expect("state");
    assert!(state.open_project(path).success, "open the cache copy");
    {
        let mut session = state.speleodb.lock().expect("session");
        session.endpoint = Some(endpoint.to_owned());
        session.email = Some(ME.to_owned());
        session.token_store = TokenStore::from_in_memory_token("tok-1");
        session.rehydrate_attempted = true;
    }
    state.set_edit_enabled(true);
    state.speleodb_note_lock_acquired(Some(ID));
    state
}

/// An edit: reverse the fixture's line.
fn edit(state: &AppState) {
    let line_id = state
        .get_project_state()
        .expect("open")
        .lines()
        .first()
        .expect("the fixture line")
        .id;
    let result = state.execute(Command::ReverseLine {
        line_id,
        swap_left_right: false,
    });
    assert!(result.success, "{:?}", result.error);
}

/// Take the SpeleoDB version, agreed to over the project as it is now.
fn take_remote(
    state: &AppState,
) -> Result<crate::speleodb::TakeRemoteResult, crate::speleodb::SpeleoErrorDto> {
    state.speleodb_take_remote(state.speleodb_consent_context().as_ref())
}

fn push(message: &'static str) -> impl FnOnce(&AppState) -> PushResult + Send + 'static {
    move |state| {
        edit(state);
        state
            .speleodb_push_only(Some(message.to_owned()))
            .expect("the push answers")
    }
}

#[test]
fn a_second_session_of_the_same_account_is_refused_and_uploads_nothing() {
    // The fuzzer's R3 trace. Both sessions hold the lock (it is the account's).
    // A uploads; B, still on BASE, then uploads too. B's upload must not land:
    // its copy does not have A's work, so the server's HEAD would silently lose
    // it (only the history would still hold it). B is told through the
    // divergence prompt, keeps its work, its lock and its BASE.
    // Injection: let `classify_ancestry` take every commit the account authored
    // as this session's own (the old authorship shortcut) and B's push adopts
    // A's revision and uploads over it (two uploads, B on top).
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    let b = Session::start(&temp.path().join("b"), &endpoint);

    let pushed = a.run(push("From A"));
    assert!(matches!(pushed, PushResult::Pushed { .. }), "{pushed:?}");
    let a_head = remote.lock().expect("remote").tip();
    assert_ne!(a_head.as_deref(), Some(BASE), "A's revision landed");

    let refused = b.run(push("From B"));
    assert!(
        matches!(refused, PushResult::DivergenceNeeded),
        "B is refused: {refused:?}"
    );
    let done = b.run(|state| {
        state
            .speleodb_done(Some("From B".to_owned()))
            .expect("Done answers")
    });
    assert!(
        matches!(done, DoneResult::DivergenceNeeded),
        "Done (the close, quit and sign-out uploads) is refused the same way: {done:?}"
    );

    {
        let remote = remote.lock().expect("remote");
        assert_eq!(remote.uploads.len(), 1, "nothing of B's was uploaded");
        assert_eq!(remote.tip(), a_head, "A's revision is still HEAD");
        assert!(
            !remote.lines.iter().any(|l| l.contains("/release/")),
            "B kept its lock"
        );
    }
    let on_disk = b.link_on_disk();
    assert!(on_disk.has_unpushed_edits, "B's work is still un-uploaded");
    assert_eq!(
        on_disk.base_commit_sha.as_deref(),
        Some(BASE),
        "BASE unchanged"
    );
    let (editing, can_undo) = b.run(|state| (state.edit_enabled(), state.can_undo()));
    assert!(editing && can_undo, "B keeps its lock and its history");
}

#[test]
fn our_own_unanswered_upload_is_adopted_on_the_retry() {
    // The recovery the authorship test was there for (#193) still works: an
    // upload of THIS session whose answer was lost did land, so the retry adopts
    // it and uploads on top instead of calling the user's own revision a
    // conflict.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);

    remote.lock().expect("remote").next = Next::LandSilently;
    let lost = a.run(push("From A"));
    assert!(
        matches!(lost, PushResult::PushUnconfirmed { .. }),
        "{lost:?}"
    );
    let first = remote.lock().expect("remote").tip();
    assert_ne!(first.as_deref(), Some(BASE), "the unanswered upload landed");

    let retried = a.run(|state| {
        state
            .speleodb_push_only(Some("From A".to_owned()))
            .expect("the retry answers")
    });
    assert!(
        matches!(retried, PushResult::Pushed { .. }),
        "our own landed upload is adopted, not a conflict: {retried:?}"
    );
    let head = {
        let remote = remote.lock().expect("remote");
        assert_eq!(remote.uploads.len(), 2);
        let top = remote.history.last().expect("history");
        assert_eq!(top.parent, first, "the retry landed on top of our own");
        remote.tip()
    };
    let on_disk = a.link_on_disk();
    assert_eq!(on_disk.base_commit_sha, head);
    assert!(!on_disk.has_unpushed_edits);
}

#[test]
fn an_unanswered_upload_is_no_licence_to_adopt_another_sessions_revision() {
    // B's upload dropped before it landed, and A pushed meanwhile: one revision
    // of the account on BASE, exactly where B's own would be. It is not B's (it
    // carries A's description), so B's retry must be refused, not adopt it and
    // land over it.
    // Injection: drop the description test from the unanswered-upload match in
    // `classify_ancestry` and the retry uploads (three uploads).
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    let b = Session::start(&temp.path().join("b"), &endpoint);

    remote.lock().expect("remote").next = Next::DropUnlanded;
    let dropped = b.run(push("From B"));
    assert!(
        matches!(dropped, PushResult::PushUnconfirmed { .. }),
        "{dropped:?}"
    );
    assert_eq!(remote.lock().expect("remote").tip().as_deref(), Some(BASE));

    let pushed = a.run(push("From A"));
    assert!(matches!(pushed, PushResult::Pushed { .. }), "{pushed:?}");
    let a_head = remote.lock().expect("remote").tip();

    let retried = b.run(|state| {
        state
            .speleodb_push_only(Some("From B".to_owned()))
            .expect("the retry answers")
    });
    assert!(
        matches!(retried, PushResult::DivergenceNeeded),
        "A's revision is not B's unanswered upload: {retried:?}"
    );
    let remote = remote.lock().expect("remote");
    assert_eq!(remote.uploads.len(), 2, "B's retry uploaded nothing");
    assert_eq!(remote.tip(), a_head);
    drop(remote);
    assert_eq!(b.link_on_disk().base_commit_sha.as_deref(), Some(BASE));
}

/// B's push whose upload could not connect: nothing of it was sent.
fn push_into_an_outage(b: &Session, remote: &Shared, message: &'static str) {
    remote.lock().expect("remote").outage = Outage::BeforeTheNextUpload;
    let refused = b.run(move |state| {
        edit(state);
        state.speleodb_push_only(Some(message.to_owned()))
    });
    let error = refused.expect_err("an upload that was never sent is a plain failure");
    assert_eq!(
        error.transport,
        Some(crate::speleodb::TransportCause::Refused),
        "{error:?}"
    );
    assert_eq!(
        remote.lock().expect("remote").outage,
        Outage::Away,
        "the push got as far as its upload"
    );
}

#[test]
fn an_upload_that_was_never_sent_is_no_licence_to_adopt_an_identical_looking_revision() {
    // S8 (#840). B's upload could not connect, so nothing of it reached
    // SpeleoDB. A then pushed with the SAME description (the default one, say):
    // on B's BASE, by B's account, in B's words - all an unanswered upload is
    // recognised by. Recorded as unanswered, B's attempt made the retry adopt A's
    // revision and upload over it, and the status call it B's own.
    // Injection: not settling the attempt in the `LandedNothing` arm of
    // `speleodb_upload` makes the retry upload (A's work is no longer HEAD).
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    let b = Session::start(&temp.path().join("b"), &endpoint);

    push_into_an_outage(&b, &remote, "Updated in Stalagmight");
    let (own, editing, can_undo) = b.run(|state| {
        (
            state.speleodb_own_uploads(ID),
            state.edit_enabled(),
            state.can_undo(),
        )
    });
    assert_eq!(own, crate::speleodb::sync::OwnUploads::default());
    assert!(editing && can_undo, "B keeps its lock and its history");
    let on_disk = b.link_on_disk();
    assert!(on_disk.has_unpushed_edits, "B's work is still un-uploaded");
    assert_eq!(on_disk.base_commit_sha.as_deref(), Some(BASE));

    reconnect(&remote, &endpoint);
    let pushed = a.run(push("Updated in Stalagmight"));
    assert!(matches!(pushed, PushResult::Pushed { .. }), "{pushed:?}");
    let a_head = remote.lock().expect("remote").tip();

    let status = b.run(|state| state.speleodb_link_status().expect("status"));
    assert_eq!(
        status.remote_state,
        crate::speleodb::RemoteState::Conflict,
        "{status:?}"
    );
    let retried = b.run(|state| {
        state
            .speleodb_push_only(Some("Updated in Stalagmight".to_owned()))
            .expect("the retry answers")
    });
    assert!(
        matches!(retried, PushResult::DivergenceNeeded),
        "A's revision is not B's: {retried:?}"
    );
    let done = b.run(|state| {
        state
            .speleodb_done(Some("Updated in Stalagmight".to_owned()))
            .expect("Done answers")
    });
    assert!(matches!(done, DoneResult::DivergenceNeeded), "{done:?}");
    let remote = remote.lock().expect("remote");
    assert_eq!(remote.uploads.len(), 1, "only A's upload was ever sent");
    assert_eq!(remote.tip(), a_head, "A's revision is still HEAD");
}

#[test]
fn a_retry_after_an_upload_that_was_never_sent_just_uploads() {
    // S8, nobody else pushed: the retry sends the one upload there is, for Save
    // Changes and for Done (which hands the lock back only then).
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let b = Session::start(&temp.path().join("b"), &endpoint);

    push_into_an_outage(&b, &remote, "From B");
    reconnect(&remote, &endpoint);
    let retried = b.run(|state| {
        state
            .speleodb_push_only(Some("From B".to_owned()))
            .expect("the retry answers")
    });
    assert!(
        matches!(
            retried,
            PushResult::Pushed {
                replaced_revisions: None,
                ..
            }
        ),
        "{retried:?}"
    );

    remote.lock().expect("remote").outage = Outage::BeforeTheNextUpload;
    let refused = b.run(|state| {
        edit(state);
        state.speleodb_done(Some("Finished".to_owned()))
    });
    assert!(refused.is_err(), "{refused:?}");
    assert!(b.run(|state| state.edit_enabled()), "still editing");
    reconnect(&remote, &endpoint);
    {
        let remote = remote.lock().expect("remote");
        assert_eq!(remote.holder.as_deref(), Some(ME), "the lock was kept");
        assert_eq!(remote.uploads.len(), 1);
    }
    let done = b.run(|state| {
        state
            .speleodb_done(Some("Finished".to_owned()))
            .expect("Done answers")
    });
    assert!(matches!(done, DoneResult::Released { .. }), "{done:?}");
    let remote = remote.lock().expect("remote");
    assert_eq!(remote.uploads.len(), 2);
    assert!(remote.holder.is_none());
}

#[test]
fn an_upload_that_was_never_sent_keeps_an_earlier_one_that_may_have_landed() {
    // S8: only the attempt that proved it sent nothing is taken back. U1 landed
    // with its answer lost; the retry U2 could not connect, and U2's push had not
    // adopted U1 yet (SpeleoDB still showed BASE to it: U1 lands late). U1 is
    // still ours to adopt.
    // Injection: settling every unanswered upload when one was never sent turns
    // the last push into DivergenceNeeded.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let b = Session::start(&temp.path().join("b"), &endpoint);

    remote.lock().expect("remote").next = Next::DropUnlanded;
    let lost = b.run(push("U1"));
    assert!(
        matches!(lost, PushResult::PushUnconfirmed { .. }),
        "{lost:?}"
    );
    remote.lock().expect("remote").outage = Outage::BeforeTheNextUpload;
    let offline = b.run(push("U2"));
    assert_eq!(remote.lock().expect("remote").outage, Outage::Away);
    assert!(
        matches!(offline, PushResult::PushUnconfirmed { .. }),
        "U1 may be on SpeleoDB, so the answer is still unknown: {offline:?}"
    );
    let left = b.run(|state| state.speleodb_own_uploads(ID).unanswered);
    assert_eq!(
        left.iter().map(|u| u.message.as_str()).collect::<Vec<_>>(),
        ["U1"]
    );
    let first = {
        let mut remote = remote.lock().expect("remote");
        remote.land("U1")
    };
    reconnect(&remote, &endpoint);

    let retried = b.run(|state| {
        state
            .speleodb_push_only(Some("U3".to_owned()))
            .expect("the retry answers")
    });
    assert!(matches!(retried, PushResult::Pushed { .. }), "{retried:?}");
    let remote = remote.lock().expect("remote");
    let top = remote.history.last().expect("history");
    assert_eq!(top.message, "U3");
    assert_eq!(top.parent.as_deref(), Some(first.as_str()));
}

#[test]
fn an_upload_that_was_never_sent_is_not_unconfirmed_for_one_from_an_older_base() {
    // S8, found in the running app: Publish's first upload lost its answer, and
    // Publish then took SpeleoDB's latest revision as BASE. That upload has
    // nothing to say about the changes made since, so a later one that never
    // connected is a plain failure, not "could not be confirmed".
    // Injection: not comparing the BASE.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let b = Session::start(&temp.path().join("b"), &endpoint);
    b.run(|state| {
        let generation = state.speleodb_session_generation();
        state.speleodb_note_upload_sent(generation, ID, None, "Project Creation");
        state.speleodb_note_upload_unknown(generation, ID, None);
    });
    push_into_an_outage(&b, &remote, "From B");
}

#[test]
fn a_retry_that_was_never_sent_stays_unconfirmed_while_our_upload_may_hold_the_work() {
    // S8. U1 landed with its answer lost; the retry finds it, takes it as BASE,
    // and its own upload cannot connect. SpeleoDB holds the changes, so "still
    // only on this computer" would be false, on that retry and on the next one.
    // Once SpeleoDB confirms the copy (here a 304), an upload of newer changes
    // that never connects is a plain failure again.
    // Injections: not carrying the doubt over the adoption fails the first two
    // assertions; not ending it at the confirmation fails the last push.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let b = Session::start(&temp.path().join("b"), &endpoint);
    let retry = |state: &AppState| state.speleodb_push_only(Some("U1".to_owned()));

    remote.lock().expect("remote").next = Next::LandSilently;
    let lost = b.run(push("U1"));
    assert!(
        matches!(lost, PushResult::PushUnconfirmed { .. }),
        "{lost:?}"
    );
    for attempt in ["adopts U1", "its BASE is U1"] {
        remote.lock().expect("remote").outage = Outage::BeforeTheNextUpload;
        let offline = b.run(retry);
        assert_eq!(
            remote.lock().expect("remote").outage,
            Outage::Away,
            "{attempt}"
        );
        assert!(
            matches!(offline, Ok(PushResult::PushUnconfirmed { .. })),
            "{attempt}: {offline:?}"
        );
        reconnect(&remote, &endpoint);
    }
    assert_eq!(
        b.link_on_disk().base_commit_sha,
        remote.lock().expect("remote").tip()
    );

    remote.lock().expect("remote").next = Next::NotModified;
    let confirmed = b.run(retry);
    assert!(
        matches!(confirmed, Ok(PushResult::Pushed { .. })),
        "{confirmed:?}"
    );
    push_into_an_outage(&b, &remote, "Newer changes");
}

#[test]
fn only_an_upload_proven_to_have_landed_nothing_is_taken_back() {
    // S8, each way an upload can fail. A connection that was never made and a
    // refusal landed nothing; a failure after connecting, a server error and an
    // unreadable reply may have.
    use super::speleodb_push::{failed_upload, FailedUpload};
    use crate::speleodb::{SpeleoDbError, TransportCause};
    for cause in [
        TransportCause::Refused,
        TransportCause::Dropped,
        TransportCause::Timeout,
        TransportCause::Dns,
        TransportCause::Tls,
        TransportCause::Unknown,
    ] {
        for (nothing_sent, expected) in [
            (true, FailedUpload::LandedNothing),
            (false, FailedUpload::Unknown),
        ] {
            let error = SpeleoDbError::Transport {
                cause,
                nothing_sent,
                detail: "synthetic".to_owned(),
            };
            assert_eq!(failed_upload(&error), expected, "{error:?}");
        }
    }
    let status = |status| SpeleoDbError::Status {
        status,
        message: "synthetic".to_owned(),
    };
    for refused in [400, 401, 403, 404, 409, 413, 422, 423, 429] {
        assert_eq!(
            failed_upload(&status(refused)),
            FailedUpload::LandedNothing,
            "{refused}"
        );
    }
    for lost in [500, 502, 503, 504] {
        assert_eq!(
            failed_upload(&status(lost)),
            FailedUpload::Unknown,
            "{lost}"
        );
    }
    for local in [
        SpeleoDbError::Io("synthetic".to_owned()),
        SpeleoDbError::UploadTooLarge { size: 2, limit: 1 },
    ] {
        assert_eq!(failed_upload(&local), FailedUpload::LandedNothing);
    }
    assert_eq!(
        failed_upload(&SpeleoDbError::Parse("synthetic".to_owned())),
        FailedUpload::Unknown
    );
}

#[test]
fn attempts_that_sent_nothing_never_push_out_one_that_may_have_landed() {
    // S8: the record holds a bounded number of unanswered uploads. With it full,
    // each attempt while offline used to evict the oldest before it was taken
    // back itself, so repeated retries forgot uploads that may have landed.
    // Injection: trimming the record when an upload is sent, before or after it.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, _remote) = server();
    let b = Session::start(&temp.path().join("b"), &endpoint);
    let (before, after) = b.run(|state| {
        let generation = state.speleodb_session_generation();
        for n in 0..12 {
            state.speleodb_note_upload_sent(generation, ID, None, &format!("U{n}"));
            state.speleodb_note_upload_unknown(generation, ID, None);
        }
        let before = state.speleodb_own_uploads(ID);
        for _ in 0..20 {
            state.speleodb_note_upload_sent(generation, ID, None, "offline");
            state.speleodb_note_upload_answered(generation, ID, None);
        }
        (before, state.speleodb_own_uploads(ID))
    });
    assert_eq!(before.unanswered.len(), 8);
    assert_eq!(after, before);
}

#[test]
fn a_push_whose_base_is_still_head_uploads() {
    // The check costs the ordinary push nothing: HEAD is still BASE (nobody
    // pushed), so it uploads; and its own landed revision is the next push's
    // BASE, so that one uploads too.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);

    for message in ["First", "Second"] {
        let pushed = a.run(push(message));
        assert!(
            matches!(
                pushed,
                PushResult::Pushed {
                    replaced_revisions: None,
                    ..
                }
            ),
            "{message}: {pushed:?}"
        );
        let head = remote.lock().expect("remote").tip();
        assert_eq!(a.link_on_disk().base_commit_sha, head, "{message}");
    }
    let remote = remote.lock().expect("remote");
    assert_eq!(remote.uploads.len(), 2);
    assert_eq!(
        remote
            .history
            .iter()
            .map(|r| r.message.as_str())
            .collect::<Vec<_>>(),
        ["First survey", "First", "Second"]
    );
}

#[test]
fn a_revision_landed_between_the_check_and_the_upload_is_named_with_the_push() {
    // The race the HEAD check cannot close (SpeleoDB has no conditional upload):
    // A's revision lands after B checked HEAD == BASE and before B's upload does,
    // so the server puts B's on top of it. B's upload landed (its work is HEAD),
    // and the result names the revision it replaced, which is still in the
    // history. The report is made once.
    // Injection: skip `speleodb_check_replaced_by_upload` after the 200 and
    // `replaced_revisions` is None.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let b = Session::start(&temp.path().join("b"), &endpoint);

    remote.lock().expect("remote").meanwhile = Some("From A, meanwhile".to_owned());
    let pushed = b.run(push("From B"));
    let PushResult::Pushed {
        replaced_revisions: Some(replaced),
        ..
    } = pushed
    else {
        panic!("the landed push names what it replaced: {pushed:?}");
    };
    let (theirs, ours) = {
        let remote = remote.lock().expect("remote");
        let theirs = remote.history[1].clone();
        let ours = remote.history[2].clone();
        (theirs, ours)
    };
    assert_eq!(ours.parent.as_deref(), Some(theirs.id.as_str()));
    assert_eq!(replaced.len(), 1, "{replaced:?}");
    assert_eq!(replaced[0].id, theirs.id);
    assert_eq!(replaced[0].message.as_deref(), Some("From A, meanwhile"));
    assert_eq!(replaced[0].author_email, ME);
    assert_eq!(
        b.link_on_disk().base_commit_sha.as_deref(),
        Some(ours.id.as_str()),
        "B's BASE is its own landed revision"
    );

    let again = b.run(push("From B again"));
    assert!(
        matches!(
            again,
            PushResult::Pushed {
                replaced_revisions: None,
                ..
            }
        ),
        "reported once: {again:?}"
    );
}

#[test]
fn done_names_the_replaced_revision_too() {
    // Done is the upload the close, quit and sign-out prompts run: it reports
    // the lost race the same way, after handing the lock back.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let b = Session::start(&temp.path().join("b"), &endpoint);

    remote.lock().expect("remote").meanwhile = Some("From A, meanwhile".to_owned());
    let done = b.run(|state| {
        edit(state);
        state
            .speleodb_done(Some("From B".to_owned()))
            .expect("Done answers")
    });
    let DoneResult::Released {
        replaced_revisions: Some(replaced),
        ..
    } = done
    else {
        panic!("Done names what its upload replaced: {done:?}");
    };
    assert_eq!(replaced[0].message.as_deref(), Some("From A, meanwhile"));
    assert!(
        remote.lock().expect("remote").holder.is_none(),
        "the lock was handed back"
    );
}

#[test]
fn the_status_shows_the_conflict_that_save_changes_will_report() {
    // The passive mark agrees with the refusal: under the account's lock, A's
    // revision on B's BASE is a conflict for B, not "up to date".
    // Injection: let `status_verdict` take the account's email as ours and B's
    // mark reads UpToDate.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, _remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    let b = Session::start(&temp.path().join("b"), &endpoint);

    let pushed = a.run(push("From A"));
    assert!(matches!(pushed, PushResult::Pushed { .. }), "{pushed:?}");
    let status = b.run(|state| {
        edit(state);
        state.speleodb_link_status().expect("status")
    });
    assert_eq!(
        status.remote_state,
        crate::speleodb::RemoteState::Conflict,
        "{status:?}"
    );
    let own = a.run(|state| state.speleodb_link_status().expect("status"));
    assert_eq!(
        own.remote_state,
        crate::speleodb::RemoteState::UpToDate,
        "A's own revision is not a conflict for A: {own:?}"
    );
}

#[test]
fn a_release_that_fails_after_a_landed_race_still_names_the_replaced_revision() {
    // F4R3-locks-push-3. Done's upload lands over A's revision (the lost race)
    // and the history read after it records that; then the holder-checked
    // release fails. Done answers with that failure, its only result, so the
    // replaced revision rides it: it used to wait in a record that the end of
    // the session (Keep the lock, Discard, a close) threw away, and the user
    // was only told the upload had failed.
    // Injection: the release failure carrying no `replaced_revisions` fails it.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let b = Session::start(&temp.path().join("b"), &endpoint);
    {
        let mut remote = remote.lock().expect("remote");
        remote.meanwhile = Some("From A, meanwhile".to_owned());
        remote.release_status = Some(500);
    }
    let (done, after) = b.run(|state| {
        edit(state);
        let done = state.speleodb_done(Some("From B".to_owned()));
        (done, state.speleodb_take_replaced(ID))
    });
    let failure = done.expect_err("the release failed");
    let replaced = failure
        .replaced_revisions
        .clone()
        .unwrap_or_else(|| panic!("the failure names the replaced revision: {failure:?}"));
    assert_eq!(replaced.len(), 1);
    assert_eq!(replaced[0].message.as_deref(), Some("From A, meanwhile"));
    assert!(after.is_none(), "reported once");
    assert_eq!(remote.lock().expect("remote").uploads.len(), 1);
}

#[test]
fn a_retry_does_not_report_our_own_late_upload_as_replaced() {
    // F4R3-locks-push-5. B's upload U1 is cut before the server landed it, so
    // the retry's HEAD check reads HEAD == BASE and sends U2. The server then
    // lands U1 late, just before U2. U1 is B's own earlier snapshot, not
    // another session's work: the retry must not name it as replaced (which
    // would stop the exit over B's own upload).
    // Injection: `not_our_own` not applied to the history read after the 200
    // names U1. (U2 carries U1's description on U1's BASE, so this case alone
    // cannot tell the record of U2 from the record of U1; the 304 case can.)
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let b = Session::start(&temp.path().join("b"), &endpoint);
    remote.lock().expect("remote").next = Next::DropUnlanded;
    let lost = b.run(push("From B"));
    assert!(
        matches!(lost, PushResult::PushUnconfirmed { .. }),
        "{lost:?}"
    );
    remote.lock().expect("remote").meanwhile = Some("From B".to_owned());
    let retried = b.run(|state| {
        state
            .speleodb_push_only(Some("From B".to_owned()))
            .expect("the retry answers")
    });
    assert!(
        matches!(
            retried,
            PushResult::Pushed {
                replaced_revisions: None,
                ..
            }
        ),
        "our own late upload is not another session's: {retried:?}"
    );
}

#[test]
fn a_retry_answered_304_over_our_own_late_upload_leaves_it_adoptable() {
    // F4R3-locks-push-5, the 304 variant. U1 is cut before landing; the retry
    // U2 carries the same content; the server lands U1 late and answers U2 with
    // 304 (U2 equals HEAD). BASE stays BASE while HEAD is U1, ours. The next
    // edit's push must adopt U1 as our own upload and upload on top, not call
    // it a conflict.
    // Injection: the 304 settling every unanswered upload (or the record
    // keeping only the last one) turns the next push into DivergenceNeeded.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let b = Session::start(&temp.path().join("b"), &endpoint);
    remote.lock().expect("remote").next = Next::DropUnlanded;
    let lost = b.run(push("From B"));
    assert!(
        matches!(lost, PushResult::PushUnconfirmed { .. }),
        "{lost:?}"
    );
    {
        let mut remote = remote.lock().expect("remote");
        remote.meanwhile = Some("From B".to_owned());
        remote.next = Next::NotModified;
    }
    let retried = b.run(|state| {
        state
            .speleodb_push_only(Some("From B".to_owned()))
            .expect("the retry answers")
    });
    assert!(matches!(retried, PushResult::Pushed { .. }), "{retried:?}");
    assert_eq!(b.link_on_disk().base_commit_sha.as_deref(), Some(BASE));

    let next = b.run(push("From B, next edit"));
    assert!(
        matches!(next, PushResult::Pushed { .. }),
        "our own late upload is adopted: {next:?}"
    );
    let remote = remote.lock().expect("remote");
    let top = remote.history.last().expect("history");
    assert_eq!(top.message, "From B, next edit");
    assert_eq!(
        top.parent.as_deref(),
        Some("fed0001"),
        "on top of our own U1"
    );
}

/// B, refused because A's revision is SpeleoDB's latest, takes the SpeleoDB
/// version: what the server's lock and both sessions are left with.
fn b_takes_the_speleodb_version_over_a(
    a: &Session,
    b: &Session,
    remote: &Shared,
    b_edits_first: bool,
) -> Option<String> {
    let pushed = a.run(push("From A"));
    assert!(matches!(pushed, PushResult::Pushed { .. }), "{pushed:?}");
    let a_head = remote.lock().expect("remote").tip();
    if b_edits_first {
        let refused = b.run(push("From B"));
        assert!(
            matches!(refused, PushResult::DivergenceNeeded),
            "{refused:?}"
        );
    }
    let took = b.run(|state| take_remote(state).map_err(|e| e.message));
    assert_eq!(
        took.as_ref().map(|took| Path::new(&took.local_path)),
        Ok(b.path.as_path()),
        "B reloads its copy"
    );
    assert_eq!(
        took.as_ref().map(|took| took.editing_stopped.clone()),
        Ok(None),
        "nothing stopped an edit session SpeleoDB still records the lock of"
    );
    let on_disk = b.link_on_disk();
    assert_eq!(on_disk.base_commit_sha, a_head, "B now holds A's revision");
    assert!(!on_disk.has_unpushed_edits, "B's own edit is discarded");
    a_head
}

#[test]
fn taking_the_speleodb_version_keeps_the_lock_another_session_edits_under() {
    // Demo item 2 (R3, screenshot 19): the account's two sessions both edit
    // under its one lock. B is refused (A's revision is SpeleoDB's latest) and
    // takes the SpeleoDB version. That used to hand the lock back: the server
    // showed no lock while A still said "You are editing", so anyone else could
    // lock the project and change it under A. Taking SpeleoDB's version needs
    // no release: B keeps the lock and goes on editing A's revision, and A's
    // session keeps the lock it edits under.
    // Injection: put the release back into `speleodb_take_remote` (before the
    // reload) and one release reaches the server, the lock is free, and B comes
    // back read-only.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    let b = Session::start(&temp.path().join("b"), &endpoint);

    b_takes_the_speleodb_version_over_a(&a, &b, &remote, true);

    {
        let remote = remote.lock().expect("remote");
        assert!(
            !remote.lines.iter().any(|l| l.contains("/release/")),
            "nothing was handed back: {:?}",
            remote.lines
        );
        assert_eq!(
            remote.holder.as_deref(),
            Some(ME),
            "the account still holds the lock"
        );
    }
    let (editing, claimed, can_undo) = b.run(|state| {
        (
            state.edit_enabled(),
            state.speleodb_holds_claim(ID),
            state.can_undo(),
        )
    });
    assert!(editing && claimed, "B goes on editing under its lock");
    assert!(!can_undo, "the reload starts a fresh history");
    let (a_editing, a_claimed) =
        a.run(|state| (state.edit_enabled(), state.speleodb_holds_claim(ID)));
    assert!(a_editing && a_claimed, "A is untouched");
}

#[test]
fn taking_the_speleodb_version_read_only_leaves_the_lock_as_it_was() {
    // The same choice from a read-only session that still points at the lock
    // (its gate shut, its claim unbound: a lost-lock signal, a failed Switch to
    // Read Only). Nothing about the lock changes: no release, the claim stays,
    // and the reload stays read-only (an unbound claim opens nothing).
    // Injection: the release put back sends one release and drops the claim.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    let b = Session::start(&temp.path().join("b"), &endpoint);
    b.run(AppState::speleodb_shut_edit_gate);

    b_takes_the_speleodb_version_over_a(&a, &b, &remote, false);

    {
        let remote = remote.lock().expect("remote");
        assert!(
            !remote.lines.iter().any(|l| l.contains("/release/")),
            "nothing was handed back: {:?}",
            remote.lines
        );
        assert_eq!(remote.holder.as_deref(), Some(ME));
    }
    let (editing, claimed) = b.run(|state| (state.edit_enabled(), state.speleodb_holds_claim(ID)));
    assert!(!editing, "B stays read-only");
    assert!(claimed, "B still points at the lock");
}

/// B, the account's other session: its copy is open and this run holds no
/// claim on the lock A edits under (a fresh sign-in on another computer).
fn without_a_claim(state: &AppState) {
    state.speleodb_shut_edit_gate();
    let _ = state.speleodb_forget_lock_acquired_for(ID);
}

#[test]
fn opening_does_not_take_over_a_lock_another_session_of_the_account_edits_under() {
    // sdbdemo2 issue 3 (screenshots 11, 12, 15): session 2 signed in while
    // session 1 edited; the held-lock prompt said the lock may be another
    // computer's, and then opening the project took it over in silence and said
    // "You are editing". The automatic Start Editing after an open now stops
    // short of a lock the account holds and this run never claimed: it answers
    // with the holder (this account) and sends nothing but the holder read, so
    // the project opens read-only with a notice. Resume editing (the plain
    // verb) still edits under it, on purpose.
    // Injection: drop the `resume_held` early return from `speleodb_start_editing_flow`
    // and the open acquires and edits.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    let b = Session::start(&temp.path().join("b"), &endpoint);
    b.run(without_a_claim);
    let sent_before = remote.lock().expect("remote").lines.len();

    let opened = b.run(|state| {
        state
            .speleodb_start_editing_after_open()
            .map_err(|e| e.message)
    });

    assert!(
        matches!(
            &opened,
            Ok(crate::speleodb::StartEditingResult::LockedBy { email: Some(holder) }) if holder == ME
        ),
        "{opened:?}"
    );
    {
        let remote = remote.lock().expect("remote");
        let sent = remote.lines.get(sent_before..).unwrap_or_default();
        assert!(
            !sent
                .iter()
                .any(|l| l.contains("/acquire/") || l.contains("/release/")),
            "only the holder was read: {sent:?}"
        );
        assert_eq!(remote.holder.as_deref(), Some(ME), "the lock is untouched");
    }
    let (b_editing, b_claimed) =
        b.run(|state| (state.edit_enabled(), state.speleodb_holds_claim(ID)));
    assert!(
        !b_editing && !b_claimed,
        "B opened read-only and took nothing"
    );
    assert!(a.run(|state| state.edit_enabled()), "A goes on editing");

    let resumed = b.run(|state| state.speleodb_start_editing().map_err(|e| e.message));
    assert!(
        matches!(resumed, Ok(crate::speleodb::StartEditingResult::Editing)),
        "{resumed:?}"
    );
    assert!(
        b.run(|state| state.edit_enabled()),
        "Resume editing edits here too"
    );
}

#[test]
fn opening_resumes_a_lock_this_run_claims() {
    // The same automatic Start Editing over a lock THIS run claims (a close that
    // kept the lock, a read-only session that still points at it) resumes it as
    // before: nothing about another computer is in question.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, _remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    a.run(AppState::speleodb_shut_edit_gate);

    let resumed = a.run(|state| {
        state
            .speleodb_start_editing_after_open()
            .map_err(|e| e.message)
    });

    assert!(
        matches!(resumed, Ok(crate::speleodb::StartEditingResult::Editing)),
        "{resumed:?}"
    );
    assert!(a.run(|state| state.edit_enabled()));
}

#[test]
fn taking_the_speleodb_version_after_the_lock_was_handed_back_elsewhere_stops_editing() {
    // Farm finding P2-take-remote-editable (seed 950411, step 12): B edits under
    // the account's lock; A's revision becomes SpeleoDB's latest; another
    // session of the SAME account hands the lock back on the server (its Close);
    // B takes the SpeleoDB version. Since X3 take_remote trusted B's claim and
    // came back with the edit gate open while SpeleoDB recorded no lock at all.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    let b = Session::start(&temp.path().join("b"), &endpoint);
    let pushed = a.run(push("From A"));
    assert!(matches!(pushed, PushResult::Pushed { .. }), "{pushed:?}");
    remote.lock().expect("remote").holder = None;

    let took = b.run(|state| take_remote(state).map_err(|e| e.message));

    assert_eq!(
        took.map(|took| took.editing_stopped),
        Ok(Some(crate::speleodb::EditingStopped::Released)),
        "the result says why editing stopped"
    );
    assert!(
        !b.run(|state| state.edit_enabled()),
        "the SpeleoDB version opens read-only: SpeleoDB records no lock"
    );
    assert!(
        !b.run(|state| state.speleodb_holds_claim(ID)),
        "and the claim is over: it must not stand for the account's next lock (#840 S2)"
    );
    {
        let remote = remote.lock().expect("remote");
        assert!(
            !remote
                .lines
                .iter()
                .any(|l| l.contains("/acquire/") || l.contains("/release/")),
            "nothing is taken or handed back: {:?}",
            remote.lines
        );
    }
    assert_eq!(
        b.link_on_disk().base_commit_sha,
        remote.lock().expect("remote").tip(),
        "the SpeleoDB version replaced the copy"
    );
}

#[test]
fn taking_the_speleodb_version_over_a_lock_someone_else_holds_now_says_who() {
    // The same, with the lock taken by another account since it was handed back.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    let b = Session::start(&temp.path().join("b"), &endpoint);
    let pushed = a.run(push("From A"));
    assert!(matches!(pushed, PushResult::Pushed { .. }), "{pushed:?}");
    remote.lock().expect("remote").holder = Some("someone@example.com".to_owned());

    let took = b.run(|state| take_remote(state).map_err(|e| e.message));

    assert_eq!(
        took.map(|took| took.editing_stopped),
        Ok(Some(crate::speleodb::EditingStopped::HeldBy {
            email: "someone@example.com".to_owned()
        }))
    );
    assert!(!b.run(|state| state.edit_enabled()));
}

#[test]
fn taking_the_speleodb_version_when_the_holder_read_gets_no_reply_goes_on_editing() {
    // The conservative side (plan, X6): a holder read that gets no reply cannot
    // tell, and a blip must not end a live session. The session goes on, as
    // before the check; every upload reads the holder again before it sends.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    let b = Session::start(&temp.path().join("b"), &endpoint);
    let pushed = a.run(push("From A"));
    assert!(matches!(pushed, PushResult::Pushed { .. }), "{pushed:?}");
    remote.lock().expect("remote").drop_project_reads = true;

    let took = b.run(|state| take_remote(state).map_err(|e| e.message));

    assert_eq!(took.map(|took| took.editing_stopped), Ok(None));
    assert!(b.run(|state| state.edit_enabled()), "the session goes on");
}

#[test]
fn reload_project_after_the_lock_was_handed_back_elsewhere_stops_editing() {
    // Reload Project carries the edit session across its fast-forward the same
    // way, so it had the same trust gap: B, editing a clean copy, is behind A's
    // upload; the account's other session hands the lock back; B reloads.
    // Injection: drop the check from `speleodb_reload_locked` and B comes back
    // editing.
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    let b = Session::start(&temp.path().join("b"), &endpoint);
    let pushed = a.run(push("From A"));
    assert!(matches!(pushed, PushResult::Pushed { .. }), "{pushed:?}");
    remote.lock().expect("remote").holder = None;

    let path = b.path.to_string_lossy().into_owned();
    let reloaded = b.run(move |state| {
        // The consent the frontend takes before Reload Project.
        let expected = state
            .speleodb_project_access_at(path, true)
            .map_err(|e| e.message)?
            .and_then(|access| access.release_context)
            .ok_or_else(|| "no release context".to_owned())?;
        state
            .speleodb_reload(false, Some(expected))
            .map_err(|e| e.message)
    });

    match reloaded {
        Ok(crate::speleodb::UpdateResult::FastForwarded {
            editing_stopped, ..
        }) => assert_eq!(
            editing_stopped,
            Some(crate::speleodb::EditingStopped::Released)
        ),
        other => panic!("expected a fast-forward, got {other:?}"),
    }
    assert!(!b.run(|state| state.edit_enabled()), "B reloads read-only");
    assert_eq!(
        b.link_on_disk().base_commit_sha,
        remote.lock().expect("remote").tip()
    );
}

/// The survey of an uploaded `.stalx`, with the edit time left out.
fn survey_of(file: &str) -> crate::models::survey::Project {
    let decoded = crate::persistence::stalx_v2::decode(
        file.as_bytes(),
        &crate::persistence::stalx_v2::DecodeOptions::default(),
    )
    .expect("an uploaded .stalx");
    let mut project = decoded.project;
    project.modified_at = project.created_at;
    project
}

/// Farm finding R3-same-account-overwrite (seed 950443) on the product side:
/// this session uploads twice, then Reverts back one. A Revert is Start Editing,
/// a Restore with `restore: true` and Done; the Restore swaps the copy in place
/// and carries the edit session (the frontend reconciles through
/// `applySpeleoTreeReplacement`, no project switch), so the Revert's own Done
/// uploads the restored revision and hands the lock back. The fuzzer modelled
/// the swap as a project switch (`cancel_loading` moves the session on), its
/// Done found no edit session, and the restored copy went up only at a later
/// Save and Close. A guard, not a fix: this held on `sg/core` 54db7c016 already.
///
/// Injection: `speleodb_swap_in_revision` carrying no edit session (its
/// `restore` argument passed as `false` for the gate) leaves the gate shut after
/// the Restore, and Done answers `NotEditing` with nothing uploaded.
#[test]
fn a_revert_keeps_its_edit_session_and_uploads_the_restored_revision() {
    let temp = tempfile::tempdir().expect("temp");
    let (endpoint, remote) = server();
    let a = Session::start(&temp.path().join("a"), &endpoint);
    for message in ["First", "Second"] {
        let pushed = a.run(push(message));
        assert!(matches!(pushed, PushResult::Pushed { .. }), "{pushed:?}");
    }
    let (first, second) = {
        let remote = remote.lock().expect("remote");
        let id = |at: usize| remote.history[at].id.clone();
        (id(1), id(2))
    };

    let restored = first.clone();
    let (gate, link, done) = a.run(move |state| {
        state
            .speleodb_start_editing()
            .expect("Start Editing answers");
        state
            .speleodb_restore_revision(
                ID.to_owned(),
                "Remote".to_owned(),
                restored,
                true,
                None,
                false,
                false,
                false,
            )
            .expect("the Restore");
        let gate = state.edit_enabled();
        let link = state.speleodb_open_link().expect("still open");
        let done = state
            .speleodb_done(Some("Revert".to_owned()))
            .expect("Done answers");
        (gate, link, done)
    });
    assert!(gate, "the Restore keeps the edit session");
    assert_eq!(link.base_commit_sha.as_deref(), Some(second.as_str()));
    assert!(
        link.has_unpushed_edits,
        "the restored revision is to upload"
    );
    assert!(
        matches!(
            done,
            DoneResult::Released {
                replaced_revisions: None,
                ..
            }
        ),
        "the Revert's Done uploads and hands the lock back: {done:?}"
    );
    let remote = remote.lock().expect("remote");
    assert_eq!(
        remote.uploads.len(),
        3,
        "the Revert went up in its own Done"
    );
    assert!(remote.holder.is_none(), "the lock was handed back");
    let reverted = remote.tip().expect("a tip");
    assert_eq!(
        survey_of(&remote.files[&reverted]),
        survey_of(&remote.files[&first]),
        "with the restored revision's survey"
    );
    assert_ne!(
        survey_of(&remote.files[&reverted]),
        survey_of(&remote.files[&second])
    );
}
