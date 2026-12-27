//! Two addresses name one SpeleoDB server or two by what they name, never
//! by their text (`speleodb::auth::same_server`). The offline open itself is in
//! `speleodb_offline_open_tests`; here are the other places that ask, and the
//! check that no new one compares the text.

use std::path::{Path, PathBuf};

use super::open_file::FileState;
use super::stalx_fixtures::write_v2;
use super::AppState;
use crate::models::SpeleoLink;

const ID: &str = "11111111-1111-1111-1111-111111111111";
const SERVER: &str = "https://survey.example";
const RESPELLED: &str = "https://SURVEY.example:443/";
const OTHERS: [&str; 4] = [
    "https://other.example",
    "http://survey.example",
    "https://survey.example:8443",
    "https://survey.example/caves",
];

fn link_to(endpoint: &str) -> SpeleoLink {
    SpeleoLink {
        endpoint: endpoint.to_owned(),
        project_id: ID.to_owned(),
        project_name: "Remote".to_owned(),
        base_commit_sha: Some("abc1234".to_owned()),
        has_unpushed_edits: false,
        last_edit_at: None,
        last_verify_at: None,
        undo_mode: None,
    }
}

#[test]
fn a_release_is_offered_for_the_open_project_however_its_server_is_spelled() {
    // The consent Reload, Discard and Switch to Read Only Mode take. Without it
    // they fail with "The project or account changed. Try again.".
    // Injection: `open.endpoint != link.endpoint` in `speleodb_project_access_at`.
    crate::test_helpers::with_isolated_config(|| {
        let dir = tempfile::tempdir().expect("temp");
        let open = dir.path().join("open.stalx");
        write_v2(&open, "Remote", Some(&link_to(SERVER)));
        let state = AppState::new().expect("state");
        assert!(state.open_project(open.clone()).success);
        {
            let mut session = state.speleodb_session_lock().expect("session lock");
            session.endpoint = Some(format!("{SERVER}/"));
            session.email = Some("diver@example.com".to_owned());
            session.token_store = crate::speleodb::auth::TokenStore::from_in_memory_token("tok");
            session.rehydrate_attempted = true;
        }
        let offered_at = |path: &Path, endpoint: &str| {
            write_v2(path, "Remote", Some(&link_to(endpoint)));
            state
                .speleodb_project_access_at(path.to_string_lossy().into_owned(), true)
                .expect("inspection")
                .expect("linked")
                .release_context
                .is_some()
        };
        // Consent is bound to the open file, even for the same project.
        assert!(!offered_at(&dir.path().join("copy.stalx"), SERVER));
        let offered = |endpoint: &str| offered_at(&open, endpoint);
        assert!(offered(SERVER));
        assert!(offered(RESPELLED));
        for other in OTHERS {
            assert!(!offered(other), "{other} is another server");
        }
    });
}

#[test]
fn respelling_a_links_server_keeps_what_is_known_about_its_base() {
    // The digest of BASE's survey tells a stale "not uploaded" mark from real
    // work. It belongs to the project on its server, not to a spelling of it.
    // Injection: `old.endpoint == link.endpoint` in `FileState::set_speleo_link`.
    let relinked = |endpoint: &str| {
        let mut file = FileState::default();
        file.set_speleo_link(Some(&link_to(SERVER)));
        file.extras.local.speleodb.base_survey = Some("digest".to_owned());
        file.set_speleo_link(Some(&link_to(endpoint)));
        file.extras.local.speleodb.base_survey
    };
    assert_eq!(relinked(RESPELLED).as_deref(), Some("digest"));
    for other in OTHERS {
        assert_eq!(relinked(other), None, "{other} is another server");
    }
}

/// Whether `operand` is an endpoint's own text: `endpoint`, `&link.endpoint`,
/// `open.endpoint.as_str()`, but not `normalize_endpoint(&link.endpoint)`.
fn is_endpoint_text(operand: &str) -> bool {
    let name = operand.trim_start_matches(['&', '*', '(', '!']);
    let name = [
        ".as_str()",
        ".as_deref()",
        ".as_ref()",
        ".clone()",
        ".to_owned()",
        "()",
    ]
    .iter()
    .fold(name, |name, suffix| {
        name.strip_suffix(suffix).unwrap_or(name)
    });
    name.ends_with("endpoint")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.'))
}

/// The comparisons of an endpoint's text in `source`, test modules left out.
fn endpoint_text_comparisons(source: &str) -> Vec<String> {
    let production = source
        .split("#[cfg(test)]\n#[expect(")
        .next()
        .and_then(|s| s.split("#[cfg(test)]\nmod tests").next())
        .unwrap_or_default();
    let words: Vec<&str> = production
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .flat_map(str::split_whitespace)
        .collect();
    let mut found: Vec<String> = words
        .windows(3)
        .filter(|w| matches!(w, [_, "==" | "!=", _]))
        .filter(|w| !w[0].contains("Endpoint::") && !w[2].contains("Endpoint::"))
        .filter(|w| is_endpoint_text(w[0]) || is_endpoint_text(w[2].trim_end_matches([')', ','])))
        .map(|w| w.join(" "))
        .collect();
    found.extend(
        words
            .iter()
            .filter(|w| w.contains("endpoint.eq(") || w.contains("endpoint.eq_ignore_ascii_case("))
            .map(|w| (*w).to_owned()),
    );
    found
}

fn rust_sources(dir: &Path, into: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).expect("source dir").flatten() {
        let path = entry.path();
        if path.is_dir() {
            rust_sources(&path, into);
        } else if path.extension().is_some_and(|e| e == "rs")
            && !path
                .file_stem()
                .is_some_and(|n| n.to_string_lossy().ends_with("tests"))
        {
            into.push(path);
        }
    }
}

#[test]
fn no_code_compares_endpoints_as_text() {
    // The check sees what it is for, over line breaks too, and lets the server
    // comparison through.
    for text in [
        "if link.endpoint != endpoint {",
        "old.endpoint == link.endpoint && x",
        "|| now_endpoint\n    != endpoint",
        "(a.endpoint.as_str() == b)",
        "a.endpoint.as_ref() == b.as_ref()",
        "a.endpoint.eq_ignore_ascii_case(b)",
    ] {
        assert_eq!(endpoint_text_comparisons(text).len(), 1, "{text}");
    }
    for fine in [
        "same_server(&link.endpoint, endpoint)",
        "normalize_endpoint(&link.endpoint) == normalize_endpoint(endpoint)",
        "endpoint == Endpoint::Login",
        "// link.endpoint != endpoint",
    ] {
        assert!(endpoint_text_comparisons(fine).is_empty(), "{fine}");
    }

    let core = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut sources = Vec::new();
    for dir in ["src", "../speleodb/src", "../../src"] {
        rust_sources(&core.join(dir), &mut sources);
    }
    assert!(sources.len() > 100, "the sources are where they were");
    let found: Vec<String> = sources
        .iter()
        .flat_map(|path| {
            let source = std::fs::read_to_string(path).expect("source");
            endpoint_text_comparisons(&source)
                .into_iter()
                .map(|hit| format!("{}: {hit}", path.display()))
                .collect::<Vec<_>>()
        })
        .collect();
    assert!(
        found.is_empty(),
        "compare servers with `speleodb::auth::same_server`, not the text of their \
         addresses:\n{}",
        found.join("\n")
    );
}
