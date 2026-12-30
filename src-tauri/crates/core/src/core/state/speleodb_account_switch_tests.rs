//! A reply to the PREVIOUS account never changes the current one (#840 S6).
//!
//! Reads (the project list, the status, the collaborators) are not serialized
//! with sign-in, so account A's reply can land after account B signed in. Each
//! test holds A's reply on a loopback server until B's session is published,
//! then lets it land. All data is synthetic.

use std::io::{Read as _, Write as _};
use std::net::{TcpListener, TcpStream};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use super::tests_support::sdk_fixture;
use super::AppState;
use crate::speleodb::{SpeleoCollaborator, SpeleoDbAction, SpeleoErrorDto};
use crate::test_helpers::{with_isolated_config, ConfigHandoff};

const PROJECT: &str = "11111111-1111-1111-1111-111111111111";
const FIRST: &str = "first@example.com";
const SECOND: &str = "second@example.com";
const TOKEN_FIRST: &str = "tok-first";
const TOKEN_FIRST_RENEWED: &str = "tok-first-renewed";
const TOKEN_SECOND: &str = "tok-second";

/// Logged when the held request arrives.
const REVOKED_FROM_HERE: &str = "-- held --";

/// The one request path whose reply waits for the test, and how it is answered.
#[derive(Clone, Copy)]
struct Held {
    path: &'static str,
    token: &'static str,
    status: u16,
    body: &'static str,
}

/// A SpeleoDB that knows both accounts by token. Every request gets its own
/// thread, so a held reply never blocks another account's.
struct Server {
    url: String,
    /// `"<request line> <token>"` per request.
    seen: Arc<Mutex<Vec<String>>>,
    arrived: mpsc::Receiver<()>,
    release: mpsc::Sender<()>,
}

impl Server {
    /// `dead`: tokens the server rejects on the whoami, revoked when the held
    /// request arrives (until then they sign in).
    fn start(held: Option<Held>, dead: &'static [&'static str]) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let url = format!(
            "http://127.0.0.1:{}",
            listener.local_addr().expect("addr").port()
        );
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (arrived_tx, arrived) = mpsc::channel();
        let (release, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let log = Arc::clone(&seen);
        std::thread::spawn(move || {
            while let Ok((stream, _)) = listener.accept() {
                let (log, arrived, release) = (
                    Arc::clone(&log),
                    arrived_tx.clone(),
                    Arc::clone(&release_rx),
                );
                std::thread::spawn(move || serve(stream, held, dead, &log, &arrived, &release));
            }
        });
        Self {
            url,
            seen,
            arrived,
            release,
        }
    }

    fn wait_until_held(&self) {
        self.arrived
            .recv_timeout(Duration::from_secs(10))
            .expect("the first account's request reached the server");
    }

    fn let_it_answer(&self) {
        self.release.send(()).expect("the held request is waiting");
    }

    fn requests(&self, path: &str) -> Vec<String> {
        let seen = self.seen.lock().expect("log");
        seen.iter().filter(|r| r.contains(path)).cloned().collect()
    }
}

fn serve(
    mut stream: TcpStream,
    held: Option<Held>,
    dead: &[&str],
    log: &Mutex<Vec<String>>,
    arrived: &mpsc::Sender<()>,
    release: &Mutex<mpsc::Receiver<()>>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut request = Vec::new();
    let mut chunk = [0u8; 4096];
    while !request.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => request.extend_from_slice(chunk.get(..n).unwrap_or_default()),
        }
    }
    let request = String::from_utf8_lossy(&request).into_owned();
    let line = request.lines().next().unwrap_or_default().to_owned();
    // Longest first: one token is a prefix of another.
    let token = [TOKEN_FIRST_RENEWED, TOKEN_FIRST, TOKEN_SECOND]
        .into_iter()
        .find(|t| request.contains(*t))
        .unwrap_or_default();
    log.lock().expect("log").push(format!("{line} {token}"));
    let held = held.filter(|h| line.contains(h.path) && h.token == token);
    let (status, body) = if let Some(held) = held {
        log.lock().expect("log").push(REVOKED_FROM_HERE.to_owned());
        let _ = arrived.send(());
        let _ = release
            .lock()
            .expect("release")
            .recv_timeout(Duration::from_secs(20));
        (held.status, held.body.to_owned())
    } else if line.contains("/permissions/user/") {
        let user = if token == TOKEN_SECOND { "bo" } else { "ann" };
        (
            200,
            format!(
                r#"{{"permissions":[{{"user":"{user}@example.org","level":"ADMIN"}}],"project":{{}}}}"#
            ),
        )
    } else if line.contains("/autocomplete/") {
        (200, "[]".to_owned())
    } else if line.contains("/user/") {
        let revoked = log
            .lock()
            .expect("log")
            .iter()
            .any(|r| r == REVOKED_FROM_HERE);
        if revoked && dead.contains(&token) {
            (401, r#"{"detail":"Invalid token."}"#.to_owned())
        } else {
            let email = if token == TOKEN_SECOND { SECOND } else { FIRST };
            (200, format!(r#"{{"email":"{email}"}}"#))
        }
    } else {
        (200, "[]".to_owned())
    };
    let body = sdk_fixture(&body);
    let _ = stream.write_all(
        format!(
            "HTTP/1.1 {status} Reply\r\nContent-Type: application/json\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .as_bytes(),
    );
    let _ = stream.flush();
}

fn sign_in(state: &AppState, url: &str, token: &str) {
    state
        .speleodb_login(
            Some(url.to_owned()),
            None,
            None,
            None,
            Some(token.to_owned()),
        )
        .expect("sign in");
}

fn session_email(state: &AppState) -> Option<String> {
    state.speleodb_session_status().expect("status").user_email
}

fn saved_token(state: &AppState) -> Option<String> {
    state
        .config
        .lock()
        .expect("config")
        .speleodb
        .token
        .0
        .clone()
}

fn people(list: &[SpeleoCollaborator]) -> Vec<&str> {
    list.iter().map(|c| c.email.as_str()).collect()
}

fn cached_listings(state: &AppState) -> usize {
    state.speleodb_collaborators.lock().expect("cache").len()
}

/// Sign in as the first account, start `call`, hold its reply, run `meanwhile`
/// (the account change), let the reply land, and return what `call` answered.
fn while_first_waits<T: Send>(
    server: &Server,
    state: &AppState,
    call: impl FnOnce(&AppState) -> T + Send,
    meanwhile: impl FnOnce(&AppState),
) -> T {
    sign_in(state, &server.url, TOKEN_FIRST);
    let config = ConfigHandoff::capture();
    std::thread::scope(|scope| {
        let waiting = scope.spawn(move || {
            let _config = config.adopt();
            call(state)
        });
        server.wait_until_held();
        meanwhile(state);
        server.let_it_answer();
        waiting.join().expect("the held call")
    })
}

fn assert_second_is_untouched(state: &AppState) {
    assert_eq!(session_email(state).as_deref(), Some(SECOND));
    assert_eq!(
        saved_token(state).as_deref(),
        Some(TOKEN_SECOND),
        "the second account's saved token survives too"
    );
}

#[test]
fn a_late_401_for_the_previous_account_does_not_sign_the_new_one_out() {
    with_isolated_config(|| {
        let server = Server::start(
            Some(Held {
                path: "/projects/",
                token: TOKEN_FIRST,
                status: 401,
                body: r#"{"detail":"Invalid token."}"#,
            }),
            &[TOKEN_FIRST],
        );
        let state = AppState::new().expect("state");
        let answer: Result<_, SpeleoErrorDto> =
            while_first_waits(&server, &state, AppState::speleodb_list_projects, |state| {
                sign_in(state, &server.url, TOKEN_SECOND);
            });
        let error = answer.expect_err("the first account's list was refused");
        assert_ne!(
            error.action,
            SpeleoDbAction::ReLogin,
            "nothing may read it as `sign in again` about the second account"
        );
        assert_second_is_untouched(&state);
        assert!(state.speleodb_list_projects().is_ok());
    });
}

#[test]
fn an_ambiguous_403_is_asked_about_with_the_token_it_was_sent_with() {
    with_isolated_config(|| {
        let server = Server::start(
            Some(Held {
                path: "/permissions/user/",
                token: TOKEN_FIRST,
                status: 403,
                body: r#"{"detail":"denied"}"#,
            }),
            &[TOKEN_FIRST],
        );
        let state = AppState::new().expect("state");
        let answer = while_first_waits(
            &server,
            &state,
            |state| state.speleodb_project_collaborators(PROJECT.to_owned()),
            |state| {
                sign_in(state, &server.url, TOKEN_SECOND);
            },
        );
        assert!(answer.is_err(), "nothing of the first account: {answer:?}");
        // One whoami per sign-in, then the one that settles the 403.
        let whoami: Vec<_> = server
            .requests("/user/ ")
            .into_iter()
            .filter(|r| !r.contains("/permissions/"))
            .collect();
        assert_eq!(whoami.len(), 3, "{whoami:?}");
        assert!(
            whoami.last().is_some_and(|r| r.ends_with(TOKEN_FIRST)),
            "{whoami:?}"
        );
        assert_second_is_untouched(&state);
    });
}

#[test]
fn a_late_401_for_a_replaced_token_keeps_the_same_accounts_new_session() {
    with_isolated_config(|| {
        let server = Server::start(
            Some(Held {
                path: "/projects/",
                token: TOKEN_FIRST,
                status: 401,
                body: r#"{"detail":"Invalid token."}"#,
            }),
            &[TOKEN_FIRST],
        );
        let state = AppState::new().expect("state");
        let answer =
            while_first_waits(&server, &state, AppState::speleodb_list_projects, |state| {
                sign_in(state, &server.url, TOKEN_FIRST_RENEWED);
            });
        assert!(answer.is_err());
        assert_eq!(session_email(&state).as_deref(), Some(FIRST));
        assert_eq!(saved_token(&state).as_deref(), Some(TOKEN_FIRST_RENEWED));
    });
}

#[test]
fn a_401_for_the_live_token_still_ends_its_session() {
    with_isolated_config(|| {
        let server = Server::start(
            Some(Held {
                path: "/projects/",
                token: TOKEN_FIRST,
                status: 401,
                body: r#"{"detail":"Invalid token."}"#,
            }),
            &[TOKEN_FIRST],
        );
        let state = AppState::new().expect("state");
        let answer = while_first_waits(&server, &state, AppState::speleodb_list_projects, |_| {});
        assert_eq!(answer.expect_err("refused").action, SpeleoDbAction::ReLogin);
        assert_eq!(session_email(&state), None);
        assert_eq!(saved_token(&state), None);
    });
}

#[test]
fn a_late_collaborator_listing_is_neither_returned_nor_kept() {
    // The second account signs in, or the first only signs out: either way the
    // first account's people must not outlive its session.
    type Change = fn(&AppState, &str);
    let changes: [(&str, Change); 2] = [
        ("switch", |state, url| {
            sign_in(state, url, TOKEN_SECOND);
        }),
        ("sign-out", |state, _| {
            state.speleodb_logout().expect("sign out");
        }),
    ];
    for (what, change) in changes {
        with_isolated_config(|| {
            let server = Server::start(
                Some(Held {
                    path: "/permissions/user/",
                    token: TOKEN_FIRST,
                    status: 200,
                    body: r#"{"permissions":[{"user":"ann@example.org","level":"ADMIN"}],"project":{}}"#,
                }),
                &[],
            );
            let state = AppState::new().expect("state");
            let answer = while_first_waits(
                &server,
                &state,
                |state| state.speleodb_project_collaborators(PROJECT.to_owned()),
                |state| change(state, &server.url),
            );
            assert!(answer.is_err(), "{what}: {answer:?}");
            assert_eq!(cached_listings(&state), 0, "{what}: nothing is kept");
        });
    }
}

#[test]
fn only_another_account_drops_the_cached_collaborators() {
    with_isolated_config(|| {
        let server = Server::start(None, &[]);
        let state = AppState::new().expect("state");
        let ask = || {
            state
                .speleodb_project_collaborators(PROJECT.to_owned())
                .expect("collaborators")
        };
        sign_in(&state, &server.url, TOKEN_FIRST);
        assert_eq!(people(&ask()), ["ann@example.org", FIRST]);
        let asked = server.requests("/permissions/user/").len();

        // The same account again, its server spelled differently: still known.
        sign_in(&state, &format!("{}/", server.url), TOKEN_FIRST_RENEWED);
        assert_eq!(people(&ask()), ["ann@example.org", FIRST]);
        assert_eq!(server.requests("/permissions/user/").len(), asked);

        sign_in(&state, &server.url, TOKEN_SECOND);
        assert_eq!(cached_listings(&state), 0, "forgotten at the switch itself");
        assert_eq!(people(&ask()), ["bo@example.org", SECOND]);
    });
}

#[test]
fn credentials_replaced_from_the_settings_file_drop_the_cached_collaborators() {
    with_isolated_config(|| {
        let server = Server::start(None, &[]);
        let state = AppState::new().expect("state");
        sign_in(&state, &server.url, TOKEN_FIRST);
        state
            .speleodb_project_collaborators(PROJECT.to_owned())
            .expect("collaborators");
        assert_eq!(cached_listings(&state), 1);

        // Another Stalagmight on this computer signed in as the second account.
        let mut on_disk = state.get_config();
        on_disk.speleodb.email = Some(SECOND.to_owned());
        on_disk.speleodb.token.0 = Some(TOKEN_SECOND.to_owned());
        on_disk.save().expect("write the settings file");
        on_disk.save_speleodb().expect("write the credentials");

        let (_, auth_changed) = state.reload_config().expect("reload");
        assert!(auth_changed);
        assert_eq!(cached_listings(&state), 0);
        assert_eq!(session_email(&state).as_deref(), Some(SECOND));
    });
}

/// The late 401 lands while the second account's sign-in is still on the network:
/// whether the first account signed out before it (nobody is signed in then) or is
/// the one being replaced, the sign-in it has nothing to do with goes through.
#[test]
fn a_late_401_during_a_sign_in_does_not_refuse_it() {
    for signed_out_first in [true, false] {
        with_isolated_config(|| {
            let whoami = Server::start(
                Some(Held {
                    path: "/user/ ",
                    token: TOKEN_SECOND,
                    status: 200,
                    body: r#"{"email":"second@example.com"}"#,
                }),
                &[],
            );
            let state = AppState::new().expect("state");
            sign_in(&state, &whoami.url, TOKEN_FIRST);
            if signed_out_first {
                state.speleodb_logout().expect("sign out");
            }
            let config = ConfigHandoff::capture();
            std::thread::scope(|scope| {
                let (state, url) = (&state, whoami.url.as_str());
                let signing_in = scope.spawn(move || {
                    let _config = config.adopt();
                    sign_in(state, url, TOKEN_SECOND);
                });
                whoami.wait_until_held();
                state.speleodb_forget_rejected((url, TOKEN_FIRST));
                assert_eq!(session_email(state), None);
                whoami.let_it_answer();
                signing_in.join().expect("the second account signs in");
            });
            assert_second_is_untouched(&state);
        });
    }
}

#[test]
fn a_sign_out_during_a_sign_in_still_refuses_it() {
    with_isolated_config(|| {
        let server = Server::start(
            Some(Held {
                path: "/user/ ",
                token: TOKEN_SECOND,
                status: 200,
                body: r#"{"email":"second@example.com"}"#,
            }),
            &[],
        );
        let state = AppState::new().expect("state");
        let answer = while_first_waits(
            &server,
            &state,
            |state| {
                state.speleodb_login(
                    Some(server.url.clone()),
                    None,
                    None,
                    None,
                    Some(TOKEN_SECOND.to_owned()),
                )
            },
            |state| {
                state.speleodb_logout().expect("sign out");
            },
        );
        assert!(answer.is_err());
        assert_eq!(session_email(&state), None);
    });
}

#[cfg(debug_assertions)]
#[test]
fn reload_config_validates_endpoint_when_only_insecure_http_changes() {
    with_isolated_config(|| {
        let state = AppState::new().expect("state");
        let mut cfg = state.get_config();
        cfg.speleodb.endpoint = Some("http://speleodb.lan".to_owned());
        cfg.speleodb.insecure_http = true;
        state
            .update_config(cfg.clone())
            .expect("plain HTTP allowed in debug build when insecure_http=true");

        // Now flip insecure_http to false on disk without changing the endpoint.
        cfg.speleodb.insecure_http = false;
        cfg.save().expect("write updated config to disk");

        let err = state
            .reload_config()
            .expect_err("reload_config must reject plain HTTP once insecure_http=false");
        assert!(err.to_string().contains("HTTPS"), "unexpected error: {err}");
    });
}
