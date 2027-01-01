//! Coalesced display-settings persistence tests (app-data [`DisplayStore`]):
//! - rapid toggles coalesce into one atomic write with last-toggle-wins,
//!   leaving the `.stalx` survey file byte-identical;
//! - toggling back to stored state skips disk I/O completely;
//! - close / switch / full save flush pending toggles with zero loss;
//! - detached copies mint a fresh `project.id`, omit `local` from `.stalx`,
//!   and keep their own independent display settings;
//! - external modifications to `.stalx` are never overwritten by display
//!   flushes, while display toggles still persist in app data;
//! - read-only v2 files, legacy files, unsaved projects, and dirty surveys
//!   preserve all format/durability invariants without touching `.stalx`;
//! - background display writes never lock `AppState::project`;
//! - concurrent edits + saves + coalesced toggles never deadlock or lose state.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tempfile::TempDir;

use super::display_store::DisplayKeys;
use crate::core::{AppState, Command};
use crate::models::survey::{LineMeta, Project, StartAt};
use crate::models::{ShotData, ShotUpdates};
use crate::persistence::stalx_v2::{self, DecodeOptions, Extras, Mode};

fn simple_survey(name: &str) -> Project {
    let mut p = Project::new(name.to_string(), None);
    let shots: Vec<ShotData> = (0..3)
        .map(|i| ShotData {
            length: 10.0 + f64::from(i),
            azimuth_in: 45.0,
            azimuth_out: 225.0,
            depth_in: 12.0,
            depth_out: 13.0,
            ..Default::default()
        })
        .collect();
    p.add_line(
        LineMeta {
            name: Some("Main".to_string()),
            color: "#00aaff".to_string(),
            ..Default::default()
        },
        StartAt::New,
        shots,
    )
    .unwrap();
    let first = p.lines()[0].start;
    p.set_placement(first, 0.0, 0.0).unwrap();
    assert!(p.validate().is_empty());
    p
}

fn write_v2(dir: &Path, filename: &str, project: &Project, extras: &Extras) -> PathBuf {
    let path = dir.join(filename);
    let bytes = stalx_v2::encode(project, extras, Mode::Normal).unwrap();
    std::fs::write(&path, bytes).unwrap();
    path
}

fn open_with_store(path: &Path, store_dir: &Path) -> AppState {
    let state = AppState::new().unwrap();
    state.set_display_dir_for_tests(store_dir.to_path_buf());
    let res = state.execute(Command::OpenProject {
        path: path.to_path_buf(),
    });
    assert!(res.success, "{:?}", res.error);
    state
}

fn read_stored_display(path: &Path, store_dir: &Path) -> BTreeMap<String, String> {
    let reopened = open_with_store(path, store_dir);
    reopened
        .load_display_settings()
        .unwrap()
        .into_iter()
        .collect()
}

#[test]
fn rapid_display_toggles_coalesce_into_one_write_with_last_toggle_wins() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let path = write_v2(
        dir.path(),
        "coalesce.stalx",
        &simple_survey("Coalesce"),
        &Extras::default(),
    );
    let before_stalx = std::fs::read(&path).unwrap();
    let state = open_with_store(&path, &store_dir);
    state
        .display_persist
        .set_timings_for_test(Duration::from_millis(40), Duration::from_millis(200));

    // Fire 10 rapid toggles including alternating values and an exclusive pair.
    for i in 0..5 {
        state
            .save_display_setting_coalesced("showGrid", if i % 2 == 0 { "true" } else { "false" })
            .unwrap();
    }
    state
        .save_display_setting_coalesced("showStationNames", "false")
        .unwrap();
    state
        .save_display_setting_coalesced("showStationLabels", "true")
        .unwrap();
    state
        .save_display_setting_coalesced("showDepthGradient", "true")
        .unwrap();
    state
        .save_display_setting_coalesced("gridSpacing", "25")
        .unwrap();
    state
        .save_display_setting_coalesced("showDepthGradient", "false")
        .unwrap();

    // In-memory readback sees every final value immediately.
    assert_eq!(
        state.get_display_setting("showGrid").unwrap().as_deref(),
        Some("true")
    );
    assert_eq!(
        state
            .get_display_setting("showDepthGradient")
            .unwrap()
            .as_deref(),
        Some("false")
    );
    assert_eq!(
        state.get_display_setting("gridSpacing").unwrap().as_deref(),
        Some("25")
    );

    assert!(
        state
            .display_persist
            .wait_idle_for_test(Duration::from_secs(3)),
        "background writer should flush within timeout"
    );
    let (writes, _skipped) = state.display_persist.stats();
    assert_eq!(
        writes, 1,
        "10 rapid toggles within debounce window must coalesce into 1 store write"
    );
    assert_eq!(
        std::fs::read(&path).unwrap(),
        before_stalx,
        "display toggles must never modify .stalx bytes"
    );

    let stored = read_stored_display(&path, &store_dir);
    assert_eq!(stored.get("showGrid").map(String::as_str), Some("true"));
    assert_eq!(
        stored.get("showStationNames").map(String::as_str),
        Some("false")
    );
    assert_eq!(
        stored.get("showStationLabels").map(String::as_str),
        Some("true")
    );
    assert_eq!(
        stored.get("showDepthGradient").map(String::as_str),
        Some("false")
    );
    assert_eq!(stored.get("gridSpacing").map(String::as_str), Some("25"));
}

#[test]
fn toggling_back_to_stored_value_skips_disk_write() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let survey = simple_survey("NoOp");
    let path = write_v2(dir.path(), "noop.stalx", &survey, &Extras::default());
    let before_bytes = std::fs::read(&path).unwrap();

    // Seed an initial stored value in DisplayStore.
    let initial = open_with_store(&path, &store_dir);
    initial.save_display_setting("showGrid", "false").unwrap();
    assert!(initial.close_project().success);

    let state = open_with_store(&path, &store_dir);
    state
        .display_persist
        .set_timings_for_test(Duration::from_millis(40), Duration::from_millis(200));

    state
        .save_display_setting_coalesced("showGrid", "true")
        .unwrap();
    state
        .save_display_setting_coalesced("showGrid", "false")
        .unwrap();

    assert!(state
        .display_persist
        .wait_idle_for_test(Duration::from_secs(3)));
    let (writes, skipped) = state.display_persist.stats();
    assert_eq!(writes, 0, "returning to stored value must skip disk write");
    assert!(
        skipped >= 1,
        "expected skipped_unchanged counter to increment"
    );
    assert_eq!(std::fs::read(&path).unwrap(), before_bytes);
}

#[test]
fn close_project_flushes_pending_coalesced_display_setting() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let path = write_v2(
        dir.path(),
        "close.stalx",
        &simple_survey("Close"),
        &Extras::default(),
    );
    let before_bytes = std::fs::read(&path).unwrap();
    let state = open_with_store(&path, &store_dir);
    // Long debounce ensures the timer has NOT elapsed before close.
    state
        .display_persist
        .set_timings_for_test(Duration::from_secs(30), Duration::from_secs(30));

    state
        .save_display_setting_coalesced("showGrid", "true")
        .unwrap();
    assert!(state.close_project().success);
    assert_eq!(std::fs::read(&path).unwrap(), before_bytes);

    let stored = read_stored_display(&path, &store_dir);
    assert_eq!(
        stored.get("showGrid").map(String::as_str),
        Some("true"),
        "closing the project must flush pending display toggles durably"
    );
}

#[test]
fn switching_projects_flushes_previous_and_never_clobbers_next() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let path_a = write_v2(
        dir.path(),
        "a.stalx",
        &simple_survey("Project A"),
        &Extras::default(),
    );
    let path_b = write_v2(
        dir.path(),
        "b.stalx",
        &simple_survey("Project B"),
        &Extras::default(),
    );
    let state = open_with_store(&path_a, &store_dir);
    state
        .display_persist
        .set_timings_for_test(Duration::from_secs(30), Duration::from_secs(30));

    state
        .save_display_setting_coalesced("showGrid", "true")
        .unwrap();
    // Switch directly to B without an explicit close first.
    let opened_b = state.execute(Command::OpenProject {
        path: path_b.clone(),
    });
    assert!(opened_b.success, "{:?}", opened_b.error);

    assert_eq!(
        read_stored_display(&path_a, &store_dir)
            .get("showGrid")
            .map(String::as_str),
        Some("true"),
        "Project A's pending toggle must flush before switching"
    );
    assert_eq!(
        read_stored_display(&path_b, &store_dir).get("showGrid"),
        None,
        "Project A's toggle must never leak into Project B"
    );
}

#[test]
fn switching_to_a_second_path_with_the_same_id_keeps_the_outgoing_toggle() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let project = simple_survey("Shared identity");
    let a = write_v2(dir.path(), "a.stalx", &project, &Extras::default());
    let b = write_v2(dir.path(), "b.stalx", &project, &Extras::default());
    super::stalx_fixtures::set_display(&b, "showGrid", "false");
    let state = open_with_store(&a, &store_dir);
    state
        .display_persist
        .set_timings_for_test(Duration::from_secs(30), Duration::from_secs(30));
    state
        .save_display_setting_coalesced("showGrid", "true")
        .unwrap();
    let result = state.execute(Command::OpenProject { path: b.clone() });
    assert!(result.success, "{:?}", result.error);
    assert_eq!(
        state.get_display_setting("showGrid").unwrap().as_deref(),
        Some("true")
    );
    assert_eq!(
        read_stored_display(&b, &store_dir)
            .get("showGrid")
            .map(String::as_str),
        Some("true")
    );
}

#[test]
fn full_save_flushes_pending_display_toggle_without_writing_to_stalx() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let path = write_v2(
        dir.path(),
        "save.stalx",
        &simple_survey("Save"),
        &Extras::default(),
    );
    let state = open_with_store(&path, &store_dir);
    state
        .display_persist
        .set_timings_for_test(Duration::from_millis(60), Duration::from_millis(200));

    state
        .save_display_setting_coalesced("showGrid", "true")
        .unwrap();
    let saved = state.execute(Command::SaveProject { path: None });
    assert!(saved.success, "{:?}", saved.error);

    // Wait past the debounce window to verify no extra redundant write fires.
    std::thread::sleep(Duration::from_millis(100));
    assert!(state
        .display_persist
        .wait_idle_for_test(Duration::from_secs(2)));
    let (writes, _) = state.display_persist.stats();
    assert_eq!(
        writes, 1,
        "pending display toggle flushes once during save without extra follow-up writes"
    );
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(!text.contains("\"display\""), "{text}");
    assert_eq!(
        read_stored_display(&path, &store_dir)
            .get("showGrid")
            .map(String::as_str),
        Some("true")
    );
}

#[cfg(unix)]
#[test]
fn save_as_replacing_a_symlink_to_the_open_file_mints_a_new_id() {
    let dir = TempDir::new().unwrap();
    let original = simple_survey("Original");
    let source = write_v2(dir.path(), "source.stalx", &original, &Extras::default());
    let copy = dir.path().join("copy.stalx");
    std::os::unix::fs::symlink(&source, &copy).unwrap();
    let state = open_with_store(&source, &dir.path().join("store"));

    let saved = state.save_project(Some(copy.clone()));
    assert!(saved.success, "{:?}", saved.error);
    assert!(!copy.is_symlink());
    assert_eq!(
        stalx_v2::probe_path(&source).unwrap().project.unwrap().id,
        original.id
    );
    let copy_id = stalx_v2::probe_path(&copy).unwrap().project.unwrap().id;
    assert!(copy_id.is_some());
    assert_ne!(copy_id, original.id);
    assert_eq!(state.get_project_state().unwrap().id, copy_id);
}

#[test]
fn save_as_copies_preferences_and_isolates_subsequent_toggles() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let original = simple_survey("Local");
    let a = write_v2(dir.path(), "a.stalx", &original, &Extras::default());
    let b = dir.path().join("b.stalx");
    let before = std::fs::read(&a).unwrap();
    let state = open_with_store(&a, &store_dir);
    state.save_display_setting("showGrid", "true").unwrap();

    // A write failure after encoding must leave the session on A.
    let blocked = dir.path().join("blocked.stalx");
    std::fs::create_dir(&blocked).unwrap();
    assert!(
        !state
            .execute(Command::SaveProject {
                path: Some(blocked)
            })
            .success
    );
    assert_eq!(state.get_project_state().unwrap().id, original.id);
    assert_eq!(state.open_project_path(), Some(a.clone()));

    let saved = state.execute(Command::SaveProject {
        path: Some(b.clone()),
    });
    assert!(saved.success, "{:?}", saved.error);
    let copy_id = stalx_v2::probe_path(&b).unwrap().project.unwrap().id;
    assert!(copy_id.is_some());
    assert_ne!(copy_id, original.id);
    assert_eq!(state.get_project_state().unwrap().id, copy_id);
    assert_eq!(state.open_project_path(), Some(b.clone()));
    assert_eq!(
        read_stored_display(&b, &store_dir)
            .get("showGrid")
            .map(String::as_str),
        Some("true")
    );
    state.save_display_setting("showGrid", "false").unwrap();
    let reopened = state.execute(Command::OpenProject { path: a.clone() });
    assert!(reopened.success, "{:?}", reopened.error);
    assert_eq!(std::fs::read(a).unwrap(), before);
    assert_eq!(state.get_project_state().unwrap().id, original.id);
    assert_eq!(
        state.get_display_setting("showGrid").unwrap().as_deref(),
        Some("true")
    );
    assert_eq!(
        read_stored_display(&b, &store_dir)
            .get("showGrid")
            .map(String::as_str),
        Some("false")
    );
}

#[test]
fn immediate_creation_masks_an_idless_projects_view_after_an_untouched_close() {
    let dir = TempDir::new().unwrap();
    let store = dir.path().join("store");
    let mut previous = simple_survey("Previous");
    previous.id = None;
    let path = write_v2(dir.path(), "reused.stalx", &previous, &Extras::default());
    let state = open_with_store(&path, &store);
    state.save_display_setting("gridSpacing", "77").unwrap();
    assert!(state.close_project().success);
    std::fs::remove_file(&path).unwrap();
    let path_only = DisplayKeys::for_project(None, Some(&path));
    assert_eq!(
        state.display_store.load(&path_only).unwrap()["gridSpacing"],
        "77"
    );

    state.set_event_sink(Arc::new(super::robustness_kit::NullSink));
    state
        .do_create_project_full("Fresh".into(), None, None, Some(path.clone()), false)
        .unwrap();
    assert_eq!(state.open_project_path().as_ref(), Some(&path));
    assert!(state.close_project().success);
    let id = stalx_v2::probe_path(&path)
        .unwrap()
        .project
        .unwrap()
        .id
        .unwrap();
    let id_only = DisplayKeys::for_project(Some(&id), None);
    assert_eq!(state.display_store.load(&id_only), Some(BTreeMap::new()));
    assert!(read_stored_display(&path, &store).is_empty());
}

#[test]
fn copies_with_default_settings_mask_stale_destination_preferences() {
    use super::stalx_fixtures::{extras_for, fixture_link};

    for detached in [false, true] {
        let dir = TempDir::new().unwrap();
        let store = dir.path().join("store");
        let mut previous = simple_survey("Previous");
        previous.id = None;
        let dest = write_v2(dir.path(), "dest.stalx", &previous, &Extras::default());
        let old = open_with_store(&dest, &store);
        old.save_display_setting("showGrid", "true").unwrap();
        let path_only = DisplayKeys::for_project(None, Some(&dest));
        assert_eq!(
            old.display_store.load(&path_only).unwrap()["showGrid"],
            "true"
        );
        drop(old);

        let link = detached.then(|| fixture_link("https://example.invalid", false));
        let original = simple_survey("Source");
        let source = write_v2(
            dir.path(),
            "source.stalx",
            &original,
            &extras_for(link.as_ref()),
        );
        let state = open_with_store(&source, &store);
        assert!(state.load_display_settings().unwrap().is_empty());
        let saved = state.save_project(Some(dest.clone()));
        assert!(saved.success, "{:?}", saved.error);
        let copy = stalx_v2::probe_path(&dest).unwrap().project.unwrap();
        assert_ne!(copy.id, original.id);
        let id_only = DisplayKeys::for_project(copy.id.as_deref(), None);
        assert_eq!(state.display_store.load(&id_only), Some(BTreeMap::new()));
        assert!(read_stored_display(&dest, &store).is_empty());
    }
}

#[test]
fn saving_an_idless_file_promotes_its_display_settings_once() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let mut project = simple_survey("Older file");
    project.id = None;
    let path = write_v2(dir.path(), "older.stalx", &project, &Extras::default());
    let state = open_with_store(&path, &store_dir);
    let path_only = DisplayKeys::for_project(None, Some(&path));
    state.save_display_setting("showGrid", "true").unwrap();
    let initial = state.display_store.load(&path_only).unwrap();
    assert!(state.execute(Command::SaveProject { path: None }).success);
    let id = stalx_v2::probe_path(&path)
        .unwrap()
        .project
        .unwrap()
        .id
        .unwrap();
    assert_eq!(
        state.get_project_state().unwrap().id.as_deref(),
        Some(id.as_str())
    );
    assert_eq!(state.display_store.load(&path_only), None);
    let id_only = DisplayKeys::for_project(Some(&id), None);
    assert_eq!(state.display_store.load(&id_only), Some(initial));
    assert!(state.execute(Command::SaveProject { path: None }).success);
    assert_eq!(
        stalx_v2::probe_path(&path).unwrap().project.unwrap().id,
        Some(id)
    );
}

#[test]
fn detached_copy_mints_fresh_id_omits_local_and_isolates_display_settings() {
    use crate::core::state::stalx_fixtures::{extras_for, fixture_link};

    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let link = fixture_link("https://example.invalid", false);
    let original_survey = simple_survey("Managed");
    let original_id = original_survey.id.clone().unwrap();
    let path = write_v2(
        dir.path(),
        "managed.stalx",
        &original_survey,
        &extras_for(Some(&link)),
    );
    let state = open_with_store(&path, &store_dir);
    state.save_display_setting("showGrid", "true").unwrap();

    let copy_path = dir.path().join("detached.stalx");
    let saved = state.execute(Command::SaveProject {
        path: Some(copy_path.clone()),
    });
    assert!(saved.success, "{:?}", saved.error);

    let copy_text = std::fs::read_to_string(&copy_path).unwrap();
    assert!(
        !copy_text.contains("\n\"local\":"),
        "DetachedCopy must omit local entirely:\n{copy_text}"
    );
    let copy_decoded = stalx_v2::decode(copy_text.as_bytes(), &DecodeOptions::default()).unwrap();
    assert_ne!(
        copy_decoded.project.id.as_deref(),
        Some(original_id.as_str()),
        "detached copy must mint a fresh project.id"
    );
    assert!(copy_decoded.project.id.is_some());

    // The detached copy inherits current display settings independently.
    let copy_state = open_with_store(&copy_path, &store_dir);
    assert_eq!(
        copy_state
            .get_display_setting("showGrid")
            .unwrap()
            .as_deref(),
        Some("true")
    );
    copy_state
        .save_display_setting("showGrid", "false")
        .unwrap();
    assert_eq!(
        read_stored_display(&path, &store_dir)
            .get("showGrid")
            .map(String::as_str),
        Some("true"),
        "toggling detached copy must not mutate the original project's display settings"
    );
}

#[test]
fn external_modification_of_stalx_is_untouched_by_display_writes() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let path = write_v2(
        dir.path(),
        "ext.stalx",
        &simple_survey("Ext"),
        &Extras::default(),
    );
    let state = open_with_store(&path, &store_dir);
    state
        .display_persist
        .set_timings_for_test(Duration::from_millis(20), Duration::from_millis(100));

    let external_bytes = b"externally edited content".to_vec();
    std::fs::write(&path, &external_bytes).unwrap();

    state
        .save_display_setting_coalesced("showGrid", "true")
        .unwrap();
    assert!(state
        .display_persist
        .wait_idle_for_test(Duration::from_secs(3)));

    assert_eq!(
        std::fs::read(&path).unwrap(),
        external_bytes,
        "coalesced display flush must never overwrite an externally modified file"
    );
    let (writes, _) = state.display_persist.stats();
    assert_eq!(writes, 1, "display setting still persists in app data");

    // A subsequent normal save still reports EXTERNALLY_MODIFIED.
    let refused = state.execute(Command::SaveProject { path: None });
    assert!(!refused.success);
    assert!(
        refused
            .error
            .as_deref()
            .unwrap_or_default()
            .starts_with(super::EXTERNALLY_MODIFIED_CODE),
        "{:?}",
        refused.error
    );
}

#[test]
fn opening_a_read_only_file_keeps_legacy_display_in_memory_only() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let path = write_v2(
        dir.path(),
        "ro.stalx",
        &simple_survey("RO"),
        &Extras::default(),
    );
    super::stalx_fixtures::set_display(&path, "showGrid", "true");
    let text = std::fs::read_to_string(&path).unwrap().replacen(
        r#""requires":[]"#,
        r#""requires":["future"]"#,
        1,
    );
    std::fs::write(&path, &text).unwrap();
    let state = open_with_store(&path, &store_dir);
    assert!(state.read_only_reason().is_some());
    assert_eq!(
        state.get_display_setting("showGrid").unwrap().as_deref(),
        Some("true")
    );
    drop(state);
    assert!(!store_dir.exists());
    assert_eq!(std::fs::read_to_string(path).unwrap(), text);
}

#[test]
fn coalesced_display_toggle_on_read_only_v2_keeps_stalx_byte_identical() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let path = write_v2(
        dir.path(),
        "ro.stalx",
        &simple_survey("RO"),
        &Extras::default(),
    );
    let text = std::fs::read_to_string(&path).unwrap();
    let patched = text
        .replacen("\"requires\":[]", "\"requires\":[\"x-future-readonly\"]", 1)
        .replacen(
            "\"end\":true}",
            "\"history\":{\"undo\":[{\"future\":1}]},\n\"end\":true}",
            1,
        );
    std::fs::write(&path, patched.as_bytes()).unwrap();

    let state = open_with_store(&path, &store_dir);
    assert!(state.read_only_reason().is_some());
    state
        .save_display_setting_coalesced("showGrid", "true")
        .unwrap();
    state.flush_display_settings().unwrap();

    let after = std::fs::read_to_string(&path).unwrap();
    assert_eq!(after, patched, "read-only .stalx must stay byte-identical");
    assert_eq!(
        read_stored_display(&path, &store_dir)
            .get("showGrid")
            .map(String::as_str),
        Some("true")
    );
}

#[test]
fn coalesced_display_toggle_with_unsaved_edits_keeps_dirty_and_stalx_untouched() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let path = write_v2(
        dir.path(),
        "dirty.stalx",
        &simple_survey("Dirty"),
        &Extras::default(),
    );
    let before = std::fs::read(&path).unwrap();
    let state = open_with_store(&path, &store_dir);
    let (line_id, shot_id) = {
        let p = state.get_project_state().unwrap();
        (p.lines()[0].id, p.lines()[0].shots[0].id)
    };
    let edited = state.execute(Command::UpdateShot {
        line_id,
        shot_id,
        updates: ShotUpdates {
            length: Some(99.5),
            ..ShotUpdates::default()
        },
    });
    assert!(edited.success);
    assert!(state.has_unsaved_changes());

    state
        .save_display_setting_coalesced("showGrid", "true")
        .unwrap();
    state.flush_display_settings().unwrap();

    assert!(
        state.has_unsaved_changes(),
        "display flush must not clear unsaved survey dirty flag"
    );
    assert_eq!(
        std::fs::read(&path).unwrap(),
        before,
        "display flush must not touch .stalx"
    );
    assert_eq!(
        read_stored_display(&path, &store_dir)
            .get("showGrid")
            .map(String::as_str),
        Some("true")
    );
}

#[test]
fn coalesced_display_write_does_not_block_on_project_lock() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let path = write_v2(
        dir.path(),
        "lock.stalx",
        &simple_survey("LockFree"),
        &Extras::default(),
    );
    let state = open_with_store(&path, &store_dir);
    state
        .display_persist
        .set_timings_for_test(Duration::from_millis(10), Duration::from_millis(50));

    let held_project_guard = state
        .project
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    state
        .save_display_setting_coalesced("showGrid", "true")
        .unwrap();
    assert!(
        state
            .display_persist
            .wait_idle_for_test(Duration::from_secs(3)),
        "background display writer must complete disk I/O without locking `project`"
    );
    drop(held_project_guard);

    assert_eq!(
        read_stored_display(&path, &store_dir)
            .get("showGrid")
            .map(String::as_str),
        Some("true")
    );
}

#[test]
fn concurrent_edits_saves_and_coalesced_toggles_never_deadlock_or_lose_final_state() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let path = write_v2(
        dir.path(),
        "race.stalx",
        &simple_survey("Race"),
        &Extras::default(),
    );
    let state = Arc::new(open_with_store(&path, &store_dir));
    state
        .display_persist
        .set_timings_for_test(Duration::from_millis(5), Duration::from_millis(20));

    let (line_id, shot_id) = {
        let p = state.get_project_state().unwrap();
        (p.lines()[0].id, p.lines()[0].shots[0].id)
    };

    let s1 = Arc::clone(&state);
    let t_edits = std::thread::spawn(move || {
        for i in 0..20 {
            let res = s1.execute(Command::UpdateShot {
                line_id,
                shot_id,
                updates: ShotUpdates {
                    length: Some(10.0 + f64::from(i) * 0.1),
                    ..ShotUpdates::default()
                },
            });
            assert!(res.success, "{:?}", res.error);
            if i % 5 == 4 {
                let saved = s1.execute(Command::SaveProject { path: None });
                assert!(saved.success, "{:?}", saved.error);
            }
        }
    });

    let s2 = Arc::clone(&state);
    let t_toggles = std::thread::spawn(move || {
        for i in 0..40 {
            s2.save_display_setting_coalesced(
                "showGrid",
                if i % 2 == 0 { "true" } else { "false" },
            )
            .unwrap();
            s2.save_display_setting_coalesced("gridSpacing", &format!("{}", 5 + (i % 4) * 5))
                .unwrap();
        }
        // Final deterministic values: last-toggle-wins.
        s2.save_display_setting_coalesced("showGrid", "true")
            .unwrap();
        s2.save_display_setting_coalesced("gridSpacing", "50")
            .unwrap();
    });

    t_edits.join().unwrap();
    t_toggles.join().unwrap();
    state.flush_display_settings().unwrap();

    let stored = read_stored_display(&path, &store_dir);
    assert_eq!(stored.get("showGrid").map(String::as_str), Some("true"));
    assert_eq!(stored.get("gridSpacing").map(String::as_str), Some("50"));
}

#[test]
fn explicit_flush_retries_and_surfaces_error_after_failed_background_attempt() {
    let dir = TempDir::new().unwrap();
    let blocked = dir.path().join("not-a-dir");
    std::fs::write(&blocked, b"blocker").unwrap();
    let survey = simple_survey("Retry");
    let path = write_v2(dir.path(), "retry.stalx", &survey, &Extras::default());
    let state = open_with_store(&path, &blocked);
    state
        .display_persist
        .set_timings_for_test(Duration::from_millis(30), Duration::from_millis(120));

    state
        .save_display_setting_coalesced("showGrid", "true")
        .unwrap();
    assert!(state
        .display_persist
        .wait_idle_for_test(Duration::from_secs(3)));

    // Explicit flush must still retry and surface the I/O failure.
    let err = state.flush_display_settings().unwrap_err();
    assert!(err.contains("display-settings"), "unexpected error: {err}");

    // Once the store path becomes usable, explicit flush succeeds and persists.
    std::fs::remove_file(&blocked).unwrap();
    state.flush_display_settings().unwrap();
    let stored = read_stored_display(&path, &blocked);
    assert_eq!(stored.get("showGrid").map(String::as_str), Some("true"));
}

#[test]
fn reopening_same_path_with_pending_toggle_preserves_toggle_and_fresh_fingerprint() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let path = write_v2(
        dir.path(),
        "reopen-same.stalx",
        &simple_survey("ReopenSame"),
        &Extras::default(),
    );
    let state = open_with_store(&path, &store_dir);
    // Long debounce so the toggle is guaranteed pending when we reopen the same path.
    state
        .display_persist
        .set_timings_for_test(Duration::from_secs(10), Duration::from_secs(10));

    state
        .save_display_setting_coalesced("showDepthGradient", "true")
        .unwrap();

    let res = state.execute(Command::OpenProject { path: path.clone() });
    assert!(res.success, "reopen failed: {:?}", res.error);
    assert_eq!(
        state
            .get_display_setting("showDepthGradient")
            .unwrap()
            .as_deref(),
        Some("true")
    );
    // Fingerprint must match disk so a subsequent save succeeds without EXTERNALLY_MODIFIED.
    let save_res = state.execute(Command::SaveProject { path: None });
    assert!(
        save_res.success,
        "save after reopen failed: {:?}",
        save_res.error
    );
}

#[test]
fn legacy_v2_local_display_seeds_store_on_first_open() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let survey = simple_survey("Seed");
    let path = write_v2(dir.path(), "seed.stalx", &survey, &Extras::default());
    super::stalx_fixtures::set_display(&path, "showGrid", "true");
    super::stalx_fixtures::set_display(&path, "gridSpacing", "25");

    let state = open_with_store(&path, &store_dir);
    assert_eq!(
        state.get_display_setting("showGrid").unwrap().as_deref(),
        Some("true")
    );
    assert_eq!(
        state.get_display_setting("gridSpacing").unwrap().as_deref(),
        Some("25")
    );
    // Saving strips legacy local.display from .stalx while app-data store retains it.
    assert!(state.execute(Command::SaveProject { path: None }).success);
    assert!(!std::fs::read_to_string(&path)
        .unwrap()
        .contains("\"display\""));
    let keys = DisplayKeys::for_project(survey.id.as_deref(), Some(&path));
    let from_store = state.display_store.load(&keys).unwrap();
    assert_eq!(from_store.get("showGrid").map(String::as_str), Some("true"));
    assert_eq!(
        from_store.get("gridSpacing").map(String::as_str),
        Some("25")
    );
}

#[test]
fn blocked_store_keeps_the_closed_cache_view_until_reopen() {
    use super::legacy_fixture_kit::{frozen, write_legacy_file_with, Legacy, LegacyExtras};
    use super::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
    use super::stalx_fixtures::{display_at, extras_for, fixture_link, set_display};

    for sqlite in [false, true] {
        let dir = TempDir::new().unwrap();
        let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
        let store = dir.path().join("store");
        std::fs::write(&store, "blocked").unwrap();
        let link = fixture_link("https://example.invalid", false);
        let dest = dir.path().join("managed.stalx");
        if sqlite {
            let mut extras = LegacyExtras {
                speleo_link: Some(frozen(&link)),
                ..Default::default()
            };
            extras
                .display_settings
                .insert("gridSpacing".into(), "25".into());
            write_legacy_file_with(&dest, &Legacy::new("Older".into(), None), &extras);
        } else {
            write_v2(
                dir.path(),
                "managed.stalx",
                &simple_survey("Older"),
                &extras_for(Some(&link)),
            );
            set_display(&dest, "gridSpacing", "25");
        }
        let incoming = simple_survey("Download");
        let source = write_v2(dir.path(), "source.stalx", &incoming, &Extras::default());
        set_display(&source, "showGrid", "true");
        let state = AppState::new().unwrap();
        state.set_display_dir_for_tests(store.clone());
        let prepared = state
            .prepare_download(
                &source,
                link.clone(),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .unwrap();
        state
            .replace_cache_for_session(
                prepared,
                &dest,
                &link.project_id,
                LocalEditsPolicy::Protect,
                state.speleodb_session_generation(),
            )
            .unwrap();
        let expected = BTreeMap::from([("gridSpacing".into(), "25".into())]);
        assert_eq!(display_at(&dest), expected);
        std::fs::remove_file(&store).unwrap();
        assert_eq!(read_stored_display(&dest, &store), expected);
        let keys = DisplayKeys::for_project(incoming.id.as_deref(), None);
        assert_eq!(state.display_store.load(&keys), Some(expected));
    }
}

#[test]
fn speleodb_cache_replace_keeps_toggles_made_after_the_install_snapshot() {
    use crate::core::state::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
    use crate::core::state::stalx_fixtures::{extras_for, fixture_link};

    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let link = fixture_link("https://example.invalid", false);
    let path = write_v2(
        dir.path(),
        "managed.stalx",
        &simple_survey("Rev1"),
        &extras_for(Some(&link)),
    );
    let download_src = write_v2(
        dir.path(),
        "download-rev2.stalx",
        &simple_survey("Rev2"),
        &Extras::default(),
    );
    let state = Arc::new(open_with_store(&path, &store_dir));
    state
        .display_persist
        .set_timings_for_test(Duration::from_millis(5), Duration::from_millis(15));

    state.save_display_setting("showGrid", "true").unwrap();

    let mut rev2_link = link.clone();
    rev2_link.base_commit_sha = Some("rev-2".to_string());
    let prepared = state
        .prepare_download(
            &download_src,
            rev2_link,
            InheritedUndo::Drop,
            &DecodeOptions::default(),
        )
        .unwrap();
    let gen = state.speleodb_session_generation();
    let incoming = DisplayKeys::for_project(prepared.project.id.as_deref(), Some(&path));
    // Pause after the first store write, before the install closes the open
    // session. Even a toggle already flushed to the old id must follow it.
    let notice = state.pending_download_notices.lock().unwrap();
    let installer = Arc::clone(&state);
    let destination = path.clone();
    let cache_dir = dir.path().to_path_buf();
    let install = std::thread::spawn(move || {
        let _cache = super::speleodb_local_state::TestCacheRoot::set(&cache_dir);
        installer.replace_cache_for_session(
            prepared,
            &destination,
            &link.project_id,
            LocalEditsPolicy::Discard,
            gen,
        )
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    while state.display_store.load(&incoming).is_none() {
        assert!(Instant::now() < deadline, "cache snapshot was never saved");
        std::thread::sleep(Duration::from_millis(1));
    }
    state
        .save_display_setting_coalesced("showGrid", "false")
        .unwrap();
    state
        .save_display_setting_coalesced("showStationNames", "true")
        .unwrap();
    assert!(state
        .display_persist
        .wait_idle_for_test(Duration::from_secs(3)));
    drop(notice);
    install.join().unwrap().unwrap();
    let stored = read_stored_display(&path, &store_dir);
    assert_eq!(stored.get("showGrid").map(String::as_str), Some("false"));
    assert_eq!(
        stored.get("showStationNames").map(String::as_str),
        Some("true")
    );

    assert!(!stalx_v2::temp_path(&path).exists());
    let decoded =
        stalx_v2::decode(&std::fs::read(&path).unwrap(), &DecodeOptions::default()).unwrap();
    assert_eq!(decoded.project.name, "Rev2");
}

#[test]
fn speleodb_in_place_download_reload_serializes_with_background_display_writer() {
    use crate::core::state::speleodb_cache::{InheritedUndo, OpenProjectToken};
    use crate::core::state::stalx_fixtures::{extras_for, fixture_link};

    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let store_dir = dir.path().join("display-store");
    let link = fixture_link("https://example.invalid", false);
    let path = write_v2(
        dir.path(),
        "managed-reload.stalx",
        &simple_survey("Rev1"),
        &extras_for(Some(&link)),
    );
    let download_src = write_v2(
        dir.path(),
        "download-reload-rev2.stalx",
        &simple_survey("Rev2Reload"),
        &Extras::default(),
    );
    let state = Arc::new(open_with_store(&path, &store_dir));
    state
        .display_persist
        .set_timings_for_test(Duration::from_millis(5), Duration::from_millis(15));

    state
        .save_display_setting_coalesced("showDepthGradient", "true")
        .unwrap();

    let s_toggles = Arc::clone(&state);
    let toggle_thread = std::thread::spawn(move || {
        for i in 0..40 {
            let _ = s_toggles.save_display_setting_coalesced(
                "showGrid",
                if i % 2 == 0 { "true" } else { "false" },
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    });

    let mut rev2_link = link.clone();
    rev2_link.base_commit_sha = Some("rev-2".to_string());
    let prepared = state
        .prepare_download(
            &download_src,
            rev2_link,
            InheritedUndo::Drop,
            &DecodeOptions::default(),
        )
        .unwrap();
    let consent = OpenProjectToken {
        generation: state.speleodb_session_generation(),
        revision: state.current_revision(),
        dirty_seq: state.with_file(|file| file.dirty_seq),
    };
    state
        .open_project_download(
            prepared,
            path.clone(),
            consent,
            false,
            crate::core::state::speleodb_cache::ReplaceGuard::capture("test", &path).unwrap(),
        )
        .unwrap();
    toggle_thread.join().unwrap();

    state.flush_display_settings().unwrap();
    assert!(!stalx_v2::temp_path(&path).exists());
    let decoded =
        stalx_v2::decode(&std::fs::read(&path).unwrap(), &DecodeOptions::default()).unwrap();
    assert_eq!(decoded.project.name, "Rev2Reload");
    assert_eq!(
        read_stored_display(&path, &store_dir)
            .get("showGrid")
            .map(String::as_str),
        Some("false")
    );
    assert!(decoded.extras.local.display.is_empty());
    assert_eq!(
        state
            .get_display_setting("showDepthGradient")
            .unwrap()
            .as_deref(),
        Some("true")
    );
    assert_eq!(
        read_stored_display(&path, &store_dir)
            .get("showDepthGradient")
            .map(String::as_str),
        Some("true")
    );
    let save_res = state.execute(Command::SaveProject { path: None });
    assert!(
        save_res.success,
        "save after download reload failed: {:?}",
        save_res.error
    );
}

#[test]
fn warning_ignore_mutating_file_concurrently_with_save_preserves_dirty_flag() {
    use crate::persistence::ResolvedWarning;
    use chrono::Utc;

    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    let project = simple_survey("WarnRace");
    let shot_uuid = project.lines()[0].shots[0].uuid.clone();
    let path = write_v2(dir.path(), "warn-race.stalx", &project, &Extras::default());
    let state = Arc::new(open_with_store(&path, &store_dir));

    let s_warn = Arc::clone(&state);
    let uuid_clone = shot_uuid.clone();
    let warn_thread = std::thread::spawn(move || {
        for i in 0..30 {
            let code = format!("warn_code_{i}");
            let w = ResolvedWarning {
                line_id: 0,
                shot_id: 1,
                shot_uuid: Some(uuid_clone.clone()),
                warning_code: code,
                resolved_at: Utc::now(),
                resolved_comment: Some("ok".to_string()),
            };
            s_warn.save_resolved_warning(&w).unwrap();
            std::thread::yield_now();
        }
    });

    for _ in 0..15 {
        let res = state.execute(Command::SaveProject { path: None });
        assert!(res.success, "save failed: {:?}", res.error);
    }
    warn_thread.join().unwrap();

    let in_mem = state.with_file(|f| f.extras.ignored_warnings.len());
    assert_eq!(in_mem, 30);
    let on_disk = stalx_v2::decode(&std::fs::read(&path).unwrap(), &DecodeOptions::default())
        .unwrap()
        .extras
        .ignored_warnings
        .len();
    if on_disk < in_mem {
        assert!(
            state.has_unsaved_changes(),
            "in-memory ignores ({in_mem}) exceed on-disk ({on_disk}) yet has_unsaved_changes() is false!"
        );
    }
    let final_save = state.execute(Command::SaveProject { path: None });
    assert!(final_save.success);
    assert!(!state.has_unsaved_changes());
    let on_disk_after = stalx_v2::decode(&std::fs::read(&path).unwrap(), &DecodeOptions::default())
        .unwrap()
        .extras
        .ignored_warnings
        .len();
    assert_eq!(on_disk_after, 30);
}

#[test]
#[ignore = "P2 AppState benchmark: run on demand in release"]
fn p2_appstate_bench() {
    let dir = TempDir::new().unwrap();
    let store_dir = dir.path().join("display-store");
    println!("| shots | file_bytes | save_project_ms | sync_5_toggles_ms | coalesced_5_toggles_caller_us | coalesced_disk_writes |");
    println!("|---|---|---|---|---|---|");
    for shots in [500usize, 3_000, 12_000] {
        let mut p = Project::new("P2 AppState Bench".to_string(), None);
        let shots_per = 100;
        let mut uuid = 0usize;
        for l in 0..(shots / shots_per) {
            let batch: Vec<ShotData> = (0..shots_per)
                .map(|_| {
                    let i = uuid;
                    uuid += 1;
                    ShotData {
                        uuid: Some(format!("00000000-0000-4000-8000-{i:012x}")),
                        length: 5.0,
                        azimuth_in: (i % 360) as f64,
                        azimuth_out: ((i + 180) % 360) as f64,
                        depth_in: 10.0,
                        depth_out: 10.5,
                        left: Some(2.0),
                        right: Some(2.5),
                        up: Some(3.0),
                        down: Some(1.5),
                        ..Default::default()
                    }
                })
                .collect();
            let start = if l == 0 {
                StartAt::New
            } else {
                StartAt::Station(p.lines()[l - 1].shots.last().unwrap().to)
            };
            p.add_line(
                LineMeta {
                    name: Some(format!("Line {l}")),
                    color: "#00aaff".to_string(),
                    ..Default::default()
                },
                start,
                batch,
            )
            .unwrap();
        }
        let ids: Vec<_> = p.stations.keys().copied().collect();
        for id in ids {
            p.station_mut(id).unwrap().name = format!("S{id}");
        }
        let first = p.lines()[0].start;
        p.set_placement(first, 0.0, 0.0).unwrap();

        let path = write_v2(
            dir.path(),
            &format!("bench-{shots}.stalx"),
            &p,
            &Extras::default(),
        );
        let file_bytes = std::fs::metadata(&path).unwrap().len();
        let state = open_with_store(&path, &store_dir);
        state
            .display_persist
            .set_timings_for_test(Duration::from_millis(40), Duration::from_millis(200));

        assert!(state.execute(Command::SaveProject { path: None }).success);
        let mut save_samples = Vec::new();
        for _ in 0..5 {
            let t = Instant::now();
            assert!(state.execute(Command::SaveProject { path: None }).success);
            save_samples.push(t.elapsed());
        }
        save_samples.sort();
        let save_ms = save_samples[save_samples.len() / 2].as_secs_f64() * 1e3;

        let t_sync = Instant::now();
        for i in 0..5 {
            state
                .save_display_setting("showGrid", if i % 2 == 0 { "true" } else { "false" })
                .unwrap();
        }
        let sync_5_ms = t_sync.elapsed().as_secs_f64() * 1e3;

        let (writes_before, _) = state.display_persist.stats();
        let t_coal = Instant::now();
        for i in 0..5 {
            state
                .save_display_setting_coalesced(
                    "showStations",
                    if i % 2 == 0 { "false" } else { "true" },
                )
                .unwrap();
        }
        let coal_caller_us = t_coal.elapsed().as_secs_f64() * 1e6;
        assert!(state
            .display_persist
            .wait_idle_for_test(Duration::from_secs(5)));
        let (writes_after, _) = state.display_persist.stats();
        let coal_writes = writes_after - writes_before;
        println!(
            "| {shots} | {file_bytes} | {save_ms:.2} | {sync_5_ms:.2} | {coal_caller_us:.1} | {coal_writes} |"
        );
    }
}

#[test]
fn load_and_reload_envelopes_use_the_display_committed_after_the_read() {
    use crate::core::events::EventSink;
    use crate::core::loading::DisplaySettings;

    // Change the outgoing view after the incoming settings have been read.
    struct Toggle(std::sync::Weak<AppState>);
    impl EventSink for Toggle {
        fn emit(&self, event: &str, payload: serde_json::Value) {
            if event == "loading-progress"
                && payload["phase"] == "finalizing"
                && payload["current"].is_null()
            {
                self.0
                    .upgrade()
                    .unwrap()
                    .save_display_setting_coalesced("showGrid", "true")
                    .unwrap();
            }
        }
        fn with_app_state(&self, _f: Box<dyn FnOnce(&AppState) + Send>) -> bool {
            false
        }
    }
    #[derive(serde::Deserialize)]
    struct View {
        display_settings: DisplaySettings,
    }

    for binary in [false, true] {
        let dir = TempDir::new().unwrap();
        let store = dir.path().join("store");
        let project = simple_survey("Shared");
        let a = write_v2(dir.path(), "a.stalx", &project, &Extras::default());
        let b = write_v2(dir.path(), "b.stalx", &project, &Extras::default());
        super::stalx_fixtures::set_display(&b, "showGrid", "false");
        let state = Arc::new(open_with_store(&a, &store));
        state.set_event_sink(Arc::new(Toggle(Arc::downgrade(&state))));
        state
            .display_persist
            .set_timings_for_test(Duration::from_secs(30), Duration::from_secs(30));
        for reload in [false, true] {
            state.save_display_setting("showGrid", "false").unwrap();
            let view = if binary {
                let bytes = if reload {
                    state.do_reload_project_full_binary()
                } else {
                    state.do_load_project_full_binary(b.clone())
                }
                .unwrap();
                rmp_serde::from_slice::<View>(&bytes)
                    .unwrap()
                    .display_settings
            } else {
                if reload {
                    state.do_reload_project_full()
                } else {
                    state.do_load_project_full(b.clone())
                }
                .unwrap()
                .display_settings
            };
            assert!(view.show_grid, "binary={binary} reload={reload}");
            assert_eq!(read_stored_display(&b, &store)["showGrid"], "true");
        }
    }
}

#[test]
fn read_only_link_materializes_undo_mode_without_losing_legacy_preferences() {
    use super::stalx_fixtures::{extras_for, fixture_link, set_display};
    let dir = TempDir::new().unwrap();
    let store = dir.path().join("store");
    let mut link = fixture_link("https://example.invalid", false);
    link.undo_mode = None;
    let path = write_v2(
        dir.path(),
        "linked.stalx",
        &simple_survey("Linked"),
        &extras_for(Some(&link)),
    );
    set_display(&path, "showGrid", "true");
    let text = std::fs::read_to_string(&path).unwrap().replacen(
        r#""requires":[]"#,
        r#""requires":["future"]"#,
        1,
    );
    std::fs::write(&path, &text).unwrap();
    let state = open_with_store(&path, &store);
    assert!(state.read_only_reason().is_some());
    assert!(state.execute(Command::CloseProject).success);
    let probe = stalx_v2::probe_path(&path).unwrap();
    assert!(probe.speleodb.unwrap().undo_mode.is_some());
    assert_eq!(probe.local.unwrap().display["showGrid"], "true");
    assert_eq!(read_stored_display(&path, &store)["showGrid"], "true");
    assert!(!store.exists());
}

#[test]
fn a_toggle_during_store_seeding_is_saved_to_the_correct_project() {
    for same_id in [false, true] {
        let dir = TempDir::new().unwrap();
        let store = dir.path().join("store");
        let project = simple_survey("Outgoing");
        let other = if same_id {
            project.clone()
        } else {
            simple_survey("Incoming")
        };
        let a = write_v2(dir.path(), "a.stalx", &project, &Extras::default());
        let b = write_v2(dir.path(), "b.stalx", &other, &Extras::default());
        super::stalx_fixtures::set_display(&b, "showGrid", "false");
        let state = open_with_store(&a, &store);
        state
            .display_persist
            .set_timings_for_test(Duration::from_secs(30), Duration::from_secs(30));
        let gate = Arc::new(std::sync::Barrier::new(2));
        *state.display_store.pause_next_save.lock().unwrap() = Some(Arc::clone(&gate));
        std::thread::scope(|scope| {
            let switch = scope.spawn(|| state.execute(Command::OpenProject { path: b.clone() }));
            gate.wait();
            state
                .save_display_setting_coalesced("showGrid", "true")
                .unwrap();
            gate.wait();
            assert!(switch.join().unwrap().success);
        });
        let expected = if same_id { "true" } else { "false" };
        assert_eq!(
            state.get_display_setting("showGrid").unwrap().unwrap(),
            expected
        );
        assert_eq!(read_stored_display(&a, &store)["showGrid"], "true");
        assert_eq!(read_stored_display(&b, &store)["showGrid"], expected);
    }
}

#[test]
fn oversized_legacy_display_is_dropped_before_the_first_toggle() {
    let dir = TempDir::new().unwrap();
    let store = dir.path().join("store");
    let path = write_v2(
        dir.path(),
        "large.stalx",
        &simple_survey("Large"),
        &Extras::default(),
    );
    super::stalx_fixtures::set_display(&path, "hiddenSections", &"洞".repeat(350_000));
    let bytes = std::fs::read(&path).unwrap();
    let decoded = stalx_v2::decode(&bytes, &DecodeOptions::default()).unwrap();
    assert!(decoded.extras.local.display.is_empty());
    assert!(decoded
        .notes
        .iter()
        .any(|note| matches!(note, stalx_v2::DecodeNote::LocalDropped { .. })));
    let state = open_with_store(&path, &store);
    assert!(state.load_display_settings().unwrap().is_empty());
    state.save_display_setting("showGrid", "true").unwrap();
    assert_eq!(read_stored_display(&path, &store)["showGrid"], "true");
    assert_eq!(std::fs::read(path).unwrap(), bytes);
}

#[test]
fn blocked_store_preserves_legacy_display_on_local_rewrite_and_full_save() {
    use super::stalx_fixtures::{extras_for, fixture_link, set_display};
    for linked in [false, true] {
        let dir = TempDir::new().unwrap();
        let store = dir.path().join("store");
        std::fs::write(&store, "blocked").unwrap();
        let mut link = fixture_link("https://example.invalid", false);
        link.undo_mode = None;
        let extras = extras_for(linked.then_some(&link));
        let path = write_v2(dir.path(), "seed.stalx", &simple_survey("Seed"), &extras);
        set_display(&path, "showGrid", "true");
        let text = std::fs::read_to_string(&path)
            .unwrap()
            .replace(r#"{"showGrid":true}"#, r#"{ "showGrid" : true }"#);
        std::fs::write(&path, text).unwrap();
        let state = open_with_store(&path, &store);
        assert!(state.with_file(|f| f.display_needs_seed));
        if linked {
            assert!(stalx_v2::probe_path(&path)
                .unwrap()
                .speleodb
                .unwrap()
                .undo_mode
                .is_some());
            assert!(std::fs::read_to_string(&path)
                .unwrap()
                .contains(r#"{ "showGrid" : true }"#));
        } else {
            assert!(state.save_project(None).success);
            // Exercise the new cache built by the full save as well.
            state.persist_local_state().unwrap();
        }
        assert!(state.with_file(|f| f.display_needs_seed));
        assert!(state.close_project().success);
        std::fs::remove_file(&store).unwrap();
        let reopened = open_with_store(&path, &store);
        assert_eq!(
            reopened.load_display_settings().unwrap()["showGrid"],
            "true"
        );
        assert!(!reopened.with_file(|f| f.display_needs_seed));
        assert!(reopened.save_project(None).success);
        assert!(!std::fs::read_to_string(&path)
            .unwrap()
            .contains("\"display\""));
        assert_eq!(read_stored_display(&path, &store)["showGrid"], "true");
    }
}

#[test]
fn repaired_store_is_seeded_before_a_rewrite_without_any_toggle() {
    for local_only in [false, true] {
        let dir = TempDir::new().unwrap();
        let store = dir.path().join("store");
        std::fs::write(&store, "blocked").unwrap();
        let path = write_v2(
            dir.path(),
            "retry.stalx",
            &simple_survey("Retry"),
            &Extras::default(),
        );
        super::stalx_fixtures::set_display(&path, "gridSpacing", "35");
        let state = open_with_store(&path, &store);
        assert!(state.with_file(|f| f.display_needs_seed));
        std::fs::remove_file(&store).unwrap();
        if local_only {
            state.persist_local_state().unwrap();
        } else {
            assert!(state.save_project(None).success);
        }
        assert!(!state.with_file(|f| f.display_needs_seed));
        assert!(!std::fs::read_to_string(&path)
            .unwrap()
            .contains("\"display\""));
        assert_eq!(read_stored_display(&path, &store)["gridSpacing"], "35");
    }
}

#[test]
fn save_as_flushes_a_pending_toggle_to_both_ids() {
    let dir = TempDir::new().unwrap();
    let store = dir.path().join("store");
    let original = write_v2(
        dir.path(),
        "first.stalx",
        &simple_survey("First"),
        &Extras::default(),
    );
    let copy = dir.path().join("copy.stalx");
    let state = open_with_store(&original, &store);
    state
        .display_persist
        .set_timings_for_test(Duration::from_secs(30), Duration::from_secs(30));
    state
        .save_display_setting_coalesced("gridSpacing", "42")
        .unwrap();
    assert!(state.save_project(Some(copy.clone())).success);
    for path in [original, copy] {
        assert_eq!(read_stored_display(&path, &store)["gridSpacing"], "42");
    }
}

#[test]
fn toggles_during_close_and_new_project_commit_reach_the_outgoing_store() {
    for create in [false, true] {
        let dir = TempDir::new().unwrap();
        let store = dir.path().join("store");
        let path = write_v2(
            dir.path(),
            "old.stalx",
            &simple_survey("Old"),
            &Extras::default(),
        );
        let state = open_with_store(&path, &store);
        state
            .display_persist
            .set_timings_for_test(Duration::from_secs(30), Duration::from_secs(30));
        state
            .save_display_setting_coalesced("gridSpacing", "30")
            .unwrap();
        let gate = Arc::new(std::sync::Barrier::new(2));
        *state.display_store.pause_next_save.lock().unwrap() = Some(Arc::clone(&gate));
        std::thread::scope(|scope| {
            let switching = scope.spawn(|| {
                if create {
                    state.create_project("New".into(), None)
                } else {
                    state.close_project()
                }
            });
            gate.wait();
            state
                .save_display_setting_coalesced("gridSpacing", "40")
                .unwrap();
            gate.wait();
            assert!(switching.join().unwrap().success);
        });
        assert_eq!(read_stored_display(&path, &store)["gridSpacing"], "40");
        assert_ne!(
            state.get_display_setting("gridSpacing").unwrap().as_deref(),
            Some("40")
        );
    }
}

#[test]
fn unsaved_project_has_no_display_entry_until_its_first_save() {
    let dir = TempDir::new().unwrap();
    let store = dir.path().join("store");
    let path = dir.path().join("saved.stalx");
    let state = AppState::new().unwrap();
    state.set_display_dir_for_tests(store.clone());
    for name in ["Discarded", "Saved"] {
        assert!(state.create_project(name.into(), None).success);
        assert!(state.with_file(|f| f.display_keys.is_empty()));
        state.save_display_setting("showGrid", "true").unwrap();
        state
            .save_display_setting_coalesced("gridSpacing", "30")
            .unwrap();
        if name == "Discarded" {
            assert!(state.close_project().success);
            assert!(!store.exists());
        } else {
            assert!(state.save_project(Some(path.clone())).success);
            assert!(state.with_file(|f| f.display_keys.by_id.is_some()));
            assert_eq!(std::fs::read_dir(&store).unwrap().count(), 1);
            let settings = read_stored_display(&path, &store);
            assert_eq!(settings["showGrid"], "true");
            assert_eq!(settings["gridSpacing"], "30");
        }
    }
}

#[test]
fn a_download_with_another_projects_id_respects_its_existing_view() {
    use super::speleodb_cache::{InheritedUndo, LocalEditsPolicy, OpenProjectToken};
    use super::stalx_fixtures::{extras_for, fixture_link};

    for reload in [false, true] {
        for same_id in [false, true] {
            let dir = TempDir::new().unwrap();
            let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
            let store = dir.path().join("store");
            let link = fixture_link("https://example.invalid", false);
            let outgoing = simple_survey("Outgoing");
            let incoming = if same_id {
                outgoing.clone()
            } else {
                simple_survey("Unrelated")
            };
            let path = write_v2(
                dir.path(),
                "managed.stalx",
                &outgoing,
                &extras_for(Some(&link)),
            );
            let source = write_v2(dir.path(), "download.stalx", &incoming, &Extras::default());
            let state = open_with_store(&path, &store);
            let target = DisplayKeys::for_project(incoming.id.as_deref(), Some(&path));
            let existing = BTreeMap::from([("gridSpacing".into(), "90".into())]);
            state.display_store.save(&target, &existing).unwrap();
            state
                .display_persist
                .set_timings_for_test(Duration::from_secs(30), Duration::from_secs(30));
            state
                .save_display_setting_coalesced("gridSpacing", "25")
                .unwrap();
            let prepared = state
                .prepare_download(
                    &source,
                    link.clone(),
                    InheritedUndo::Drop,
                    &DecodeOptions::default(),
                )
                .unwrap();
            let generation = state.speleodb_session_generation();
            let expected = if same_id { "25" } else { "90" };
            if reload {
                let consent = OpenProjectToken {
                    generation,
                    revision: state.current_revision(),
                    dirty_seq: state.with_file(|file| file.dirty_seq),
                };
                state
                    .open_project_download(
                        prepared,
                        path.clone(),
                        consent,
                        false,
                        crate::core::state::speleodb_cache::ReplaceGuard::capture("test", &path)
                            .unwrap(),
                    )
                    .unwrap();
                assert_eq!(
                    state.load_display_settings().unwrap()["gridSpacing"],
                    expected
                );
            } else {
                state
                    .replace_cache_for_session(
                        prepared,
                        &path,
                        &link.project_id,
                        LocalEditsPolicy::Discard,
                        generation,
                    )
                    .unwrap();
            }
            assert_eq!(
                state.display_store.load(&target).unwrap()["gridSpacing"],
                expected
            );
            let old = DisplayKeys::for_project(outgoing.id.as_deref(), Some(&path));
            assert_eq!(state.display_store.load(&old).unwrap()["gridSpacing"], "25");
        }
    }
}

#[test]
fn unavailable_app_data_does_not_acknowledge_a_seed_or_a_toggle() {
    let dir = TempDir::new().unwrap();
    let path = write_v2(
        dir.path(),
        "unavailable.stalx",
        &simple_survey("Unavailable"),
        &Extras::default(),
    );
    super::stalx_fixtures::set_display(&path, "gridSpacing", "30");
    let state = open_with_store(&path, Path::new("."));
    state.save_display_setting("showGrid", "true").unwrap();
    assert!(state.save_project(None).success);
    state.with_file(|file| {
        assert!(file.display_needs_seed);
        assert!(file.display_persisted_seq < file.display_seq);
    });
    assert_eq!(
        stalx_v2::probe_path(&path).unwrap().local.unwrap().display["gridSpacing"],
        "30"
    );
    let store = dir.path().join("store");
    state.set_display_dir_for_tests(store.clone());
    assert!(state.save_project(None).success);
    let stored = read_stored_display(&path, &store);
    assert_eq!(stored["gridSpacing"], "30");
    assert_eq!(stored["showGrid"], "true");
}

#[test]
fn display_key_limit_applies_before_publication_and_only_known_keys_reach_the_file() {
    let dir = TempDir::new().unwrap();
    let path = write_v2(
        dir.path(),
        "keys.stalx",
        &simple_survey("Keys"),
        &Extras::default(),
    );
    super::stalx_fixtures::set_display(&path, "showGrid", "true");
    let state = open_with_store(&path, Path::new("."));
    let max = stalx_v2::CountLimits::default().display_settings;
    state.with_file(|file| {
        file.display_settings
            .extend((2..max).map(|i| (format!("key{i}"), "true".into())));
    });
    state.save_display_setting("gridSpacing", "30").unwrap();
    let seq = state.with_file(|f| f.display_seq);
    assert!(state.save_display_setting("extra", "true").is_err());
    assert!(state
        .save_display_setting_coalesced("extra", "true")
        .is_err());
    assert_eq!(state.with_file(|f| f.display_seq), seq);
    assert_eq!(state.load_display_settings().unwrap().len(), max);
    assert!(state.save_project(None).success);
    let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(
        saved["local"]["display"],
        serde_json::json!({"showGrid":true,"gridSpacing":"30"})
    );
}

#[test]
fn unknown_legacy_display_padding_cannot_block_a_real_toggle() {
    use super::stalx_fixtures::set_display;
    for spare in [8, 48] {
        let dir = TempDir::new().unwrap();
        let store = dir.path().join("store");
        let project = simple_survey("Padded");
        let path = write_v2(dir.path(), "padded.stalx", &project, &Extras::default());
        set_display(&path, "gridSpacing", "25");
        set_display(
            &path,
            "_pad",
            &"x".repeat(stalx_v2::MAX_DISPLAY_FILE_BYTES as usize - spare),
        );
        let state = open_with_store(&path, &store);
        let keys = DisplayKeys::for_project(project.id.as_deref(), Some(&path));
        assert_eq!(state.get_display_setting("_pad").unwrap(), None);
        state.save_display_setting("showGrid", "true").unwrap();
        let stored = state.display_store.load(&keys).unwrap();
        assert_eq!(stored["gridSpacing"], "25");
        assert_eq!(stored["showGrid"], "true");
        assert!(!stored.contains_key("_pad"));
    }
}

#[test]
fn both_display_update_paths_refuse_oversize_changes_before_mutating_memory() {
    let dir = TempDir::new().unwrap();
    let store = dir.path().join("store");
    let path = write_v2(
        dir.path(),
        "size.stalx",
        &simple_survey("Size"),
        &Extras::default(),
    );
    let state = open_with_store(&path, &store);
    state.save_display_setting("gridSpacing", "25").unwrap();
    let before = state.load_display_settings().unwrap();
    let seq = state.with_file(|f| f.display_seq);
    let huge = "\n".repeat(stalx_v2::MAX_DISPLAY_FILE_BYTES as usize / 2 - 16);
    assert!(state.save_display_setting("hiddenSections", &huge).is_err());
    assert!(state
        .save_display_setting_coalesced("hiddenSections", &huge)
        .is_err());
    assert_eq!(state.load_display_settings().unwrap(), before);
    assert_eq!(state.with_file(|f| f.display_seq), seq);
    state.save_display_setting("showGrid", "true").unwrap();
    assert_eq!(read_stored_display(&path, &store)["showGrid"], "true");
}

#[test]
fn an_in_place_download_retries_a_failed_display_seed_on_save() {
    check_in_place_download_with_blocked_store(false);
}

#[test]
fn an_in_place_download_keeps_the_view_after_closing_without_saving() {
    check_in_place_download_with_blocked_store(true);
}

fn check_in_place_download_with_blocked_store(reopen: bool) {
    use super::speleodb_cache::{InheritedUndo, OpenProjectToken};
    use super::stalx_fixtures::{extras_for, fixture_link, set_display};

    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let store = dir.path().join("store");
    std::fs::write(&store, "blocked").unwrap();
    let link = fixture_link("https://example.invalid", false);
    let outgoing = simple_survey("Outgoing");
    let incoming = simple_survey("Incoming");
    assert_ne!(outgoing.id, incoming.id);
    let path = write_v2(
        dir.path(),
        "managed.stalx",
        &outgoing,
        &extras_for(Some(&link)),
    );
    set_display(&path, "gridSpacing", "25");
    let state = open_with_store(&path, &store);
    let source = write_v2(dir.path(), "download.stalx", &incoming, &Extras::default());
    set_display(&source, "showGrid", "true");
    let prepared = state
        .prepare_download(
            &source,
            link,
            InheritedUndo::Drop,
            &DecodeOptions::default(),
        )
        .unwrap();
    let consent = OpenProjectToken {
        generation: state.speleodb_session_generation(),
        revision: state.current_revision(),
        dirty_seq: state.with_file(|file| file.dirty_seq),
    };
    state
        .open_project_download(
            prepared,
            path.clone(),
            consent,
            false,
            crate::core::state::speleodb_cache::ReplaceGuard::capture("test", &path).unwrap(),
        )
        .unwrap();
    assert!(state.with_file(|f| f.display_needs_seed));
    if reopen {
        assert!(state.close_project().success);
    }
    std::fs::remove_file(&store).unwrap();
    if reopen {
        assert!(state.execute(Command::OpenProject { path }).success);
    } else {
        let saved = state.save_project(None);
        assert!(saved.success, "{:?}", saved.error);
    }
    assert!(!state.with_file(|f| f.display_needs_seed));
    let target = DisplayKeys::for_project(incoming.id.as_deref(), None);
    let expected = BTreeMap::from([("gridSpacing".into(), "25".into())]);
    state.with_file(|file| assert_eq!(file.display_settings(), &expected));
    assert_eq!(state.display_store.load(&target), Some(expected));
}

#[cfg(unix)]
#[test]
fn save_as_replaces_a_link_to_legacy_without_upgrading_the_target() {
    let dir = TempDir::new().unwrap();
    let source = write_v2(
        dir.path(),
        "source.stalx",
        &simple_survey("Copy"),
        &Extras::default(),
    );
    let state = open_with_store(&source, &dir.path().join("store"));
    let legacy = dir.path().join("legacy.stalx");
    super::project_save_tests::write_legacy_unchanged(&legacy);
    let original = std::fs::read(&legacy).unwrap();
    let copy = dir.path().join("copy.stalx");
    std::os::unix::fs::symlink(&legacy, &copy).unwrap();

    let saved = state.save_project(Some(copy.clone()));
    assert!(saved.success, "{:?}", saved.error);
    assert!(!copy.is_symlink());
    assert_eq!(
        stalx_v2::probe_path(&copy).unwrap().project.unwrap().name,
        "Copy"
    );
    assert_eq!(std::fs::read(&legacy).unwrap(), original);
    let prefix = super::project_io::upgrade_backup_prefix(&copy);
    if let Some(backups) = super::project_io::upgrade_backup_dir() {
        if let Ok(mut entries) = std::fs::read_dir(backups) {
            assert!(!entries.any(|entry| entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(&prefix)));
        }
    }
}
