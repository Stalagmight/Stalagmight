//! What a save carries from the project's file into the one that replaces it,
//! and what it does when it cannot: refuse, and leave the file as it is.
//!
//! All data is synthetic: projects built in memory and saved by this build, then
//! altered through a bare connection. No fixture is read or written.

use std::path::{Path, PathBuf};

use tempfile::TempDir;

use super::AppState;
use crate::core::loading::SAVE_WOULD_LOSE_DATA_CODE;
use crate::core::{Command, CommandResult};
use crate::models::{Project, SectionData, ShotData, SpeleoLink};
use crate::persistence::{inject_into_next_staging, Database, ResolvedWarning};

fn link() -> SpeleoLink {
    SpeleoLink {
        endpoint: "https://example.com".to_string(),
        project_id: "11111111-1111-1111-1111-111111111111".to_string(),
        project_name: "Linked".to_string(),
        base_commit_sha: Some("abc123".to_string()),
        has_unpushed_edits: true,
        last_edit_at: None,
        last_verify_at: None,
        undo_mode: None,
    }
}

/// A saved project `cave.stalx` with an ignored warning and a SpeleoDB link: the
/// two things only the file holds.
fn linked_file(dir: &TempDir) -> PathBuf {
    let path = dir.path().join("cave.stalx");
    let mut project = Project::new("Cave".to_string(), None);
    project.add_section(SectionData {
        color: "#336699".to_string(),
        shots: vec![
            ShotData {
                length: 0.1,
                ..ShotData::default()
            },
            ShotData::default(),
        ],
        ..SectionData::default()
    });
    project.ensure_shot_uuids();
    let mut db = Database::open(&path).unwrap();
    db.save_project(&project).unwrap();
    db.save_speleo_link(Some(&link())).unwrap();
    let section = &project.sections[0];
    db.save_resolved_warnings_bulk(&[ResolvedWarning {
        section_id: section.id,
        shot_id: section.shots[0].id,
        warning_code: "SHORT_SHOT".to_string(),
        resolved_at: chrono::Utc::now(),
        resolved_comment: None,
        shot_uuid: section.shots[0].uuid.clone(),
    }])
    .unwrap();
    path
}

/// A session with `path` open and editable.
fn open(path: &Path) -> AppState {
    let state = AppState::new().unwrap();
    let opened = state.open_project(path.to_path_buf());
    assert!(opened.success, "{:?}", opened.error);
    state.set_edit_enabled(true);
    state
}

fn alter(path: &Path, sql: &str) {
    rusqlite::Connection::open(path)
        .unwrap()
        .execute_batch(sql)
        .unwrap();
}

fn names_in(dir: &TempDir) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

fn assert_refused(result: &CommandResult, reason: &str) {
    assert!(!result.success, "the save must be refused");
    let error = result.error.as_deref().unwrap_or_default();
    assert!(error.starts_with(SAVE_WOULD_LOSE_DATA_CODE), "{error}");
    assert!(error.contains(reason), "{error}");
}

/// The link and the one ignored warning, as the file at `path` holds them. An
/// open and an edit stamp the link's other columns.
fn assert_still_carried(path: &Path) {
    let db = Database::open_existing(path).unwrap();
    let carried = db.load_speleo_link().unwrap().unwrap();
    assert_eq!(carried.project_id, link().project_id);
    assert_eq!(carried.base_commit_sha, link().base_commit_sha);
    assert!(carried.has_unpushed_edits);
    assert_eq!(db.load_resolved_warnings().unwrap().len(), 1);
}

/// "Cannot tell whether it is linked" is not "it is not linked": treating it so
/// would disconnect the project from SpeleoDB in a save reported as successful.
#[test]
fn a_save_that_cannot_read_the_link_is_refused() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    alter(
        &path,
        "ALTER TABLE speleo_link RENAME COLUMN endpoint TO server",
    );
    let before = std::fs::read(&path).unwrap();

    for destination in [None, Some(dir.path().join("copy.stalx"))] {
        assert_refused(&state.save_project(destination), "linked to SpeleoDB");
    }

    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(names_in(&dir), ["cave.stalx"]);
}

/// The new file is the only place the link and the ignored warnings will be, so
/// a save that cannot write either has failed, however much of it succeeded.
#[test]
fn a_save_that_cannot_write_the_link_or_the_ignores_fails() {
    let _config = crate::test_helpers::isolated_config();
    for table in ["speleo_link", "resolved_warnings"] {
        let dir = TempDir::new().unwrap();
        let path = linked_file(&dir);
        let state = open(&path);
        let before = std::fs::read(&path).unwrap();
        inject_into_next_staging(&format!(
            "CREATE TRIGGER fault BEFORE INSERT ON {table} \
             BEGIN SELECT RAISE(FAIL, 'injected'); END;"
        ));

        let result = state.save_project(None);

        assert!(!result.success, "{table}");
        assert!(
            result
                .error
                .as_deref()
                .is_some_and(|e| e.contains("injected")),
            "{table}: {:?}",
            result.error
        );
        assert_eq!(std::fs::read(&path).unwrap(), before, "{table}");
        assert_eq!(names_in(&dir), ["cave.stalx"], "{table}: no temp file left");

        // Nothing about the session was lost either: the next save goes through.
        assert!(state.save_project(None).success, "{table}");
        assert_still_carried(&path);
    }
}

/// The rows that tell inherited undo entries from the user's own cannot be
/// written: the survey is saved with no history rather than an unmarked one, and
/// the session forgets it too, or the next save would write it back.
#[test]
fn a_save_that_cannot_write_the_undo_markers_drops_the_history() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    {
        let db = Database::open_existing(&path).unwrap();
        db.save_speleo_undo_watermark(Some("2026-08-01T00:00:00+00:00"))
            .unwrap();
    }
    let state = open(&path);
    assert!(rename_section(&state, "Edited").success);
    inject_into_next_staging(
        "CREATE TRIGGER fault BEFORE INSERT ON speleo_undo_watermark \
         BEGIN SELECT RAISE(FAIL, 'injected'); END;",
    );

    let result = state.save_project(None);

    assert!(result.success, "{:?}", result.error);
    assert!(result
        .warnings
        .iter()
        .any(|warning| warning.code == "UNDO_HISTORY_DROPPED"));
    assert!(!state.undo_stack.lock().unwrap().can_undo());
    assert_still_carried(&path);
    let db = Database::open_existing(&path).unwrap();
    assert!(db.load_undo_stack_with_timestamps().unwrap().is_empty());
    assert_eq!(db.load_speleo_undo_watermark().unwrap(), None);
    assert_eq!(
        db.load_project().unwrap().sections[0].name.as_deref(),
        Some("Edited")
    );
}

fn rename_section(state: &AppState, name: &str) -> CommandResult {
    let section_id = state.get_project_state().unwrap().sections[0].id;
    state.execute(Command::UpdateSectionMetadata {
        section_id,
        updates: crate::models::SectionUpdates {
            name: Some(Some(name.to_string())),
            ..Default::default()
        },
    })
}

/// A save whose reopen failed leaves the session without a connection. The next
/// one belongs in the same file, with everything that file holds, not in a new
/// `cave_1.stalx` beside it.
#[test]
fn a_save_without_a_connection_goes_to_the_projects_own_file() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    assert!(rename_section(&state, "Edited").success);
    *state.database.lock().unwrap() = None;

    let result = state.save_project(None);

    assert!(result.success, "{:?}", result.error);
    assert_eq!(
        result.saved_path.as_deref(),
        Some(path.display().to_string().as_str())
    );
    assert_eq!(names_in(&dir), ["cave.stalx"], "no fork");
    assert_still_carried(&path);
    let saved = Database::open_existing(&path)
        .unwrap()
        .load_project()
        .unwrap();
    assert_eq!(saved.sections[0].name.as_deref(), Some("Edited"));
}

/// The file may have been replaced while nothing was connected to it. Saving
/// over it would destroy what is there now, and carry a stranger's link.
#[test]
fn a_save_without_a_connection_never_replaces_a_file_it_cannot_vouch_for() {
    let _config = crate::test_helpers::isolated_config();
    let another = |path: &Path| {
        std::fs::remove_file(path).unwrap();
        Database::open(path)
            .unwrap()
            .save_project(&Project::new("Another".to_string(), None))
            .unwrap();
    };
    let json = |path: &Path| {
        std::fs::write(path, br#"{"format":"stalx","version":2,"solver":1}"#).unwrap();
    };
    let garbage = |path: &Path| std::fs::write(path, b"no project at all").unwrap();
    let cases: [(&dyn Fn(&Path), &str); 3] = [
        (&another, "a different project"),
        (&json, "newer version of Stalagmight"),
        (&garbage, "could not be opened again"),
    ];
    for (replace, reason) in cases {
        let dir = TempDir::new().unwrap();
        let path = linked_file(&dir);
        let state = open(&path);
        *state.database.lock().unwrap() = None;
        replace(&path);
        let before = std::fs::read(&path).unwrap();

        assert_refused(&state.save_project(None), reason);
        assert_refused(&state.save_project(Some(path.clone())), reason);
        assert_eq!(std::fs::read(&path).unwrap(), before, "{reason}");
        assert_eq!(names_in(&dir), ["cave.stalx"], "{reason}");

        // The edits are not trapped: a copy elsewhere is always possible.
        let rescue = dir.path().join("rescue.stalx");
        let saved = state.save_project(Some(rescue.clone()));
        assert!(saved.success, "{reason}: {:?}", saved.error);
        let project = Database::open_existing(&rescue)
            .unwrap()
            .load_project()
            .unwrap();
        assert_eq!(project.name, "Cave");
        assert_eq!(std::fs::read(&path).unwrap(), before, "{reason}");
    }
}

/// A project whose file is simply gone has nothing left to carry: it is written
/// again where it was.
#[test]
fn a_save_after_the_file_was_deleted_writes_it_again() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    *state.database.lock().unwrap() = None;
    std::fs::remove_file(&path).unwrap();

    assert!(state.save_project(None).success);
    assert_eq!(names_in(&dir), ["cave.stalx"]);
}

/// Another build added a table without raising the schema version. The file opens
/// and can be edited, but a save would rebuild it without that table.
#[test]
fn a_file_with_tables_this_build_does_not_know_is_not_saved_over() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("cave.stalx");
    let mut project = Project::new("Cave".to_string(), None);
    project.add_section(SectionData::default());
    Database::open(&path)
        .unwrap()
        .save_project(&project)
        .unwrap();
    alter(
        &path,
        "CREATE TABLE cave_sections (id INTEGER PRIMARY KEY, name TEXT);
         INSERT INTO cave_sections VALUES (1, 'not ours');
         CREATE TABLE \"line\u{202E}\n2\" (id INTEGER);",
    );
    let before = std::fs::read(&path).unwrap();
    let state = open(&path);
    assert!(rename_section(&state, "Edited").success);

    let implicit = state.save_project(None);
    assert_refused(&implicit, "cave_sections");
    let error = implicit.error.unwrap();
    assert!(error.contains("Save As"), "{error}");
    assert!(
        !error.contains('\u{202E}') && !error.contains('\n'),
        "the file's own text is shown sanitized: {error:?}"
    );
    assert_refused(&state.save_project(Some(path.clone())), "cave_sections");
    assert_eq!(std::fs::read(&path).unwrap(), before);

    let copy = dir.path().join("copy.stalx");
    assert!(state.save_project(Some(copy.clone())).success);
    assert_eq!(std::fs::read(&path).unwrap(), before, "the original stays");
    assert!(Database::open_existing(&copy)
        .unwrap()
        .unknown_tables()
        .unwrap()
        .is_empty());
    // The session moved to the copy, which holds nothing unknown.
    assert!(state.save_project(None).success);
}

/// A merge writes its output through the same staging as a save.
#[test]
fn a_merge_that_cannot_be_written_leaves_nothing_behind() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let source = linked_file(&dir);
    let second = dir.path().join("second.stalx");
    let mut project = Project::new("Second".to_string(), None);
    project.add_section(SectionData::default());
    Database::open(&second)
        .unwrap()
        .save_project(&project)
        .unwrap();
    let output = dir.path().join("merged.stalx");
    let state = AppState::new().unwrap();
    let merge = || {
        state.merge_projects(
            vec![source.clone(), second.clone()],
            output.clone(),
            "Merged".to_string(),
            false,
        )
    };

    inject_into_next_staging(
        "CREATE TRIGGER fault BEFORE INSERT ON shots BEGIN SELECT RAISE(FAIL, 'injected'); END;",
    );
    let failed = merge();
    assert!(
        failed
            .error
            .as_deref()
            .is_some_and(|e| e.contains("injected")),
        "{:?}",
        failed.error
    );
    assert_eq!(names_in(&dir), ["cave.stalx", "second.stalx"]);

    let merged = merge();
    assert!(merged.success, "{:?}", merged.error);
    let project = Database::open_existing(&output)
        .unwrap()
        .load_project()
        .unwrap();
    assert_eq!(project.sections.len(), 2);
}
