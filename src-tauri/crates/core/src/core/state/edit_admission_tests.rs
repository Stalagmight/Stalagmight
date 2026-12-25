//! #840 S9: the SpeleoDB lock check runs the same way whichever editing action
//! is used.
//!
//! The table [`calls`] holds one call per public mutation entry point, checked
//! against `misc_state_tests::MUTATION_ENTRYPOINTS` (which a source scan keeps
//! complete), and each test runs all of them from the same starting state: a
//! finished check that found the lock gone, and an interval that has run out.

use std::io::Write as _;
use std::net::TcpListener;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

use super::misc_state_tests::{import_config, MUTATION_ENTRYPOINTS};
use super::speleodb::PendingReverify;
use super::speleodb_nonblocking_tests::{
    an_edit, editing_session, project_held_by, read_request, wait_for_reverify, ME,
};
use super::tests_support::sdk_fixture;
use super::AppState;
use crate::core::command::{EDIT_DISABLED_CODE, EDIT_REVERIFY_DIVERGED_CODE};
use crate::core::{CommandResult, VirtualShotMode};
use crate::models::{
    ClosureStrategy, CombineLinesOptions, CombinePick, ShotData, SplitAt, SplitLineOptions,
    StationRef,
};
use crate::persistence::stalx_v2::ReadOnly;
use crate::persistence::ResolvedWarning;
use crate::test_helpers::with_isolated_config;

/// An endpoint nothing listens on: a check started against it fails offline.
const OFFLINE: &str = "http://127.0.0.1:9";

/// One entry point and a call of it, answering its refusal (`None`: it ran).
type Call = (&'static str, Box<dyn Fn(&AppState) -> Option<String>>);

/// Every mutation entry point, called on the open project of `state`. Whether
/// a call would go on to succeed does not matter: admission comes first.
fn calls(state: &AppState) -> Vec<Call> {
    fn command(name: &'static str, run: impl Fn(&AppState) -> CommandResult + 'static) -> Call {
        (
            name,
            Box::new(move |state| {
                let result = run(state);
                (!result.success).then(|| result.error.unwrap_or_default())
            }),
        )
    }
    let (line, shot) = {
        let guard = state.project.lock().expect("project");
        let line = guard.as_ref().expect("open").lines().first().expect("line");
        (line.id, line.shots.first().expect("shot").id)
    };
    let path = state.open_project_path().expect("open path");
    let names = || ("A".to_string(), "B".to_string());
    let color = || Some("#123456".to_string());
    let shots = || -> Vec<ShotData> { import_config("Imp").shots };
    let ignore = ResolvedWarning {
        line_id: line,
        shot_id: shot,
        warning_code: "SHORT_SHOT".to_string(),
        resolved_at: chrono::Utc::now(),
        resolved_comment: None,
        shot_uuid: None,
    };
    vec![
        command("execute", |s| s.execute(an_edit("any command"))),
        command("undo", AppState::undo),
        command("redo", AppState::redo),
        command("undo_to", |s| s.undo_to(0)),
        command("redo_to", |s| s.redo_to(0)),
        command("update_project_settings", |s| {
            s.update_project_settings("Remote".to_string(), s.get_config().validation)
        }),
        command("set_surface_elevation", |s| {
            s.set_surface_elevation(Some(12.0))
        }),
        command("execute_delete_shot_and_split", move |s| {
            s.execute_delete_shot_and_split(line, shot, names().0, names().1)
        }),
        command("execute_delete_shot_and_split_with_color", move |s| {
            s.execute_delete_shot_and_split_with_color(line, shot, names().0, names().1, color())
        }),
        command("execute_delete_shot_range_split", move |s| {
            s.execute_delete_shot_range_split(line, shot, shot, names().0, names().1)
        }),
        command("execute_delete_shot_range_split_with_color", move |s| {
            s.execute_delete_shot_range_split_with_color(line, shot, shot, names(), color())
        }),
        command("execute_delete_shot_range_shift", move |s| {
            s.execute_delete_shot_range_shift(line, shot, shot)
        }),
        command("execute_delete_last_shot_and_line", move |s| {
            s.execute_delete_last_shot_and_line(line, shot)
        }),
        command("execute_split_shot_at_distance", move |s| {
            s.execute_split_shot_at_distance(line, shot, 1.0)
        }),
        command("execute_split_line", move |s| {
            s.execute_split_line(line, split_at(), split_names())
        }),
        command("execute_combine_lines", move |s| {
            s.execute_combine_lines(
                line,
                line + 1,
                CombineLinesOptions {
                    name: "A".to_string(),
                    color: "#111111".to_string(),
                    swap_lr: false,
                    comment_pick: CombinePick::Kept,
                    name_pick: CombinePick::Kept,
                    join: None,
                },
            )
        }),
        command("execute_create_and_merge", move |s| {
            s.execute_create_and_merge(
                Some("Imp".to_string()),
                None,
                None,
                "#00ff00".to_string(),
                None,
                shots(),
                0,
                StationRef::new(line, 1),
                ClosureStrategy::Batch,
            )
        }),
        command("execute_create_and_merge_in_cave_section", move |s| {
            s.execute_create_and_merge_in_cave_section(
                Some("Imp".to_string()),
                None,
                None,
                "#00ff00".to_string(),
                None,
                shots(),
                0,
                StationRef::new(line, 1),
                ClosureStrategy::Batch,
                None,
            )
        }),
        command("execute_import_lines", |s| {
            s.execute_import_lines(
                vec![import_config("Imp")],
                Vec::new(),
                None,
                Vec::new(),
                Vec::new(),
                VirtualShotMode::Auto,
            )
        }),
        command("execute_import_lines_all_or_nothing", |s| {
            s.execute_import_lines_all_or_nothing(
                vec![import_config("Imp")],
                None,
                Vec::new(),
                Vec::new(),
                VirtualShotMode::Auto,
            )
        }),
        command("execute_tml_import_sections", |s| {
            s.execute_tml_import_sections(
                vec![import_config("Imp")],
                Vec::new(),
                None,
                Vec::new(),
                Vec::new(),
                VirtualShotMode::Auto,
                Some(10.0),
            )
        }),
        command("track_imported_file", |s| {
            s.track_imported_file("hash".to_string())
        }),
        command("track_line_hashes", |s| {
            s.track_line_hashes(vec!["hash".to_string()])
        }),
        command("set_project_name_for_path", move |s| {
            s.set_project_name_for_path(path.clone(), "Renamed".to_string())
        }),
        (
            "save_resolved_warning_gated",
            Box::new(move |s| s.save_resolved_warning_gated(&ignore).err()),
        ),
        (
            "delete_resolved_warning_gated",
            Box::new(move |s| {
                s.delete_resolved_warning_gated(line, shot, "SHORT_SHOT", None)
                    .err()
            }),
        ),
    ]
}

fn split_at() -> SplitAt {
    SplitAt::Station { station_index: 1 }
}

fn split_names() -> SplitLineOptions {
    SplitLineOptions {
        name_a: "A".to_string(),
        name_b: "B".to_string(),
        color_a: "#111111".to_string(),
        color_b: "#222222".to_string(),
    }
}

/// Run `check` once per entry point, each on a fresh edit session at `endpoint`.
fn for_every_entry(endpoint: &str, check: impl Fn(&str, &AppState, &Call)) {
    let names: Vec<&str> = with_isolated_config(|| {
        let dir = tempfile::tempdir().expect("temp dir");
        let state = editing_session(dir.path(), OFFLINE);
        calls(&state).iter().map(|(name, _)| *name).collect()
    });
    for (index, name) in names.iter().enumerate() {
        with_isolated_config(|| {
            let dir = tempfile::tempdir().expect("temp dir");
            let state = editing_session(dir.path(), endpoint);
            let calls = calls(&state);
            check(name, &state, calls.get(index).expect("the same table"));
        });
    }
}

/// Queue a finished background check of `generation`: `lost` is its verdict.
fn queue_verdict(state: &AppState, generation: u64, lost: bool) {
    *state.speleodb_reverify.lock().expect("slot") = Some(PendingReverify {
        generation,
        probe: std::thread::spawn(move || lost),
    });
    wait_for_reverify(state);
}

fn is_pending(state: &AppState) -> bool {
    state.speleodb_reverify.lock().expect("slot").is_some()
}

/// The survey, the undo and redo depth and the file's unsaved flag.
fn content(state: &AppState) -> (String, usize, usize, bool) {
    let survey = format!("{:?}", state.project.lock().expect("project").as_ref());
    (
        survey,
        state.get_undo_stack().len(),
        state.get_redo_stack().len(),
        state.has_unsaved_changes(),
    )
}

fn code_is(refusal: Option<&String>, code: &str) -> bool {
    refusal.is_some_and(|error| error.starts_with(code))
}

/// A server that always says [`ME`] holds the lock, and counts its requests.
struct CountingServer {
    url: String,
    requests: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl CountingServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let url = format!("http://{}", listener.local_addr().expect("local addr"));
        let requests = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let handle = std::thread::spawn({
            let (requests, stop) = (Arc::clone(&requests), Arc::clone(&stop));
            move || {
                let body = sdk_fixture(&project_held_by(ME));
                while let Ok((mut stream, _)) = listener.accept() {
                    if stop.load(Ordering::SeqCst) {
                        return;
                    }
                    requests.fetch_add(1, Ordering::SeqCst);
                    read_request(&mut stream);
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                }
            }
        });
        Self {
            url,
            requests,
            stop,
            handle: Some(handle),
        }
    }

    fn requests(&self) -> usize {
        self.requests.load(Ordering::SeqCst)
    }
}

impl Drop for CountingServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wake the accept loop so it sees the flag.
        let _ = std::net::TcpStream::connect(self.url.trim_start_matches("http://"));
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

/// The table covers every entry the source scan knows. The one exception is a
/// `cfg(test)` setting that is not an edit of the survey.
#[test]
fn the_table_holds_every_mutation_entry_point() {
    with_isolated_config(|| {
        let dir = tempfile::tempdir().expect("temp dir");
        let state = editing_session(dir.path(), OFFLINE);
        let mut tested: Vec<&str> = calls(&state).iter().map(|(name, _)| *name).collect();
        let mut known: Vec<&str> = MUTATION_ENTRYPOINTS
            .iter()
            .copied()
            .filter(|name| *name != "speleodb_set_undo_mode")
            .collect();
        tested.sort_unstable();
        known.sort_unstable();
        assert_eq!(tested, known);
    });
}

#[test]
fn every_entry_reports_a_lost_lock_once_and_changes_nothing() {
    for_every_entry(OFFLINE, |name, state, (_, call)| {
        assert!(state.execute(an_edit("something to undo")).success);
        queue_verdict(state, state.speleodb_session_generation(), true);
        let before = content(state);

        let refusal = call(state);
        assert!(
            code_is(refusal.as_ref(), EDIT_REVERIFY_DIVERGED_CODE),
            "{name} must report the lost lock, got {refusal:?}"
        );
        assert!(!state.edit_enabled(), "{name} must shut the gate");
        assert_eq!(content(state), before, "{name} must change nothing");

        let again = call(state);
        assert!(
            code_is(again.as_ref(), EDIT_DISABLED_CODE),
            "{name} is a plain read-only refusal afterwards, got {again:?}"
        );
        assert_eq!(content(state), before, "{name} must still change nothing");
        assert!(
            !is_pending(state),
            "{name}: a read-only session checks nothing"
        );
    });
}

#[test]
fn every_entry_starts_one_check_per_interval() {
    let server = CountingServer::start();
    for_every_entry(&server.url, |name, state, (_, call)| {
        let before = server.requests();
        call(state);
        assert!(is_pending(state), "{name} must start the check that is due");
        // More edits, while the check is out and after it answered.
        call(state);
        state.undo();
        // A quick answer was collected by one of those already.
        if is_pending(state) {
            wait_for_reverify(state);
        }
        let refusal = call(state);
        assert!(
            !code_is(refusal.as_ref(), EDIT_REVERIFY_DIVERGED_CODE)
                && !code_is(refusal.as_ref(), EDIT_DISABLED_CODE),
            "{name}: a confirmed lock refuses nothing, got {refusal:?}"
        );
        state.undo();
        assert!(!is_pending(state), "{name}: the next check is not due yet");
        assert!(state.edit_enabled(), "{name}: still editing");
        assert_eq!(server.requests() - before, 1, "{name}: one request");
    });
}

/// Ignoring a warning ran the check without `command_lock`, so it and an edit
/// could both find it due and ask the server twice.
#[test]
fn actions_racing_at_the_end_of_an_interval_start_one_check() {
    let server = CountingServer::start();
    for _ in 0..20 {
        with_isolated_config(|| {
            let dir = tempfile::tempdir().expect("temp dir");
            let state = editing_session(dir.path(), &server.url);
            let before = server.requests();
            let start = std::sync::Barrier::new(4);
            std::thread::scope(|scope| {
                for turn in 0..4 {
                    let (state, start) = (&state, &start);
                    scope.spawn(move || {
                        start.wait();
                        if turn % 2 == 0 {
                            let _ = state.delete_resolved_warning_gated(1, 1, "SHORT_SHOT", None);
                        } else {
                            let _ = state.undo();
                        }
                    });
                }
            });
            // Either still in the slot, or collected by a later racer.
            if is_pending(&state) {
                wait_for_reverify(&state);
            }
            assert_eq!(server.requests() - before, 1);
        });
    }
}

#[test]
fn an_ignore_waits_its_turn_like_every_edit() {
    with_isolated_config(|| {
        let dir = tempfile::tempdir().expect("temp dir");
        let state = editing_session(dir.path(), OFFLINE);
        let permit = state.begin_edit("Another edit").expect("admitted");
        let done = AtomicBool::new(false);
        std::thread::scope(|scope| {
            let ignore = scope.spawn(|| {
                let result = state.delete_resolved_warning_gated(1, 1, "SHORT_SHOT", None);
                done.store(true, Ordering::SeqCst);
                result
            });
            std::thread::sleep(std::time::Duration::from_millis(100));
            let ran_early = done.load(Ordering::SeqCst);
            drop(permit);
            assert_eq!(ignore.join().expect("ignore thread"), Ok(()));
            assert!(!ran_early, "it ran while another edit held command_lock");
        });
    });
}

#[test]
fn a_verdict_of_an_earlier_session_refuses_no_action() {
    for_every_entry(OFFLINE, |name, state, (_, call)| {
        let earlier = state.speleodb_session_generation().wrapping_sub(1);
        queue_verdict(state, earlier, true);
        let refusal = call(state);
        assert!(
            !code_is(refusal.as_ref(), EDIT_REVERIFY_DIVERGED_CODE),
            "{name} took another session's verdict: {refusal:?}"
        );
        assert!(state.edit_enabled(), "{name}: the session stands");
    });
}

#[test]
fn a_check_that_cannot_reach_the_server_stops_no_action() {
    for_every_entry(OFFLINE, |name, state, (_, call)| {
        call(state);
        wait_for_reverify(state);
        let refusal = call(state);
        assert!(
            !code_is(refusal.as_ref(), EDIT_REVERIFY_DIVERGED_CODE)
                && !code_is(refusal.as_ref(), EDIT_DISABLED_CODE),
            "{name}: offline is no proof the lock is gone, got {refusal:?}"
        );
        assert!(state.edit_enabled(), "{name}: still editing");
        assert!(!is_pending(state), "{name}: not asked again until due");
    });
}

/// The refused step stays where it was, for after editing is resumed.
#[test]
fn a_refused_undo_can_be_undone_after_resuming() {
    with_isolated_config(|| {
        let dir = tempfile::tempdir().expect("temp dir");
        let state = editing_session(dir.path(), OFFLINE);
        assert!(state.execute(an_edit("to undo")).success);
        queue_verdict(&state, state.speleodb_session_generation(), true);
        assert!(!state.undo().success);
        assert_eq!(state.get_undo_stack().len(), 1);

        state.set_edit_enabled(true);
        let undone = state.undo();
        assert!(undone.success, "{undone:?}");
        assert_eq!(state.get_redo_stack().len(), 1);
    });
}

/// A preview neither uses up the one report of a lost lock nor asks the server.
#[test]
fn a_preview_leaves_the_check_to_the_edit() {
    with_isolated_config(|| {
        let dir = tempfile::tempdir().expect("temp dir");
        let state = editing_session(dir.path(), OFFLINE);
        let line = calls_line(&state);
        let _ = state.split_line_preview(line, split_at(), &split_names());
        assert!(!is_pending(&state), "a preview starts no check");

        queue_verdict(&state, state.speleodb_session_generation(), true);
        let _ = state.split_line_preview(line, split_at(), &split_names());
        assert!(is_pending(&state), "a preview leaves the verdict");
        let split = state.execute_split_line(line, split_at(), split_names());
        assert!(
            code_is(split.error.as_ref(), EDIT_REVERIFY_DIVERGED_CODE),
            "{split:?}"
        );
    });
}

fn calls_line(state: &AppState) -> crate::models::LineId {
    let guard = state.project.lock().expect("project");
    let project = guard.as_ref().expect("open");
    project.lines().first().expect("line").id
}

#[test]
fn a_read_only_file_and_a_local_project_check_nothing() {
    for_every_entry(OFFLINE, |name, state, (_, call)| {
        state.with_file(|file| file.extras.read_only = Some(ReadOnly::default()));
        call(state);
        assert!(!is_pending(state), "{name}: a read-only file takes no edit");
    });
    with_isolated_config(|| {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("local.stalx");
        write_local(&path);
        let state = AppState::new().expect("state");
        assert!(state.open_project(path).success);
        for (name, call) in calls(&state) {
            call(&state);
            assert!(!is_pending(&state), "{name}: a local project has no lock");
        }
    });
}

fn write_local(path: &Path) {
    super::stalx_fixtures::write_file(
        path,
        &super::stalx_fixtures::line_survey("Local"),
        &super::stalx_fixtures::extras_for(None),
    );
}
