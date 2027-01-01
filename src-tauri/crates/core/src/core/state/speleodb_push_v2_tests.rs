//! The push on `.stalx` version 2, end to end against a loopback SpeleoDB:
//! what the upload carries (plan 6.5 mode 2, 10.1), that every state change a
//! landed push makes is durable at once (R2 B3), that a server still refusing
//! non-SQLite uploads leaves the project dirty and locked (plan 12.1) while a
//! refusal with the server's own reason shows that reason (review finding O3),
//! and the clear-on-push of the pushed history (#303).
//!
//! All data is synthetic: the project is built by the encoder, the server is a
//! loopback listener.

use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use super::speleodb_local_state::{cache_path_in, TestCacheRoot};
use super::stalx_fixtures::{decoded, extras_for, line_survey, link_on_disk, write_file};
use super::AppState;
use crate::core::Command;
use crate::models::{SpeleoLink, UndoMode};
use crate::speleodb::auth::TokenStore;
use crate::speleodb::PushResult;

const ID: &str = "11111111-1111-1111-1111-111111111111";
const ME: &str = "diver@example.com";
const BASE: &str = "abc1234";
const PUSHED: &str = "def5678";

/// What the loopback server saw.
#[derive(Default)]
struct Seen {
    lines: Vec<String>,
    uploads: Vec<String>,
}

/// What SpeleoDB's upload view answers a file it refuses: `{"error": ...}`
/// around the file processor's reason (`contract::UploadRefusal`). A server
/// without version 2 refuses the JSON part's type...
const NO_V2: &str = "An error occurred processing the file: [\"Invalid file type received: \
                     `application/json`, expected one of: ['application/octet-stream', \
                     'application/vnd.sqlite3']\"]";
/// ...or fails reading it as SQLite (its generic 500).
const NO_V2_SERVER_ERROR: &str =
    "There has been a problem committing the files: file is not a database";
/// A server that reads version 2 refuses a file it finds invalid with its
/// own reason.
const V2_REASON: &str = "An error occurred processing the file: ['Invalid STALAGMIGHT version 2 \
                         file: `conventions` must be exactly the version 2 conventions.']";
/// A server error with a reason of its own.
const OTHER_SERVER_ERROR: &str = "There has been a problem accessing GitLab: `timed out`";

/// How the loopback server answers an upload.
#[derive(Clone, Copy)]
enum Upload {
    /// 200 with `PUSHED`, which lands on the history.
    Accept,
    /// 304 Not Modified (remote already matches).
    NotModified,
    /// `status` and the reason given with nothing landed: a server that does
    /// not take version 2 yet ([`NO_V2`]), one that finds the file invalid
    /// ([`V2_REASON`]), or a transient failure.
    Refuse(u16, &'static str),
    /// `status` and the reason given AFTER the commit landed: the ambiguous
    /// server error.
    FailAfterLanding(u16, &'static str),
}

/// A loopback SpeleoDB: the lock is held by [`ME`], the history is `BASE` (and
/// `PUSHED` on top once an upload landed), an upload is answered as `upload`
/// says, a release frees the lock and a create (`POST /projects/`) answers the
/// project.
fn server(upload: Upload) -> (String, Arc<Mutex<Seen>>) {
    server_touching(upload, None)
}

/// [`server`], appending a byte to `touch` (another program changing the cache
/// file) before it answers an accepted upload.
fn server_touching(upload: Upload, touch: Option<PathBuf>) -> (String, Arc<Mutex<Seen>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let port = listener.local_addr().expect("addr").port();
    let seen = Arc::new(Mutex::new(Seen::default()));
    let log = Arc::clone(&seen);
    std::thread::spawn(move || {
        let mut landed = false;
        while let Ok((mut stream, _)) = listener.accept() {
            let request = read_request(&mut stream);
            let line = request.lines().next().unwrap_or_default().to_owned();
            let project = super::tests_support::sdk_fixture(&format!(
                r#"{{"id":"{ID}","name":"Remote","permission":"READ_AND_WRITE","active_mutex":{{"user":"{ME}"}}}}"#
            ));
            let (status, body) = if line.contains("/user/") {
                (
                    200,
                    super::tests_support::sdk_fixture(&format!(r#"{{"email":"{ME}"}}"#)),
                )
            } else if line.contains("/revisions/") {
                let commits = if landed {
                    format!(
                        r#"[{{"id":"{PUSHED}","parent_ids":["{BASE}"],"author_email":"{ME}"}},{{"id":"{BASE}","parent_ids":[]}}]"#
                    )
                } else {
                    format!(r#"[{{"id":"{BASE}","parent_ids":[]}}]"#)
                };
                (
                    200,
                    super::tests_support::sdk_fixture(&format!(r#"{{"commits":{commits}}}"#)),
                )
            } else if line.contains("/upload/") {
                if let Ok(mut log) = log.lock() {
                    log.uploads.push(request.clone());
                }
                let refusal = |reason: &str| serde_json::json!({ "error": reason }).to_string();
                match upload {
                    Upload::Refuse(status, reason) => (status, refusal(reason)),
                    Upload::FailAfterLanding(status, reason) => {
                        landed = true;
                        (status, refusal(reason))
                    }
                    Upload::NotModified => (304, String::new()),
                    Upload::Accept => {
                        if let Some(path) = &touch {
                            if let Ok(mut file) =
                                std::fs::OpenOptions::new().append(true).open(path)
                            {
                                let _ = file.write_all(b"\n");
                            }
                        }
                        landed = true;
                        (
                            200,
                            format!(
                                r#"{{"project":{project},"hexsha":"{PUSHED}","files":["project.stalx"],"message":"Saved","browser_url":null}}"#
                            ),
                        )
                    }
                }
            } else if line.starts_with("POST /api/v2/projects/ ") {
                // A create answers 201 with the new project.
                (201, project)
            } else if line.contains("/release/") {
                (
                    200,
                    super::tests_support::sdk_fixture(&format!(
                        r#"{{"id":"{ID}","name":"Remote","permission":"READ_AND_WRITE"}}"#
                    )),
                )
            } else {
                (200, project)
            };
            if let Ok(mut log) = log.lock() {
                log.lines.push(line);
            }
            let reply = format!(
                "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\
                 Connection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(reply.as_bytes());
            let _ = stream.flush();
        }
    });
    (format!("http://127.0.0.1:{port}"), seen)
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

/// A Full-mode linked project at its cache path under `root`, open in a signed-in
/// edit session against `endpoint`.
fn editing(root: &Path, endpoint: &str) -> (PathBuf, AppState) {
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
    assert!(
        state.open_project(path.clone()).success,
        "open the cache copy"
    );
    {
        let mut session = state.speleodb.lock().expect("session");
        session.endpoint = Some(endpoint.to_owned());
        session.email = Some(ME.to_owned());
        session.token_store = TokenStore::from_in_memory_token("tok-1");
        session.rehydrate_attempted = true;
    }
    state.set_edit_enabled(true);
    state.speleodb_note_lock_acquired(Some(ID));
    (path, state)
}

fn reverse_the_line(state: &AppState) {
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

thread_local! {
    static CHECK_CAPTURE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static STAGE_LOCAL_WRITES: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

pub(super) fn check_capture(state: &AppState, path: Option<&Path>, snapshot: &[u8]) {
    STAGE_LOCAL_WRITES.with(|slot| slot.set(Some(super::open_file::local_persist_writes())));
    if !CHECK_CAPTURE.take() {
        return;
    }
    std::thread::scope(|scope| {
        scope.spawn(|| {
            assert!(matches!(
                state.project.try_lock(),
                Err(std::sync::TryLockError::WouldBlock)
            ));
        });
    });
    let path = path.expect("cache path");
    let digest =
        |bytes: &[u8]| crate::persistence::stalx_v2::survey_digest(bytes, BASE).expect("digest");
    assert_eq!(
        digest(&std::fs::read(path).expect("saved")),
        digest(snapshot)
    );
}

#[test]
fn a_concurrent_edit_cannot_split_the_save_from_the_upload_snapshot() {
    crate::test_helpers::with_isolated_config(|| {
        let root = tempfile::tempdir().expect("cache");
        let _cache = TestCacheRoot::set(root.path());
        let (endpoint, seen) = server(Upload::Accept);
        let (_, state) = editing(root.path(), &endpoint);
        reverse_the_line(&state);
        CHECK_CAPTURE.set(true);
        state
            .speleodb_push_only(Some("Concurrent edit".into()))
            .expect("push");
        assert!(!CHECK_CAPTURE.take());
        assert_eq!(seen.lock().expect("requests").uploads.len(), 1);
    });
}

#[test]
fn a_confirmed_push_uploads_v2_json_and_is_durable_at_once() {
    crate::test_helpers::with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let _cache = TestCacheRoot::set(temp.path());
        let (endpoint, seen) = server(Upload::Accept);
        let (path, state) = editing(temp.path(), &endpoint);
        reverse_the_line(&state);
        assert!(state.speleodb_open_link().expect("link").has_unpushed_edits);
        assert!(state.has_unsaved_changes());

        let pushed = state
            .speleodb_push_only(Some("Synthetic push".to_owned()))
            .expect("push");
        assert!(
            matches!(
                pushed,
                PushResult::Pushed {
                    undo_history_omitted: None,
                    replaced_revisions: None
                }
            ),
            "{pushed:?}"
        );

        // What went up: the canonical v2 file as JSON, with the Full-mode history
        // and no per-machine state.
        let uploads = &seen.lock().expect("log").uploads;
        assert_eq!(uploads.len(), 1);
        let upload = &uploads[0];
        assert!(upload.contains("filename=\"project.stalx\""));
        assert!(upload.contains("application/json"), "the part says JSON");
        assert!(
            upload.contains("{\"format\":\"stalx\",\"version\":2"),
            "a v2 body"
        );
        assert!(
            upload.contains("\"history\":{\"undo\":["),
            "Full mode ships the undo history"
        );
        assert!(
            !upload.contains("\n\"local\":"),
            "no per-machine state rides to the server (the `local` member; the \
             `conventions` also name a `local` frame)"
        );

        // R2 B3: BASE, the dirty bit and the cut history are on DISK now, not only
        // in memory - a close right after the push never reopens to a stale BASE.
        let on_disk = link_on_disk(&path).expect("linked");
        assert_eq!(on_disk.base_commit_sha.as_deref(), Some(PUSHED));
        assert!(!on_disk.has_unpushed_edits);
        let file = decoded(&path);
        assert!(
            file.extras.history.undo.is_empty(),
            "the pushed history is cut on disk"
        );
        assert!(!state.can_undo(), "and in memory (clear-on-push)");
        assert!(!state.has_unsaved_changes(), "the push saved first");
        assert!(state.edit_enabled(), "Push keeps the lock");
        assert_eq!(file.project.lines().len(), 1);
    });
}

/// The one error every push surface shows for a server without version 2
/// support (plan 12.1), checked on the DTO the frontend reads.
fn assert_format_refused(refused: &crate::speleodb::SpeleoErrorDto, status: u16) {
    assert_eq!(refused.format_refused, Some(true), "{refused:?}");
    assert_eq!(refused.status, Some(status), "{refused:?}");
    assert_eq!(refused.action, crate::speleodb::SpeleoDbAction::Fatal);
    assert!(
        refused.message.starts_with(
            "This SpeleoDB server does not accept projects saved by this version yet."
        ),
        "{refused:?}"
    );
}

/// What a failed push must leave: dirty at BASE on disk, the lock and the history
/// kept, and no release sent (the lock lifecycle of any failed push in 0.6.0).
fn assert_kept_dirty_and_locked(path: &Path, state: &AppState, seen: &Mutex<Seen>) {
    let on_disk = link_on_disk(path).expect("linked");
    assert!(
        on_disk.has_unpushed_edits,
        "the work is still marked un-pushed"
    );
    assert_eq!(
        on_disk.base_commit_sha.as_deref(),
        Some(BASE),
        "BASE unchanged"
    );
    assert!(state.edit_enabled(), "the lock is still held");
    assert!(state.can_undo(), "and the history is untouched");
    assert!(
        !seen
            .lock()
            .expect("log")
            .lines
            .iter()
            .any(|l| l.contains("/release/")),
        "nothing released the lock"
    );
}

#[test]
fn every_refusal_of_the_content_is_the_one_format_error_on_every_push() {
    // Plan 12.1 and the rollout decision: a server that refuses the version 2
    // upload gets ONE clear error, from Save Changes and from Done alike (the
    // close and quit prompts run Done), never "the upload could not be
    // confirmed". Injection: drop the format check in `speleodb_upload` and the
    // DTO carries no `format_refused` (and a 500 below turns unconfirmed).
    for status in [400, 406, 415, 422] {
        crate::test_helpers::with_isolated_config(|| {
            let temp = tempfile::tempdir().expect("temp");
            let _cache = TestCacheRoot::set(temp.path());
            let (endpoint, seen) = server(Upload::Refuse(status, NO_V2));
            let (path, state) = editing(temp.path(), &endpoint);
            reverse_the_line(&state);

            let pushed = state
                .speleodb_push_only(Some("Synthetic push".to_owned()))
                .expect_err("Save Changes is refused");
            assert_format_refused(&pushed, status);
            let done = state
                .speleodb_done(Some("Synthetic push".to_owned()))
                .expect_err("Done is refused");
            assert_format_refused(&done, status);
            assert_eq!(seen.lock().expect("log").uploads.len(), 2);
            assert_kept_dirty_and_locked(&path, &state, &seen);
        });
    }
}

#[test]
fn a_server_error_that_landed_nothing_is_the_same_refusal() {
    // A server whose upload processor raises on the version 2 file answers 500
    // and commits nothing: the history read right after shows the tip still at
    // BASE, so it is the format error, not an ambiguous upload retried forever.
    crate::test_helpers::with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let _cache = TestCacheRoot::set(temp.path());
        let (endpoint, seen) = server(Upload::Refuse(500, NO_V2_SERVER_ERROR));
        let (path, state) = editing(temp.path(), &endpoint);
        reverse_the_line(&state);

        let refused = state
            .speleodb_done(Some("Synthetic push".to_owned()))
            .expect_err("Done is refused");
        assert_format_refused(&refused, 500);
        {
            let log = seen.lock().expect("log");
            let upload = log
                .lines
                .iter()
                .position(|l| l.contains("/upload/"))
                .expect("uploaded");
            assert!(
                log.lines[upload..]
                    .iter()
                    .any(|l| l.contains("/revisions/")),
                "the history was read after the error: {:?}",
                log.lines
            );
        }
        assert_kept_dirty_and_locked(&path, &state, &seen);
    });
}

#[test]
fn a_server_error_after_a_landing_or_a_busy_server_stays_unconfirmed() {
    // The ambiguity the ancestry recovery exists for is kept: a 5xx after the
    // commit landed, 503 (try later) or 504 (still working), and a 5xx with a
    // reason of its own (O3) are not a refusal of the file.
    for upload in [
        Upload::FailAfterLanding(500, NO_V2_SERVER_ERROR),
        Upload::Refuse(503, NO_V2_SERVER_ERROR),
        Upload::Refuse(504, NO_V2_SERVER_ERROR),
        Upload::Refuse(500, OTHER_SERVER_ERROR),
    ] {
        crate::test_helpers::with_isolated_config(|| {
            let temp = tempfile::tempdir().expect("temp");
            let _cache = TestCacheRoot::set(temp.path());
            let (endpoint, _seen) = server(upload);
            let (path, state) = editing(temp.path(), &endpoint);
            reverse_the_line(&state);
            let pushed = state
                .speleodb_push_only(Some("Synthetic push".to_owned()))
                .expect("an ambiguous upload is not an error");
            assert!(
                matches!(pushed, PushResult::PushUnconfirmed { .. }),
                "{pushed:?}"
            );
            let on_disk = link_on_disk(&path).expect("linked");
            assert!(on_disk.has_unpushed_edits);
            assert!(state.edit_enabled());
        });
    }
}

#[test]
fn a_refusal_with_the_servers_own_reason_shows_that_reason() {
    // Review finding O3 (package U5): once a server reads version 2, its
    // refusal of a file it finds invalid is a validation error, not a version
    // problem. Save Changes and Done show the server's reason with its status
    // (the frontend frames it as any refused upload), never the format line,
    // and the project stays dirty and locked as after any failed push.
    // Injection: classify by status alone (a 400 is `Content` whatever the
    // reason) and the DTO carries `format_refused`.
    for status in [400, 406, 422] {
        crate::test_helpers::with_isolated_config(|| {
            let temp = tempfile::tempdir().expect("temp");
            let _cache = TestCacheRoot::set(temp.path());
            let (endpoint, seen) = server(Upload::Refuse(status, V2_REASON));
            let (path, state) = editing(temp.path(), &endpoint);
            reverse_the_line(&state);

            let pushed = state
                .speleodb_push_only(Some("Synthetic push".to_owned()))
                .expect_err("Save Changes is refused");
            let done = state
                .speleodb_done(Some("Synthetic push".to_owned()))
                .expect_err("Done is refused");
            for refused in [&pushed, &done] {
                assert_eq!(refused.format_refused, None, "{refused:?}");
                assert_eq!(refused.status, Some(status), "{refused:?}");
                assert_eq!(refused.message, V2_REASON, "the server's own reason");
                assert_eq!(
                    refused.action,
                    crate::speleodb::contract::map_status(
                        crate::speleodb::contract::Endpoint::UploadStalx,
                        status
                    )
                );
            }
            assert_eq!(seen.lock().expect("log").uploads.len(), 2);
            assert_kept_dirty_and_locked(&path, &state, &seen);
        });
    }
}

#[test]
fn a_server_that_refuses_v2_uploads_leaves_the_project_dirty_and_locked() {
    // Plan 12.1 (rollout prerequisite S0): until SpeleoDB accepts v2 uploads, a
    // push fails with the format error and nothing local is lost.
    crate::test_helpers::with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let _cache = TestCacheRoot::set(temp.path());
        let (endpoint, seen) = server(Upload::Refuse(400, NO_V2));
        let (path, state) = editing(temp.path(), &endpoint);
        reverse_the_line(&state);

        let refused = state
            .speleodb_push_only(Some("Synthetic push".to_owned()))
            .expect_err("the server refused the upload");
        assert_format_refused(&refused, 400);
        let on_disk = link_on_disk(&path).expect("linked");
        assert!(
            on_disk.has_unpushed_edits,
            "the work is still marked un-pushed"
        );
        assert_eq!(
            on_disk.base_commit_sha.as_deref(),
            Some(BASE),
            "BASE unchanged"
        );
        assert!(state.edit_enabled(), "the lock is still held");
        assert!(state.can_undo(), "and the history is untouched");
        assert!(
            !seen
                .lock()
                .expect("log")
                .lines
                .iter()
                .any(|l| l.contains("/release/")),
            "nothing released the lock"
        );
    });
}

#[test]
fn a_landed_push_whose_bookkeeping_save_fails_still_succeeds_and_clears_its_history() {
    // Review G-speleodb-7: another program touched the cache file while the upload
    // ran, so the local-only save after the landing is refused (the external-
    // modification guard). The commit is on the server: the push succeeds, the
    // history it carried is cleared, and the next push uploads nothing again.
    // Injection: return the save's error from `speleodb_record_landing` and the
    // push reports a failure with the pushed history still on the stack.
    crate::test_helpers::with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let _cache = TestCacheRoot::set(temp.path());
        let path = cache_path_in(temp.path(), ID);
        let (endpoint, seen) = server_touching(Upload::Accept, Some(path));
        let (_, state) = editing(temp.path(), &endpoint);
        reverse_the_line(&state);

        let pushed = state
            .speleodb_push_only(Some("Synthetic push".to_owned()))
            .expect("the commit landed");
        assert!(matches!(pushed, PushResult::Pushed { .. }), "{pushed:?}");
        let link = state.speleodb_open_link().expect("linked");
        assert!(!link.has_unpushed_edits);
        assert_eq!(link.base_commit_sha.as_deref(), Some(PUSHED));
        assert!(!state.can_undo(), "the pushed history is cleared");

        let again = state
            .speleodb_push_only(Some("Synthetic push".to_owned()))
            .expect("nothing left to push");
        assert!(matches!(again, PushResult::Pushed { .. }), "{again:?}");
        assert_eq!(
            seen.lock().expect("log").uploads.len(),
            1,
            "the landed history is never uploaded twice"
        );
    });
}

#[test]
fn clear_on_push_cuts_the_pushed_history_and_the_chain_on_disk() {
    crate::test_helpers::with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let _cache = TestCacheRoot::set(temp.path());
        let (endpoint, _seen) = server(Upload::Accept);
        let (path, state) = editing(temp.path(), &endpoint);
        for _ in 0..3 {
            reverse_the_line(&state);
        }
        assert!(state.save_project(None).success, "save");
        state.speleodb_set_unwound_from(Some("older-revision"));
        let stamps: Vec<_> = state
            .undo_stack
            .lock()
            .expect("stack")
            .undo_entries()
            .map(crate::core::undo::UndoEntry::timestamp)
            .collect();
        assert_eq!(stamps.len(), 3);
        // Entries are listed newest first: everything up to the second-newest was
        // in the commit; the newest was recorded after the snapshot.
        let cutoff = stamps[1];
        {
            let project = state.project.lock().expect("project");
            state.speleodb_clear_undo_after_push(project.as_ref(), cutoff);
        }
        assert_eq!(
            state.undo_stack.lock().expect("stack").len(),
            1,
            "the newest is kept"
        );
        let file = decoded(&path);
        assert_eq!(
            file.extras.history.undo.len(),
            1,
            "and the file says the same"
        );
        assert!(file.extras.history.redo.is_empty());
        assert_eq!(
            file.extras.local.speleodb.unwound_from, None,
            "the chain is cleared"
        );
        assert_eq!(file.extras.local.speleodb.inherited_through, None);
    });
}

#[test]
fn publish_to_a_server_that_refuses_the_format_says_so_and_never_creates_twice() {
    // The rollout decision: Publish reports a refused first upload clearly (the
    // server project is empty, the local copy unchanged) instead of success, and
    // a retry never POSTs a second server project. Injection: drop
    // `upload_format_refused` from the result and the first assertion fails.
    crate::test_helpers::with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let _cache = TestCacheRoot::set(&temp.path().join("cache"));
        let (endpoint, seen) = server(Upload::Refuse(415, NO_V2));
        let local = temp.path().join("local.stalx");
        write_file(&local, &line_survey("Local"), &extras_for(None));
        std::fs::File::create(local.with_extension("plnx"))
            .expect("create plans")
            .set_len(crate::persistence::plnx::MAX_PLNX_FILE_BYTES + 1)
            .expect("oversized plans");
        let state = AppState::new().expect("state");
        assert!(
            state.open_project(local.clone()).success,
            "open the local file"
        );
        {
            let mut session = state.speleodb.lock().expect("session");
            session.endpoint = Some(endpoint);
            session.email = Some(ME.to_owned());
            session.token_store = TokenStore::from_in_memory_token("tok-1");
            session.rehydrate_attempted = true;
        }
        let params = || crate::speleodb::SpeleoPublishParams {
            message: Some("Synthetic publish".to_owned()),
            name: "Remote".to_owned(),
            description: String::new(),
            country: "US".to_owned(),
            visibility: crate::speleodb::Visibility::Private,
            latitude: None,
            longitude: None,
        };
        let creates = || {
            seen.lock()
                .expect("log")
                .lines
                .iter()
                .filter(|l| l.starts_with("POST /api/v2/projects/ "))
                .count()
        };

        let published = state.speleodb_publish(params()).expect("created");
        assert!(published
            .dive_plan_warning
            .as_deref()
            .is_some_and(|warning| warning.contains("could not be copied")));
        assert_eq!(published.upload_format_refused, Some(true));
        assert_eq!(published.undo_history_omitted, None);
        assert_eq!(creates(), 1);
        assert_eq!(seen.lock().expect("log").uploads.len(), 1);
        // The local copy is unchanged and linked, its work still un-uploaded.
        let cache = PathBuf::from(&published.local_path);
        let link = link_on_disk(&cache).expect("the cache copy is linked");
        assert!(link.has_unpushed_edits);
        assert_eq!(decoded(&cache).project.lines().len(), 1);
        assert!(std::fs::metadata(&local).is_ok(), "the original stays");

        let again = state
            .speleodb_publish(params())
            .expect_err("a linked copy is never published twice");
        assert!(again.message.contains("already linked"), "{again:?}");
        assert_eq!(creates(), 1, "no second server project");
    });
}

#[cfg(unix)]
#[test]
fn symlinked_cache_root_succeeds_on_publish_save_and_pull_and_preflight_blocks_post() {
    use crate::core::state::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
    use std::os::unix::fs::PermissionsExt as _;

    crate::test_helpers::with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let real_cache = temp.path().join("real-cache");
        std::fs::create_dir(&real_cache).expect("create real cache");
        std::fs::set_permissions(&real_cache, std::fs::Permissions::from_mode(0o755))
            .expect("loosen real cache perms");
        let sym_cache = temp.path().join("sym-cache");
        std::os::unix::fs::symlink(&real_cache, &sym_cache).expect("symlink cache root");

        let (endpoint, seen) = server(Upload::Accept);
        let creates = || {
            seen.lock()
                .expect("log")
                .lines
                .iter()
                .filter(|l| l.starts_with("POST /api/v2/projects/ "))
                .count()
        };
        let params = || crate::speleodb::SpeleoPublishParams {
            message: Some("Symlink cache publish".to_owned()),
            name: "SymCave".to_owned(),
            description: String::new(),
            country: "US".to_owned(),
            visibility: crate::speleodb::Visibility::Private,
            latitude: None,
            longitude: None,
        };
        let local = temp.path().join("local.stalx");
        write_file(&local, &line_survey("Local"), &extras_for(None));

        // 1. Broken cache_root (a regular file) must fail BEFORE any create POST.
        let blocked_root = temp.path().join("blocked-cache");
        std::fs::write(&blocked_root, b"not a dir").expect("write blocker");
        {
            let _blocked = TestCacheRoot::set(&blocked_root);
            let state = AppState::new().expect("state");
            assert!(state.open_project(local.clone()).success);
            {
                let mut session = state.speleodb.lock().expect("session");
                session.endpoint = Some(endpoint.clone());
                session.email = Some(ME.to_owned());
                session.token_store = TokenStore::from_in_memory_token("tok-1");
                session.rehydrate_attempted = true;
            }
            assert!(
                state.speleodb_publish(params()).is_err(),
                "publish must refuse an unusable cache root"
            );
            assert_eq!(
                creates(),
                0,
                "broken cache root must fail before sending create POST"
            );
        }

        // 2. Symlinked TestCacheRoot succeeds on Publish, Save, and Pull.
        let _cache = TestCacheRoot::set(&sym_cache);
        let state = AppState::new().expect("state");
        assert!(state.open_project(local).success);
        {
            let mut session = state.speleodb.lock().expect("session");
            session.endpoint = Some(endpoint.clone());
            session.email = Some(ME.to_owned());
            session.token_store = TokenStore::from_in_memory_token("tok-1");
            session.rehydrate_attempted = true;
        }
        let published = state
            .speleodb_publish(params())
            .expect("publish via symlinked cache root");
        assert_eq!(creates(), 1);
        let cached = PathBuf::from(&published.local_path);
        assert!(cached.exists());
        assert_eq!(
            std::fs::symlink_metadata(&real_cache)
                .expect("real cache meta")
                .permissions()
                .mode()
                & 0o777,
            0o700
        );

        let saved = state.save_project(None);
        assert!(
            saved.success,
            "save via symlinked cache root: {:?}",
            saved.error
        );

        // Pull replacement through the same symlinked cache root.
        let download = temp.path().join("download.stalx");
        let link = SpeleoLink {
            endpoint,
            project_id: published.project_id.clone(),
            project_name: "SymCave".to_owned(),
            base_commit_sha: Some("tip-2".to_owned()),
            has_unpushed_edits: false,
            last_edit_at: None,
            last_verify_at: None,
            undo_mode: None,
        };
        write_file(&download, &line_survey("Pulled"), &extras_for(Some(&link)));
        let prepared = state
            .prepare_download(
                &download,
                link.clone(),
                InheritedUndo::Drop,
                &crate::persistence::stalx_v2::DecodeOptions::default(),
            )
            .expect("prepare download");
        assert!(state.close_project().success);
        state
            .replace_cache_for_session(
                prepared,
                &cached,
                &link.project_id,
                LocalEditsPolicy::Discard,
                state.speleodb_session_generation(),
            )
            .expect("pull via symlinked cache root");
        assert_eq!(decoded(&cached).project.name, "Pulled");
    });
}

#[test]
fn confirmed_push_of_unordered_inherited_history_with_concurrent_edit_never_leaks_inherited_entry()
{
    use crate::persistence::stalx_v2::{History, RawJson};

    crate::test_helpers::with_isolated_config(|| {
        let temp = tempfile::tempdir().expect("temp");
        let _cache = TestCacheRoot::set(temp.path());

        let (upload_seen_tx, upload_seen_rx) = std::sync::mpsc::channel::<()>();
        let (release_upload_tx, release_upload_rx) = std::sync::mpsc::channel::<()>();
        let seen = Arc::new(Mutex::new(Seen::default()));
        let log = Arc::clone(&seen);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("addr").port();
        let endpoint = format!("http://127.0.0.1:{port}");
        std::thread::spawn(move || {
            let mut upload_count = 0usize;
            while let Ok((mut stream, _)) = listener.accept() {
                let request = read_request(&mut stream);
                let line = request.lines().next().unwrap_or_default().to_owned();
                let project = super::tests_support::sdk_fixture(&format!(
                    r#"{{"id":"{ID}","name":"Remote","permission":"READ_AND_WRITE","active_mutex":{{"user":"{ME}"}}}}"#
                ));
                let (status, body) = if line.contains("/user/") {
                    (
                        200,
                        super::tests_support::sdk_fixture(&format!(r#"{{"email":"{ME}"}}"#)),
                    )
                } else if line.contains("/revisions/") {
                    let commits = match upload_count {
                        0 => format!(r#"[{{"id":"{BASE}","parent_ids":[]}}]"#),
                        1 => format!(
                            r#"[{{"id":"{PUSHED}","parent_ids":["{BASE}"],"author_email":"{ME}"}},{{"id":"{BASE}","parent_ids":[]}}]"#
                        ),
                        _ => format!(
                            r#"[{{"id":"9999999","parent_ids":["{PUSHED}"],"author_email":"{ME}"}},{{"id":"{PUSHED}","parent_ids":["{BASE}"],"author_email":"{ME}"}},{{"id":"{BASE}","parent_ids":[]}}]"#
                        ),
                    };
                    (
                        200,
                        super::tests_support::sdk_fixture(&format!(r#"{{"commits":{commits}}}"#)),
                    )
                } else if line.contains("/upload/") {
                    upload_count += 1;
                    if let Ok(mut log) = log.lock() {
                        log.uploads.push(request.clone());
                    }
                    if upload_count == 1 {
                        let _ = upload_seen_tx.send(());
                        let _ = release_upload_rx.recv_timeout(std::time::Duration::from_secs(30));
                    }
                    let sha = if upload_count == 1 { PUSHED } else { "9999999" };
                    (
                        200,
                        format!(
                            r#"{{"project":{project},"hexsha":"{sha}","files":["project.stalx"],"message":"Saved","browser_url":null}}"#
                        ),
                    )
                } else {
                    (200, project)
                };
                if let Ok(mut log) = log.lock() {
                    log.lines.push(line);
                }
                let reply = format!(
                    "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\
                     Connection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(reply.as_bytes());
                let _ = stream.flush();
            }
        });

        let path = cache_path_in(temp.path(), ID);
        let link = SpeleoLink {
            endpoint: endpoint.clone(),
            project_id: ID.to_owned(),
            project_name: "Remote".to_owned(),
            base_commit_sha: Some(BASE.to_owned()),
            has_unpushed_edits: true,
            last_edit_at: Some("2024-01-01T00:00:00Z".to_owned()),
            last_verify_at: Some(chrono::Utc::now().to_rfc3339()),
            undo_mode: Some(UndoMode::Full),
        };
        let survey = line_survey("Remote");
        let mut extras = extras_for(Some(&link));
        let raw_entry = |ts: &str, name: &str| {
            let timestamp = chrono::DateTime::parse_from_rfc3339(ts)
                .expect("timestamp")
                .with_timezone(&chrono::Utc);
            RawJson::encode_history_entry(&crate::models::survey::HistoryEntry {
                timestamp,
                kind: "reverse_line".to_owned(),
                label: name.to_owned(),
                label_parts: Vec::new(),
                refs: crate::models::survey::changeset::HistoryRefs::default(),
                preview: crate::models::survey::changeset::RecordedPreview::default(),
                changes: crate::models::survey::Changeset::default(),
            })
            .expect("valid raw history entry")
        };
        // Shuffled inherited timestamps: 2099 sits BEFORE 2024 so undo.back() is 2024.
        extras.history = History {
            undo: vec![
                raw_entry("2023-01-01T00:00:00Z", "inherited-2023"),
                raw_entry("2099-01-01T00:00:00Z", "inherited-2099"),
                raw_entry("2024-01-01T00:00:00Z", "inherited-2024"),
            ],
            redo: Vec::new(),
        };
        extras.local.speleodb.unwound_from = Some(BASE.to_owned());
        extras.local.speleodb.inherited_through = Some(
            chrono::DateTime::parse_from_rfc3339("2099-01-01T00:00:00Z")
                .expect("2099")
                .with_timezone(&chrono::Utc),
        );
        write_file(&path, &survey, &extras);

        let state = Arc::new(AppState::new().expect("state"));
        assert!(state.open_project(path.clone()).success);
        {
            let mut session = state.speleodb.lock().expect("session");
            session.endpoint = Some(endpoint.clone());
            session.email = Some(ME.to_owned());
            session.token_store = TokenStore::from_in_memory_token("tok-1");
            session.rehydrate_attempted = true;
        }
        state.set_edit_enabled(true);
        state.speleodb_note_lock_acquired(Some(ID));

        let pusher = Arc::clone(&state);
        let cache_for_thread = temp.path().to_path_buf();
        let push_handle = std::thread::spawn(move || {
            let _cache = TestCacheRoot::set(&cache_for_thread);
            pusher.speleodb_push_only_acknowledged(Some("First push".to_owned()), true)
        });

        // Wait until the snapshot is in flight, then make a concurrent edit so
        // the confirmed push persists `saved_history` while keeping the live edit.
        let reached = upload_seen_rx
            .recv_timeout(std::time::Duration::from_secs(30))
            .is_ok();
        if !reached {
            let outcome = push_handle.join().expect("push thread");
            assert!(reached, "the push never reached the upload: {outcome:?}");
            return;
        }
        reverse_the_line(&state);
        release_upload_tx.send(()).expect("release server reply");

        let pushed = push_handle
            .join()
            .expect("push thread")
            .expect("push landed");
        // The edit made during the upload keeps the copy dirty, so the landed
        // commit is reported as unconfirmed: BASE still moves to it.
        assert!(
            matches!(pushed, PushResult::PushUnconfirmed { .. }),
            "{pushed:?}"
        );
        assert_eq!(
            state
                .speleodb_open_link()
                .expect("linked")
                .base_commit_sha
                .as_deref(),
            Some(PUSHED)
        );

        // On disk right after confirmed push: watermark cleared and 2099 purged.
        let after_push = decoded(&path);
        assert_eq!(after_push.extras.local.speleodb.inherited_through, None);
        assert!(
            after_push
                .extras
                .history
                .undo
                .iter()
                .all(|e| !e.as_str().contains("inherited-2099")),
            "saved_history must not retain inherited 2099 entry after clearing watermark: {:?}",
            after_push.extras.history.undo
        );

        // Save the concurrent edit and reopen cleanly.
        assert!(state.save_project(None).success);
        let reopened = AppState::new().expect("reopen state");
        assert!(reopened.open_project(path.clone()).success);
        {
            let mut session = reopened.speleodb.lock().expect("session");
            session.endpoint = Some(endpoint);
            session.email = Some(ME.to_owned());
            session.token_store = TokenStore::from_in_memory_token("tok-1");
            session.rehydrate_attempted = true;
        }
        reopened.set_edit_enabled(true);
        reopened.speleodb_note_lock_acquired(Some(ID));

        // Detached copy must not expose the inherited 2099 entry as local history.
        let detached = temp.path().join("detached.stalx");
        let saved_copy = reopened.execute(Command::SaveProject {
            path: Some(detached.clone()),
        });
        assert!(saved_copy.success, "{:?}", saved_copy.error);
        let detached_decoded = decoded(&detached);
        assert!(
            detached_decoded
                .extras
                .history
                .undo
                .iter()
                .all(|e| !e.as_str().contains("inherited-")),
            "detached copy leaked inherited history: {:?}",
            detached_decoded.extras.history.undo
        );

        // Subsequent push must also never upload the inherited 2099 entry.
        let second = reopened
            .speleodb_push_only(Some("Second push".to_owned()))
            .expect("second push");
        assert!(matches!(second, PushResult::Pushed { .. }), "{second:?}");
        let uploads = &seen.lock().expect("log").uploads;
        assert_eq!(uploads.len(), 2);
        assert!(
            !uploads[1].contains("inherited-2099"),
            "subsequent push must not expose inherited 2099 entry as local history"
        );
    });
}

#[test]
fn confirmed_push_persists_landing_and_undo_cleanup_in_one_atomic_write() {
    use super::open_file::local_persist_writes;

    for (label, mode, expected_base) in [
        ("200", Upload::Accept, PUSHED),
        ("304", Upload::NotModified, BASE),
    ] {
        crate::test_helpers::with_isolated_config(|| {
            let temp = tempfile::tempdir().expect("temp");
            let _cache = TestCacheRoot::set(temp.path());
            let (endpoint, _seen) = server(mode);
            let (path, state) = editing(temp.path(), &endpoint);
            reverse_the_line(&state);
            state.speleodb_set_unwound_from(Some("older-sha"));

            STAGE_LOCAL_WRITES.with(|slot| slot.set(None));
            let pushed = state
                .speleodb_push_only_acknowledged(Some(format!("Single write {label}")), true)
                .expect("push");
            let after_stage = STAGE_LOCAL_WRITES
                .with(std::cell::Cell::take)
                .expect("stage capture ran");
            let post_upload_writes = local_persist_writes() - after_stage;
            assert!(
                matches!(pushed, PushResult::Pushed { .. }),
                "{label}: {pushed:?}"
            );
            assert_eq!(
                post_upload_writes, 1,
                "{label}: confirmed push must merge landing and undo cleanup into one atomic write"
            );

            let on_disk = link_on_disk(&path).expect("linked");
            assert_eq!(on_disk.base_commit_sha.as_deref(), Some(expected_base));
            assert!(!on_disk.has_unpushed_edits);
            let file = decoded(&path);
            assert!(file.extras.history.undo.is_empty());
            assert!(file.extras.history.redo.is_empty());
            assert_eq!(file.extras.local.speleodb.unwound_from, None);
            assert_eq!(file.extras.local.speleodb.inherited_through, None);
            assert!(file.extras.local.speleodb.base_survey.is_some());
        });
    }
}
