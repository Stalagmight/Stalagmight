//! The capability probe a SpeleoDB-linked older-format project waits on:
//! asked of a loopback server signed in to, it reads the formats header from
//! a successful reply only, under the link's own endpoint key, and never
//! lets one server's answer unlock a project linked to another.
//! Synthetic files only.

use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use tempfile::TempDir;

use super::legacy_upgrade_tests::{forget_backups, unique_stem};
use super::stalx_fixtures::legacy_linked_project;
use super::AppState;
use crate::core::Command;
use crate::models::SpeleoLink;
use crate::persistence::stalx_v2::{self, Format};
use crate::speleodb::formats::note_formats;

/// A loopback SpeleoDB that answers every request `status` with the
/// formats header set to `formats` (none when `None`); the request lines it
/// saw.
fn server(status: u16, formats: Option<&str>) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&seen);
    let header = formats.map_or_else(String::new, |f| {
        format!("X-Stalagmight-Accepts-Formats: {f}\r\n")
    });
    std::thread::spawn(move || {
        while let Ok((mut stream, _)) = listener.accept() {
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(150)));
            let mut req = Vec::new();
            let mut chunk = [0_u8; 4096];
            while let Ok(n) = stream.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&chunk[..n]);
            }
            let line = String::from_utf8_lossy(&req)
                .lines()
                .next()
                .unwrap_or_default()
                .to_owned();
            log.lock().unwrap().push(line);
            let body = r#"{"email":"me@example.com"}"#;
            let reply = format!(
                "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\n{header}\
                 Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(reply.as_bytes());
        }
    });
    (base, seen)
}

fn sign_in(state: &AppState, endpoint: &str) {
    let mut session = state.speleodb_session_lock().unwrap();
    session.endpoint = Some(endpoint.to_owned());
    session.email = Some("me@example.com".to_owned());
    session.token_store = crate::speleodb::auth::TokenStore::from_in_memory_token("tok");
    session.rehydrate_attempted = true;
}

/// An older-format project at a fresh path in `dir`, linked to `endpoint`,
/// open in a state signed in to `signed_in`.
fn open_linked(dir: &Path, stem: &str, endpoint: &str, signed_in: &str) -> (AppState, PathBuf) {
    let link = SpeleoLink {
        endpoint: endpoint.to_owned(),
        project_id: "11111111-1111-1111-1111-111111111111".to_owned(),
        project_name: "Linked".to_owned(),
        base_commit_sha: Some("abc123".to_owned()),
        has_unpushed_edits: false,
        last_edit_at: None,
        last_verify_at: None,
        undo_mode: None,
    };
    let path = legacy_linked_project(&dir.join(format!("{stem}.stalx")), Some(&link));
    let state = AppState::new().unwrap();
    sign_in(&state, signed_in);
    let opened = state.execute(Command::OpenProject { path: path.clone() });
    assert!(opened.success, "{:?}", opened.error);
    (state, path)
}

fn can_upgrade(state: &AppState) -> bool {
    state
        .check_format_upgrade()
        .and_then(|view| view.awaiting_upgrade)
        .expect("still waiting")
        .can_upgrade
}

/// A 200 listing `1,2` lets Upgrade through, and the probe names the link's
/// endpoint however it is spelled: the link ends in `/`, the session does
/// not. Injection: key the probe on the raw endpoint and the trailing slash
/// keeps the project waiting.
#[test]
fn a_success_listing_version_2_unlocks_the_upgrade() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("probe-unlocks");
        let (base, seen) = server(200, Some("1,2"));
        let (state, path) = open_linked(dir.path(), &stem, &format!("{base}/"), &base);

        assert!(state.accept_format_upgrade(false).is_err(), "not asked yet");
        assert!(can_upgrade(&state));
        assert_eq!(seen.lock().unwrap().len(), 1);
        assert!(seen.lock().unwrap()[0].starts_with("GET /api/v2/user/ "));
        let accepted = state.accept_format_upgrade(false).expect("accepted");
        assert!(accepted.saved.success, "{:?}", accepted.saved.error);
        assert_eq!(stalx_v2::sniff(&std::fs::read(&path).unwrap()), Format::V2);
        forget_backups(&stem);
    });
}

/// A 200 without the header keeps the project waiting, and the server is
/// asked once per interval however often the banner re-checks. Injection:
/// drop `probe_due` and the second check reaches the server.
#[test]
fn a_success_without_the_header_keeps_it_waiting() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("probe-silent");
        let (base, seen) = server(200, None);
        let (state, path) = open_linked(dir.path(), &stem, &base, &base);
        let original = std::fs::read(&path).unwrap();

        assert!(!can_upgrade(&state));
        assert!(!can_upgrade(&state));
        assert_eq!(seen.lock().unwrap().len(), 1, "one probe per interval");
        assert!(state.accept_format_upgrade(false).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), original);
        forget_backups(&stem);
    });
}

/// A later error reply from the server, without the header, leaves a known
/// listing of version 2 in place: a failing server says nothing about its
/// formats. Injection: record the headers of every status in the SDK's
/// error path and the 503 forgets the 2.
#[test]
fn a_later_error_reply_keeps_a_known_listing() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("probe-5xx");
        let (base, seen) = server(503, None);
        let (state, _path) = open_linked(dir.path(), &stem, &base, &base);
        note_formats(&base, [1, 2].into());

        let read = crate::speleodb::client::get_project(
            &base,
            "tok",
            false,
            "11111111-1111-1111-1111-111111111111",
        );
        assert!(read.is_err());
        assert!(!seen.lock().unwrap().is_empty(), "the server was asked");
        assert!(can_upgrade(&state), "the 503 kept the listing");
        forget_backups(&stem);
    });
}

/// Server A listing version 2 never unlocks a project linked to server B,
/// and a session signed in to A never probes on B's behalf. Injection: drop
/// the comparison of the signed-in endpoint with the link's and B is probed
/// with A's token.
#[test]
fn one_servers_listing_never_unlocks_a_project_linked_to_another() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("probe-other");
        let (a, seen_a) = server(200, Some("1,2"));
        let (b, seen_b) = server(200, None);
        let (state, _path) = open_linked(dir.path(), &stem, &b, &a);

        assert!(!can_upgrade(&state));
        assert!(seen_a.lock().unwrap().is_empty(), "A was not asked about B");
        assert!(seen_b.lock().unwrap().is_empty(), "not signed in to B");
        note_formats(&a, [1, 2].into());
        assert!(!can_upgrade(&state));
        assert!(state.accept_format_upgrade(false).is_err());
        forget_backups(&stem);
    });
}
