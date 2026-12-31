//! The C0 foundation end to end: open (version 2 and legacy), the execute
//! pipeline, undo and redo in the session and after a reopen, the save with
//! its guard, the local-only durable save, the read-only gate, the wire
//! payloads, and the typed "not yet ported" refusals.

use std::path::{Path, PathBuf};

use tempfile::TempDir;

use super::AppState;
use crate::core::{Command, CommandResult};
use crate::models::survey::{LineMeta, Project, StartAt};
use crate::models::{ShotData, ShotUpdates};
use crate::persistence::stalx_v2::{self, Extras, Format, Mode};

fn shot(length: f64, azimuth: f64) -> ShotData {
    ShotData {
        length,
        azimuth_in: azimuth,
        azimuth_out: azimuth,
        depth_in: 1.0,
        depth_out: 1.5,
        ..ShotData::default()
    }
}

/// A two-line survey: a main line and a branch on its station 2.
fn survey() -> Project {
    let mut p = Project::new("C0", None);
    let main = p
        .add_line(
            LineMeta {
                name: Some("Main".to_string()),
                ..LineMeta::default()
            },
            StartAt::New,
            vec![shot(10.0, 0.0), shot(12.0, 45.0), shot(8.0, 90.0)],
        )
        .unwrap();
    let start = p.line(main).unwrap().start;
    p.set_placement(start, 0.0, 0.0).unwrap();
    let junction = p.line(main).unwrap().stations().nth(2).unwrap();
    p.add_line(
        LineMeta {
            name: Some("Branch".to_string()),
            ..LineMeta::default()
        },
        StartAt::Station(junction),
        vec![shot(5.0, 180.0), shot(6.0, 200.0)],
    )
    .unwrap();
    assert!(p.validate().is_empty(), "{:?}", p.validate());
    p
}

fn write_v2(dir: &Path, project: &Project, extras: &Extras) -> PathBuf {
    let path = dir.join("survey.stalx");
    let bytes = stalx_v2::encode(project, extras, Mode::Normal).unwrap();
    std::fs::write(&path, bytes).unwrap();
    path
}

fn open(path: &Path) -> AppState {
    let state = AppState::new().unwrap();
    let r = state.execute(Command::OpenProject {
        path: path.to_path_buf(),
    });
    assert!(r.success, "{:?}", r.error);
    state
}

fn project_of(state: &AppState) -> Project {
    state.get_project_state().unwrap()
}

/// The project without the fields a step or a reopen may change by design:
/// `modified_at` (stamped by the command layer), `file_path`, session ids.
fn canonical(p: &Project) -> Vec<u8> {
    let mut p = p.clone();
    p.modified_at = p.created_at;
    p.file_path = None;
    stalx_v2::encode(&p, &Extras::default(), Mode::Normal).unwrap()
}

fn first_shot(p: &Project) -> (u32, u32) {
    let line = &p.lines()[0];
    (line.id, line.shots[0].id)
}

fn set_length(state: &AppState, length: f64) -> CommandResult {
    let (line_id, shot_id) = first_shot(&project_of(state));
    state.execute(Command::UpdateShot {
        line_id,
        shot_id,
        updates: ShotUpdates {
            length: Some(length),
            ..ShotUpdates::default()
        },
    })
}

#[test]
fn an_edit_undoes_and_redoes_in_the_session_and_after_a_reopen() {
    let dir = TempDir::new().unwrap();
    let original = survey();
    let path = write_v2(dir.path(), &original, &Extras::default());
    let state = open(&path);
    assert_eq!(canonical(&project_of(&state)), canonical(&original));

    let r = set_length(&state, 11.25);
    assert!(r.success, "{:?}", r.error);
    let edited = project_of(&state);
    assert_eq!(edited.lines()[0].shots[0].length, 11.25);
    assert!(state.has_unsaved_changes());
    assert!(edited.modified_at > original.modified_at);
    let items = state.get_undo_stack();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].command_type, "update_shot");
    assert!(
        items[0].description.contains("Main"),
        "{}",
        items[0].description
    );
    assert!(items[0].preview_data.is_some());

    assert!(state.undo().success);
    assert_eq!(canonical(&project_of(&state)), canonical(&original));
    // Session shot ids come back exactly.
    assert_eq!(first_shot(&project_of(&state)), first_shot(&original));
    assert!(state.redo().success);
    assert_eq!(canonical(&project_of(&state)), canonical(&edited));

    let saved = state.execute(Command::SaveProject { path: None });
    assert!(saved.success, "{:?}", saved.error);
    assert!(!state.has_unsaved_changes());

    let reopened = open(&path);
    assert_eq!(canonical(&project_of(&reopened)), canonical(&edited));
    assert_eq!(reopened.get_undo_stack().len(), 1);
    assert!(!reopened.history_discarded());
    let r = reopened.undo();
    assert!(r.success, "{:?}", r.error);
    assert_eq!(canonical(&project_of(&reopened)), canonical(&original));
    assert!(reopened.redo().success);
    assert_eq!(canonical(&project_of(&reopened)), canonical(&edited));
}

#[test]
fn a_no_op_edit_records_nothing_and_keeps_the_redo_branch() {
    let dir = TempDir::new().unwrap();
    let path = write_v2(dir.path(), &survey(), &Extras::default());
    let state = open(&path);
    assert!(set_length(&state, 11.25).success);
    assert!(state.undo().success);
    assert!(state.can_redo());
    // The first shot's length is 10.0 again: setting it is a no-op.
    assert!(set_length(&state, 10.0).success);
    assert!(state.can_redo(), "a provable no-op keeps the redo branch");
    assert!(!state.can_undo());
}

#[test]
fn a_refused_edit_changes_nothing() {
    let dir = TempDir::new().unwrap();
    let original = survey();
    let path = write_v2(dir.path(), &original, &Extras::default());
    let state = open(&path);
    let r = set_length(&state, -3.0);
    assert!(!r.success);
    assert_eq!(canonical(&project_of(&state)), canonical(&original));
    assert!(!state.can_undo());
    assert!(!state.has_unsaved_changes());
}

#[test]
fn a_merge_resolves_slots_and_undoes() {
    let dir = TempDir::new().unwrap();
    let mut original = survey();
    let free = original
        .add_line(
            LineMeta {
                name: Some("Free".to_string()),
                ..LineMeta::default()
            },
            StartAt::New,
            vec![shot(4.0, 10.0)],
        )
        .unwrap();
    let free_start = original.line(free).unwrap().start;
    original.set_placement(free_start, 30.0, 0.0).unwrap();
    assert!(original.validate().is_empty());
    let path = write_v2(dir.path(), &original, &Extras::default());
    let state = open(&path);
    let main = original.lines()[0].id;
    let r = state.execute(Command::MergeStations {
        station_a: crate::models::StationRef::new(free, 0),
        station_b: crate::models::StationRef::new(main, 3),
        keep: None,
        renames: None,
    });
    assert!(r.success, "{:?}", r.error);
    let merged = project_of(&state);
    assert!(merged.validate().is_empty());
    assert!(merged.stations.len() < original.stations.len());
    assert!(state.undo().success);
    assert_eq!(canonical(&project_of(&state)), canonical(&original));
    // An out-of-range slot is refused, nothing changes.
    let r = state.execute(Command::MergeStations {
        station_a: crate::models::StationRef::new(free, 7),
        station_b: crate::models::StationRef::new(main, 3),
        keep: None,
        renames: None,
    });
    assert!(!r.success);
    assert_eq!(canonical(&project_of(&state)), canonical(&original));
}

#[test]
fn undo_to_steps_several_entries_and_reports_reversed_lines() {
    let dir = TempDir::new().unwrap();
    let original = survey();
    let path = write_v2(dir.path(), &original, &Extras::default());
    let state = open(&path);
    let line_id = original.lines()[0].id;
    assert!(set_length(&state, 11.0).success);
    let r = state.execute(Command::ReverseLine {
        line_id,
        swap_left_right: false,
    });
    assert!(r.success, "{:?}", r.error);
    assert_eq!(r.reversed_lines.as_ref().map(Vec::len), Some(1));
    assert_eq!(state.get_undo_stack().len(), 2);
    let r = state.undo_to(1);
    assert!(r.success, "{:?}", r.error);
    assert_eq!(r.reversed_lines.as_ref().map(Vec::len), Some(1));
    assert_eq!(canonical(&project_of(&state)), canonical(&original));
    assert_eq!(state.get_redo_stack().len(), 2);
    assert!(state.redo_to(1).success);
    assert!(!state.can_redo());
}

#[test]
fn a_save_refuses_a_file_changed_on_disk_until_told_to_overwrite() {
    let dir = TempDir::new().unwrap();
    let path = write_v2(dir.path(), &survey(), &Extras::default());
    let state = open(&path);
    assert!(set_length(&state, 11.25).success);
    let mut other = std::fs::read(&path).unwrap();
    other.extend_from_slice(b"\n");
    std::fs::write(&path, &other).unwrap();
    let r = state.execute(Command::SaveProject { path: None });
    assert!(!r.success);
    assert!(
        r.error
            .as_deref()
            .unwrap_or_default()
            .starts_with(super::EXTERNALLY_MODIFIED_CODE),
        "{:?}",
        r.error
    );
    assert_eq!(
        std::fs::read(&path).unwrap(),
        other,
        "the file is untouched"
    );
    let r = state.save_project_overwriting(None);
    assert!(r.success, "{:?}", r.error);
    let reopened = open(&path);
    assert_eq!(project_of(&reopened).lines()[0].shots[0].length, 11.25);
}

/// A file that is GONE (moved or deleted by another program) is refused with
/// the guard's code AND the missing marker, by the save and by a local-only
/// save alike, so the save prompt offers no reopen of a file that is not
/// there (pre-PR review finding 1). A changed file carries no marker.
/// Injection: mapping `found_len: None` (or `read_unchanged`'s `NotFound`) to
/// the plain `ExternallyModified` drops the marker and fails here.
#[test]
fn a_save_says_a_moved_or_deleted_file_is_missing() {
    let missing = format!(
        "{}: {}: ",
        super::EXTERNALLY_MODIFIED_CODE,
        super::FILE_MISSING_MARKER
    );
    let dir = TempDir::new().unwrap();
    let path = write_v2(dir.path(), &survey(), &Extras::default());
    let state = open(&path);
    assert!(set_length(&state, 11.25).success);

    std::fs::remove_file(&path).unwrap();
    let r = state.execute(Command::SaveProject { path: None });
    let error = r.error.unwrap_or_default();
    assert!(error.starts_with(&missing), "{error}");
    assert!(error.contains("moved or deleted"), "{error}");
    assert!(!path.exists(), "nothing was written");
    // The local-only save (SpeleoDB state) reads the file first.
    let error = state.persist_local_state().unwrap_err().to_string();
    assert!(error.starts_with(&missing), "{error}");
    // Display settings live outside `.stalx`, so toggling them succeeds even
    // when the survey file is missing and never creates a `.stalx`.
    state.save_display_setting("showGrid", "true").unwrap();
    assert!(!path.exists(), "display toggle must not touch .stalx");

    // Back, but changed: the plain code, no marker.
    std::fs::write(&path, b"someone else's").unwrap();
    let error = state
        .execute(Command::SaveProject { path: None })
        .error
        .unwrap_or_default();
    assert!(
        error.starts_with(super::EXTERNALLY_MODIFIED_CODE)
            && !error.contains(super::FILE_MISSING_MARKER),
        "{error}"
    );
}

/// Pre-PR delta review finding 5: a first save that found a file at its path
/// (`WriteError::Exists`, from the guard's check or from the hard-link
/// placement) was coded like a changed file, so the save prompt offered "Use
/// the file's version", which would open a stranger's file in place of the
/// project. It carries its own marker now, and never the missing one; a
/// changed file carries neither. Injection: mapping `Exists` to the plain
/// `ExternallyModified` again (in `write_error`) fails here.
#[test]
fn a_first_save_that_found_a_file_at_its_path_says_so() {
    use crate::persistence::stalx_v2::WriteError;
    let path = PathBuf::from("/caves/New cave.stalx");
    let exists = format!(
        "{}: {}: ",
        super::EXTERNALLY_MODIFIED_CODE,
        super::FILE_EXISTS_MARKER
    );
    let error = super::open_file::guard_refusal(&WriteError::Exists { path: path.clone() });
    assert!(error.starts_with(&exists), "{error}");
    assert!(error.contains("already exists"), "{error}");
    assert!(!error.contains(super::FILE_MISSING_MARKER), "{error}");

    let changed = super::open_file::guard_refusal(&WriteError::ExternallyModified {
        path,
        found_len: Some(3),
    });
    assert!(
        changed.starts_with(super::EXTERNALLY_MODIFIED_CODE)
            && !changed.contains(super::FILE_EXISTS_MARKER)
            && !changed.contains(super::FILE_MISSING_MARKER),
        "{changed}"
    );
}

/// Pre-PR delta review finding 2: "Use the file's version" checked that the
/// file opens (`project_file_reload_refusal`), closed the session, then loaded
/// the file: three reads a sync client could write between, and a load the
/// frontend could still refuse after the close had dropped the edits. It is
/// one backend operation now (`do_reload_project_full`): the file is read and
/// decoded once, and only a read that opened replaces the session. A load
/// that fails keeps the session and its edits. Injection: closing the session
/// before the read (the old order) drops the edits on the failed reloads.
#[test]
fn use_the_files_version_replaces_the_session_only_with_a_read_that_opened() {
    let dir = TempDir::new().unwrap();
    let path = write_v2(dir.path(), &survey(), &Extras::default());
    let state = open(&path);
    state.set_event_sink(std::sync::Arc::new(super::robustness_kit::NullSink));
    assert!(set_length(&state, 11.25).success);
    let length = |state: &AppState| project_of(state).lines()[0].shots[0].length;

    // Not a project any more, or gone: refused, the edits are kept.
    let ours = std::fs::read(&path).unwrap();
    std::fs::write(&path, b"not a project").unwrap();
    let refused = state.do_reload_project_full().err().unwrap();
    assert_eq!(refused.code, "CORRUPT", "{refused:?}");
    assert!(state.has_unsaved_changes());
    assert_eq!(length(&state), 11.25);
    std::fs::remove_file(&path).unwrap();
    let refused = state.do_reload_project_full().err().unwrap();
    assert_eq!(refused.code, "NOT_FOUND", "{refused:?}");
    assert!(state.has_unsaved_changes());
    assert_eq!(length(&state), 11.25);

    // Another program's version: it replaces the session, the edits go (as
    // the user chose), and the save guard is on the file's bytes.
    let mut theirs = survey();
    let (line_id, shot_id) = first_shot(&theirs);
    theirs
        .update_shot(
            line_id,
            shot_id,
            &ShotUpdates {
                length: Some(7.5),
                ..ShotUpdates::default()
            },
        )
        .unwrap();
    let theirs_path = write_v2(dir.path(), &theirs, &Extras::default());
    assert_eq!(theirs_path, path);
    assert_ne!(std::fs::read(&path).unwrap(), ours);
    let reloaded = state.do_reload_project_full().ok().unwrap();
    assert_eq!(reloaded.project.lines[0].shots[0].length, 7.5);
    assert!(!state.has_unsaved_changes());
    assert_eq!(length(&state), 7.5);
    assert!(state.execute(Command::SaveProject { path: None }).success);
}

/// The reload replaces only the session it was asked for: a read whose
/// session moved before its commit (another open of the same file landed)
/// commits nothing, and the reload says so instead of reading again.
/// Injection: dropping the `replacing` check commits it over the new session.
#[test]
fn a_reload_whose_session_moved_before_its_commit_replaces_nothing() {
    let dir = TempDir::new().unwrap();
    let path = write_v2(dir.path(), &survey(), &Extras::default());
    let state = open(&path);
    let session = state.speleodb_session_generation();
    let mut opened = state.read_project_file(&path).unwrap();
    opened.replacing = Some(session);

    // A close and an open of the same file land while the reload reads.
    assert!(state.close_project().success);
    assert!(state.execute(Command::OpenProject { path }).success);
    assert!(set_length(&state, 11.25).success);
    let revision = state.current_revision();

    let refused = state.commit_opened(opened, super::project_load::IfChanged::ReadAgain);
    assert_eq!(
        refused.err(),
        Some(super::project_load::NotCommitted::SessionMoved)
    );
    assert_eq!(state.current_revision(), revision, "nothing was committed");
    assert!(
        state.has_unsaved_changes(),
        "the new session's edit is kept"
    );
    assert_eq!(project_of(&state).lines()[0].shots[0].length, 11.25);
}

#[test]
fn a_display_setting_is_durable_at_once_and_leaves_the_survey_bytes_alone() {
    let dir = TempDir::new().unwrap();
    let path = write_v2(dir.path(), &survey(), &Extras::default());
    let before = std::fs::read(&path).unwrap();
    let state = open(&path);
    state.save_display_setting("showGrid", "true").unwrap();
    assert_eq!(
        std::fs::read(&path).unwrap(),
        before,
        "display toggles must never touch .stalx bytes"
    );
    let reopened = open(&path);
    assert_eq!(
        reopened.get_display_setting("showGrid").unwrap().as_deref(),
        Some("true")
    );
    // And the next normal save still passes the guard.
    assert!(set_length(&state, 11.25).success);
    let r = state.execute(Command::SaveProject { path: None });
    assert!(r.success, "{:?}", r.error);
}

/// A local-only rewrite reads the file once while it holds the project lock:
/// it rewrites from the bytes the open (or its last write) kept, and only
/// the guard reads the file, before the rename (review finding
/// C-file-format-10). A marker planted in the kept copy (same length, same
/// fingerprint) reaches the file, which a second read would have replaced. Kept bytes whose fingerprint is
/// not the guard's are never used. Injection: rewriting from
/// `read_unchanged` again loses the marker.
#[test]
fn a_display_toggle_rewrites_from_the_kept_bytes_and_reads_the_file_once() {
    let dir = TempDir::new().unwrap();
    let path = write_v2(dir.path(), &survey(), &Extras::default());
    let state = open(&path);
    let on_disk = std::fs::read(&path).unwrap();
    let kept = state.with_file(|f| f.saved_bytes.as_ref().map(|(_, b)| b.to_bytes()));
    assert_eq!(kept.as_deref(), Some(on_disk.as_slice()));

    let marked = stalx_v2::rename_project(&on_disk, "K0").unwrap();
    assert_ne!(marked.as_slice(), on_disk.as_slice());
    state.with_file(|f| {
        let (fingerprint, _) = f.saved_bytes.take().unwrap();
        f.saved_bytes = Some((
            fingerprint,
            super::open_file::SavedV2::Raw(std::sync::Arc::from(marked.as_slice())),
        ));
        f.extras.local.speleodb.unpushed_edits = true;
    });
    state.persist_local_state().unwrap();
    let after = std::fs::read_to_string(&path).unwrap();
    assert_eq!(
        stalx_v2::probe_bytes(after.as_bytes())
            .project
            .unwrap()
            .name,
        "K0"
    );
    let kept = state.with_file(|f| f.saved_bytes.as_ref().map(|(_, b)| b.to_bytes()));
    assert_eq!(kept.as_deref(), Some(after.as_bytes()), "the write is kept");

    // Kept bytes of another fingerprint are not used: the file is read.
    state.with_file(|f| {
        let other = stalx_v2::Fingerprint::of(b"other", None);
        f.saved_bytes = Some((
            other,
            super::open_file::SavedV2::Raw(std::sync::Arc::from(&b"other"[..])),
        ));
        f.extras.local.speleodb.unpushed_edits = false;
    });
    state.persist_local_state().unwrap();
    let decoded = stalx_v2::decode(
        &std::fs::read(&path).unwrap(),
        &stalx_v2::DecodeOptions::default(),
    )
    .unwrap();
    assert_eq!(decoded.project.name, "K0");
    assert!(!decoded.extras.local.speleodb.unpushed_edits);
}

#[test]
fn a_file_with_an_unknown_required_feature_opens_read_only() {
    let dir = TempDir::new().unwrap();
    let path = write_v2(dir.path(), &survey(), &Extras::default());
    let text = std::fs::read_to_string(&path).unwrap();
    let patched = text.replacen("\"requires\":[]", "\"requires\":[\"x-from-the-future\"]", 1);
    assert_ne!(patched, text);
    std::fs::write(&path, patched.as_bytes()).unwrap();
    let state = open(&path);
    let r = set_length(&state, 11.25);
    assert!(!r.success);
    assert!(r
        .error
        .as_deref()
        .unwrap_or_default()
        .starts_with(super::READ_ONLY_FILE_CODE));
    let r = state.execute(Command::SaveProject { path: None });
    assert!(!r.success);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), patched);
}

/// A file that requires an unknown feature and breaks an invariant without it
/// gets the "saved by a newer Stalagmight" refusal (`NEWER_SCHEMA`, no
/// repair offer), never the corrupt route (review finding C-file-format-2).
/// The same file without the feature is still corrupt. Injection: mapping
/// `DecodeError::NewerFeatures` to `LoadError::corrupt` fails the first
/// assertion.
#[test]
fn a_rule_broken_under_an_unknown_feature_is_refused_as_newer_not_corrupt() {
    let dir = TempDir::new().unwrap();
    let path = write_v2(dir.path(), &survey(), &Extras::default());
    let text = std::fs::read_to_string(&path).unwrap();
    // A station on no line: an invariant a future feature could relax.
    let station_counter = "\"counters\":{\"station\":";
    let at = text.find(station_counter).unwrap() + station_counter.len();
    let end = at + text[at..].find(',').unwrap();
    let next: u32 = text[at..end].parse().unwrap();
    let broken = format!(
        "{}{}{}",
        &text[..at],
        next + 1,
        &text[end..].replacen(
            "\n],\n\"lines\":",
            &format!(",\n[{next},\"Off line\"]\n],\n\"lines\":"),
            1
        )
    );
    assert!(broken.contains("\"Off line\""));
    let newer = broken.replacen("\"requires\":[]", "\"requires\":[\"x-from-the-future\"]", 1);

    std::fs::write(&path, newer.as_bytes()).unwrap();
    let state = AppState::new().unwrap();
    let error = state.read_project_file(&path).err().unwrap();
    assert_eq!(error.code, "NEWER_SCHEMA", "{}", error.message);
    assert!(
        error.message.contains("newer version of Stalagmight")
            && error.message.contains("x-from-the-future"),
        "{}",
        error.message
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), newer);

    std::fs::write(&path, broken.as_bytes()).unwrap();
    let error = state.read_project_file(&path).err().unwrap();
    assert_eq!(error.code, "CORRUPT", "{}", error.message);
}

/// A file whose closure counter is at the format's integer bound opens (its
/// closure ids are used up), and a new loop closure is refused instead of
/// leaving a project no save can write (review finding C-file-format-6).
/// Injection: without the closure bounds in `validate` (the id and the
/// counter), the closure is created and every later save fails with "above
/// the largest integer".
#[test]
fn a_closure_past_the_id_space_is_refused_and_saves_keep_working() {
    let dir = TempDir::new().unwrap();
    let mut p = survey();
    p.counters.next_closure_id = crate::models::survey::MAX_CLOSURE_ID;
    let path = write_v2(dir.path(), &p, &Extras::default());
    let state = open(&path);
    let main = project_of(&state).lines()[0].id;
    let branch = project_of(&state).lines()[1].id;
    let r = state.execute(Command::CreateLoopClosure {
        station_a: crate::models::StationRef::new(main, 3),
        station_b: crate::models::StationRef::new(branch, 2),
        closure_strategy: crate::models::ClosureStrategy::Batch,
        keep: None,
        renames: None,
    });
    assert!(!r.success, "a closure id past the bound was minted");
    assert!(project_of(&state).closures.is_empty());
    assert!(set_length(&state, 11.25).success);
    let r = state.execute(Command::SaveProject { path: None });
    assert!(r.success, "{:?}", r.error);
}

#[test]
fn the_project_state_and_the_binary_envelope_are_the_wire_projection() {
    let dir = TempDir::new().unwrap();
    let original = survey();
    let path = write_v2(dir.path(), &original, &Extras::default());
    let state = open(&path);
    let wire = state.project_state_wire().unwrap();
    let expected = project_of(&state).project_state_wire(false);
    assert_eq!(
        serde_json::to_value(&wire).unwrap(),
        serde_json::to_value(&expected).unwrap()
    );
    let input = project_of(&state).load_envelope_input(false);
    let result = crate::core::loading::LoadProjectFullResult::from_envelope(
        1,
        input,
        Vec::new(),
        crate::core::loading::DisplaySettings::default(),
        false,
    );
    let bytes = crate::core::load_binary::encode(result).unwrap();
    assert!(!bytes.is_empty());
}

#[test]
fn a_new_project_is_written_as_version_2() {
    let dir = TempDir::new().unwrap();
    let state = AppState::new().unwrap();
    assert!(
        state
            .execute(Command::CreateProject {
                name: "Fresh".to_string(),
                location: None,
            })
            .success
    );
    let path = dir.path().join("fresh.stalx");
    let r = state.execute(Command::SaveProject {
        path: Some(path.clone()),
    });
    assert!(r.success, "{:?}", r.error);
    assert_eq!(stalx_v2::sniff(&std::fs::read(&path).unwrap()), Format::V2);
}

/// The tracked legacy fixture (e2e/fixtures), copied into a temp dir.
fn legacy_copy(dir: &Path) -> PathBuf {
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../e2e/fixtures/fractal_plant_iter3.stalx");
    let path = dir.join("legacy.stalx");
    std::fs::copy(&fixture, &path).unwrap();
    path
}

#[test]
fn a_legacy_file_opens_in_memory_and_its_first_save_upgrades_it_with_a_backup() {
    crate::app_dirs::init_for_test();
    let dir = TempDir::new().unwrap();
    let path = legacy_copy(dir.path());
    let original_bytes = std::fs::read(&path).unwrap();
    assert_eq!(stalx_v2::sniff(&original_bytes), Format::Legacy);
    let state = open(&path);
    let opened = project_of(&state);
    assert!(opened.validate().is_empty());
    assert!(!opened.lines().is_empty());
    // Nothing is written by the open, nor by a display toggle.
    state.save_display_setting("showGrid", "true").unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), original_bytes);

    let r = state.execute(Command::SaveProject { path: None });
    assert!(r.success, "{:?}", r.error);
    let upgraded = std::fs::read(&path).unwrap();
    assert_eq!(stalx_v2::sniff(&upgraded), Format::V2);
    let decoded = stalx_v2::decode(&upgraded, &Default::default()).unwrap();
    assert!(
        decoded.extras.local.display.is_empty(),
        "display settings live in app data, never in .stalx"
    );
    let backups = super::project_io::upgrade_backup_dir().unwrap();
    let kept = std::fs::read_dir(&backups)
        .unwrap()
        .filter_map(Result::ok)
        .any(|e| std::fs::read(e.path()).ok().as_deref() == Some(original_bytes.as_slice()));
    assert!(kept, "the SQLite original is kept in {}", backups.display());
    // The upgraded file reopens to the same survey and keeps the display toggle.
    let reopened = open(&path);
    assert_eq!(canonical(&project_of(&reopened)), canonical(&opened));
    assert_eq!(
        reopened.get_display_setting("showGrid").unwrap().as_deref(),
        Some("true")
    );
}

#[test]
fn unknown_features_take_precedence_over_a_missing_project_time_in_either_order() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("future.stalx");
    let state = AppState::new().unwrap();
    let project = r#""project":{"name":"Future","created":"2026-01-01T00:00:00Z"}"#;
    let requires = r#""requires":["future"]"#;
    for (a, b) in [(project, requires), (requires, project)] {
        let text = format!(r#"{{"format":"stalx","version":2,"solver":1,{a},{b},"end":true}}"#);
        std::fs::write(&path, text).unwrap();
        let error = state.read_project_file(&path).err().unwrap();
        assert_eq!(error.code, "NEWER_SCHEMA", "{}", error.message);
        assert!(error.message.contains("future"));
    }
}

#[test]
fn missing_and_unsupported_conventions_have_distinct_load_errors() {
    let dir = TempDir::new().unwrap();
    let path = write_v2(dir.path(), &survey(), &Extras::default());
    let text = std::fs::read_to_string(&path).unwrap();
    let state = AppState::new().unwrap();
    for (replacement, expected) in [
        ("", "CORRUPT"),
        (r#""length":"ft","#, "UNSUPPORTED_CONVENTIONS"),
    ] {
        std::fs::write(&path, text.replacen(r#""length":"m","#, replacement, 1)).unwrap();
        let error = state.read_project_file(&path).err().unwrap();
        assert_eq!(error.code, expected, "{}", error.message);
    }
}
