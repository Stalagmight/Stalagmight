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

    assert_refused(&state.save_project(None), "linked to SpeleoDB");
    let _root = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let slot = super::speleodb_local_state::cache_path_in(dir.path(), &link().project_id);
    std::fs::create_dir(slot.parent().unwrap()).unwrap();
    assert_refused(
        &state.save_project(Some(slot.clone())),
        "linked to SpeleoDB",
    );
    #[cfg(unix)]
    {
        let other = TempDir::new().unwrap();
        let alias = other.path().join("link");
        std::os::unix::fs::symlink(slot.parent().unwrap(), &alias).unwrap();
        assert_refused(
            &state.save_project(Some(alias.join(slot.file_name().unwrap()))),
            "linked to SpeleoDB",
        );
    }
    assert!(!slot.exists());
    let copy = dir.path().join("copy.stalx");
    let saved = state.save_project(Some(copy.clone()));
    assert_detached(&saved, &copy);
    assert_eq!(state.open_project_path().as_ref(), Some(&path));
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

fn assert_detached(saved: &CommandResult, copy: &Path) {
    assert!(saved.success, "{:?}", saved.error);
    assert!(saved.saved_path.is_none());
    assert_eq!(saved.unlinked_copy_path.as_deref(), copy.to_str());
    assert!(saved.warnings.iter().any(|w| w.code == "DETACHED_COPY"));
    assert!(Database::open_existing(copy)
        .unwrap()
        .load_speleo_link()
        .unwrap()
        .is_none());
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
        assert_detached(&saved, &rescue);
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
fn a_local_save_after_the_file_was_deleted_writes_it_again() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    alter(&path, "DELETE FROM speleo_link");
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
    let saved = state.save_project(Some(copy.clone()));
    assert!(saved.success);
    let warning = saved
        .warnings
        .iter()
        .find(|w| w.code == "UNKNOWN_TABLES_DROPPED")
        .unwrap();
    assert!(warning.message.contains("cave_sections"));
    assert!(!warning.message.contains(['\u{202e}', '\n']));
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
    #[cfg(unix)]
    assert_eq!(mode(&output), fresh_mode(&dir));
}

#[cfg(unix)]
fn replace_with_json(path: &Path) {
    let other = path.with_extension("other");
    std::fs::write(&other, br#"{"format":"stalx","version":2}"#).unwrap();
    std::fs::rename(other, path).unwrap();
}

#[cfg(unix)]
#[test]
fn a_live_connection_cannot_authorize_overwriting_an_atomic_replacement() {
    let _config = crate::test_helpers::isolated_config();
    for during_save in [false, true] {
        let dir = TempDir::new().unwrap();
        let path = linked_file(&dir);
        let state = open(&path);
        assert!(state.database.lock().unwrap().is_some());
        if during_save {
            super::project_io::before_replace::inject(replace_with_json);
        } else {
            replace_with_json(&path);
        }
        assert_refused(&state.save_project(None), "newer version");
        assert_eq!(
            std::fs::read(&path).unwrap(),
            br#"{"format":"stalx","version":2}"#
        );
        assert_eq!(names_in(&dir), ["cave.stalx"]);
        assert_can_save_copy_with_ignores(&state, &dir);
    }
}

fn assert_can_save_copy_with_ignores(state: &AppState, dir: &TempDir) {
    assert!(state.database.lock().unwrap().is_some());
    let copy = dir.path().join("rescue.stalx");
    let result = state.save_project(Some(copy.clone()));
    assert!(result.success, "{:?}", result.error);
    assert_eq!(result.unlinked_copy_path.as_deref(), copy.to_str());
    let db = Database::open_existing(&copy).unwrap();
    assert_eq!(db.load_resolved_warnings().unwrap().len(), 1);
    assert!(db.load_speleo_link().unwrap().is_none());
}

#[test]
fn live_saves_recheck_version_identity_and_tables_after_staging() {
    let _config = crate::test_helpers::isolated_config();
    let cases: [(fn(&Path), &str); 3] = [
        (
            |path| alter(path, "PRAGMA user_version=19"),
            "newer version",
        ),
        (
            |path| alter(path, "UPDATE project SET created_at='2000-01-01T00:00:00Z'"),
            "different project",
        ),
        (
            |path| alter(path, "CREATE TABLE future (data TEXT)"),
            "future",
        ),
    ];
    for (change, reason) in cases {
        for during_save in [false, true] {
            let dir = TempDir::new().unwrap();
            let path = linked_file(&dir);
            let state = open(&path);
            assert!(state.database.lock().unwrap().is_some());
            if during_save {
                super::project_io::before_replace::inject(change);
            } else {
                change(&path);
            }
            let before = std::fs::read(&path).unwrap();
            assert_refused(&state.save_project(None), reason);
            if during_save {
                assert!(state.database.lock().unwrap().is_some());
                assert_refused(&state.save_project(None), reason);
            } else {
                assert_eq!(std::fs::read(&path).unwrap(), before);
            }
            assert_eq!(names_in(&dir), ["cave.stalx"]);
            assert_can_save_copy_with_ignores(&state, &dir);
        }
    }
}

#[test]
fn reconnect_checks_identity_before_any_history_migration() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    *state.database.lock().unwrap() = None;
    std::fs::remove_file(&path).unwrap();
    let mut db = Database::open(&path).unwrap();
    db.save_project(&Project::new("Other".to_owned(), None))
        .unwrap();
    db.save_undo_stack_with_timestamps(vec![("{}".to_owned(), "{}".to_owned(), None)])
        .unwrap();
    drop(db);
    alter(
        &path,
        "PRAGMA user_version=16; UPDATE project SET created_at='2000-01-01T00:00:00Z'",
    );
    let before = std::fs::read(&path).unwrap();
    assert_refused(&state.save_project(None), "different project");
    let rescue = dir.path().join("rescue.stalx");
    assert_detached(&state.save_project(Some(rescue.clone())), &rescue);
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(
        Database::open_for_metadata(&path)
            .unwrap()
            .load_undo_stack_with_timestamps()
            .unwrap()
            .len(),
        1
    );
}

#[cfg(unix)]
#[test]
fn a_metadata_error_does_not_authorize_recreation() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    *state.database.lock().unwrap() = None;
    std::fs::remove_file(&path).unwrap();
    std::os::unix::fs::symlink(&path, &path).unwrap();
    assert_refused(&state.save_project(None), "could not be opened");
    assert!(path.is_symlink());
    let copy = dir.path().join("rescue.stalx");
    assert_detached(&state.save_project(Some(copy.clone())), &copy);
}

#[test]
fn failed_dirty_bit_update_keeps_the_edit_pending_until_save() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    alter(&path, "UPDATE speleo_link SET has_unpushed_edits = 0");
    let state = open(&path);
    alter(
        &path,
        "CREATE TRIGGER fault BEFORE UPDATE OF has_unpushed_edits ON speleo_link
         BEGIN SELECT RAISE(FAIL, 'dirty bit refused'); END;",
    );
    assert!(rename_section(&state, "Edited").success);
    alter(&path, "DROP TRIGGER fault");
    let edited_at = state.disconnected_edit_at().unwrap();
    assert!(state.disconnected_forward_edit());
    assert_pending_edit(&state, &edited_at);
    let read_link = || {
        Database::open_for_metadata(&path)
            .unwrap()
            .load_speleo_link()
            .unwrap()
            .unwrap()
    };
    assert!(!read_link().has_unpushed_edits);
    let saved = state.save_project(None);
    assert!(saved.success, "{:?}", saved.error);
    assert!(state.disconnected_edit_at().is_none());
    let link = read_link();
    assert!(link.has_unpushed_edits);
    assert_eq!(link.last_edit_at, Some(edited_at));
}

#[test]
fn disconnected_edits_rearm_protection_and_restore_settings_even_after_a_failed_stage() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    {
        let db = Database::open_existing(&path).unwrap();
        db.save_speleo_link(Some(&SpeleoLink {
            has_unpushed_edits: false,
            ..link()
        }))
        .unwrap();
        db.save_speleo_undo_chain(Some("ancestry")).unwrap();
        db.save_display_setting("showGrid", "true").unwrap();
        db.save_display_setting("gridSpacing", "20").unwrap();
    }
    let state = open(&path);
    *state.database.lock().unwrap() = None;
    assert!(rename_section(&state, "Edited offline").success);
    let edited_at = state.disconnected_edit_at().unwrap();
    assert_pending_edit(&state, &edited_at);
    state.save_display_setting("showGrid", "false").unwrap();
    assert!(state.guard_local_edits(&link().project_id, &path).is_err());
    assert!(
        !state
            .local_copy_state("another-project", &path)
            .unwrap()
            .has_unpushed_edits
    );
    inject_into_next_staging(
        "CREATE TRIGGER fault BEFORE INSERT ON shots BEGIN SELECT RAISE(FAIL, 'injected'); END;",
    );
    assert!(!state.save_project(None).success);
    assert!(state.database.lock().unwrap().is_some());
    assert_pending_edit(&state, &edited_at);
    assert_eq!(
        state.get_display_setting("showGrid").unwrap().as_deref(),
        Some("false")
    );
    let saved = state.save_project(None);
    assert!(saved.success, "{:?}", saved.error);
    assert!(state.display_settings_cache.lock().unwrap().is_empty());
    assert!(state.disconnected_edit_at().is_none());
    let db = Database::open_existing(&path).unwrap();
    let saved_link = db.load_speleo_link().unwrap().unwrap();
    assert!(saved_link.has_unpushed_edits);
    assert_eq!(saved_link.last_edit_at, Some(edited_at));
    assert_eq!(db.load_speleo_undo_chain().unwrap(), None);
    assert_eq!(
        db.get_display_setting("showGrid").unwrap().as_deref(),
        Some("false")
    );
    assert_eq!(
        db.get_display_setting("gridSpacing").unwrap().as_deref(),
        Some("20")
    );
    assert!(matches!(
        state.guard_local_edits(&saved_link.project_id, &path),
        Err(crate::speleodb::SpeleoDbError::WouldDiscardLocalEdits { .. })
    ));
}

#[test]
fn mixed_case_link_and_ignore_tables_keep_their_rows() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    alter(
        &path,
        "ALTER TABLE resolved_warnings RENAME TO temp_ignores;
        ALTER TABLE temp_ignores RENAME TO Resolved_Warnings;
        ALTER TABLE speleo_link RENAME TO temp_link;
        ALTER TABLE temp_link RENAME TO Speleo_Link;
        UPDATE Resolved_Warnings SET resolved_comment='reviewed';
        UPDATE Speleo_Link SET undo_mode='disabled', last_edit_at='2025-01-01T12:00:00Z';
        ALTER TABLE Resolved_Warnings RENAME COLUMN resolved_comment TO RESOLVED_COMMENT;
        ALTER TABLE Resolved_Warnings RENAME COLUMN shot_uuid TO SHOT_UUID;
        ALTER TABLE Resolved_Warnings RENAME COLUMN warning_code TO WARNING_CODE;
        ALTER TABLE Speleo_Link RENAME COLUMN last_edit_at TO LAST_EDIT_AT;
        ALTER TABLE Speleo_Link RENAME COLUMN undo_mode TO UNDO_MODE;",
    );
    let state = open(&path);
    let check = || {
        assert_still_carried(&path);
        let db = Database::open_for_metadata(&path).unwrap();
        let link = db.load_speleo_link().unwrap().unwrap();
        assert_eq!(link.undo_mode, Some(crate::models::UndoMode::Disabled));
        assert_eq!(link.last_edit_at.as_deref(), Some("2025-01-01T12:00:00Z"));
        let warnings = db
            .load_resolved_warnings_for_save(chrono::Utc::now())
            .unwrap();
        assert_eq!(warnings[0].resolved_comment.as_deref(), Some("reviewed"));
        assert!(warnings[0].shot_uuid.is_some());
        warnings[0].shot_uuid.clone()
    };
    let uuid = check();
    let saved = state.save_project(None);
    assert!(saved.success, "{:?}", saved.error);
    assert_eq!(check(), uuid);
}

#[test]
fn a_server_name_fold_keeps_ignored_warnings() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    state.speleodb_fold_local_name(
        "Authoritative",
        &link().project_id,
        state.speleodb_session_generation(),
    );
    let db = Database::open_existing(&path).unwrap();
    assert_eq!(db.load_project().unwrap().name, "Authoritative");
    assert_eq!(
        db.load_speleo_link().unwrap().unwrap().project_name,
        "Authoritative"
    );
    assert_still_carried(&path);
}

#[test]
fn only_successful_saves_sweep_old_staging_files_and_probes() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let state = open(&linked_file(&dir));
    let old = dir.path().join(".stalagmight-Ab0Xy9.tmp");
    let backup = dir.path().join(".stalagmight-backup-XXXXXX.tmp");
    let active_backup = dir.path().join(".stalagmight-backup-fresh0.tmp");
    let other_backup = dir.path().join(".stalagmight-backup-abc.de.tmp");
    std::fs::write(&active_backup, "in use").unwrap();
    let fresh = dir.path().join(".stalagmight-fresh0.tmp");
    let legacy = dir.path().join(".stalagmight-cave.stalx.tmp");
    let folder = dir.path().join(".stalagmight-folder.tmp");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(&fresh, "in use").unwrap();
    let stale = std::time::SystemTime::now() - std::time::Duration::from_secs(7201);
    let invalid = dir.path().join(".stalagmight-abc.de.tmp");
    let probe = dir.path().join(".stalagmight-probe-Ab0Xy9");
    let archive = dir.path().join(".stalagmight-probe-archive");
    let mixed = dir.path().join(".stalagmight-probe-Ab0Xy8");
    let invalid_probe = dir.path().join(".stalagmight-probe-tooLong");
    let current = dir.path().join(".stalagmight-probe-fresh0");
    let parked = dir.path().join(".stalagmight-sidecars-Ab0Xy9");
    let recovery = dir.path().join(".stalagmight-probe-repair");
    std::fs::create_dir(&current).unwrap();
    std::fs::create_dir_all(recovery.join("sidecars")).unwrap();
    for path in [&probe, &parked, &recovery, &archive, &mixed, &invalid_probe] {
        std::fs::create_dir_all(path).unwrap();
        std::fs::write(path.join("cave.stalx"), "copy").unwrap();
        std::fs::write(path.join("cave.stalx-wal"), "journal").unwrap();
        if path == &mixed {
            std::fs::write(path.join("notes.txt"), "keep").unwrap();
        }
        let mut options = std::fs::File::options();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt as _;
            options.custom_flags(0x0200_0000).access_mode(0x100);
        }
        options
            .read(true)
            .open(path)
            .unwrap()
            .set_modified(stale)
            .unwrap();
    }
    for path in [&old, &legacy, &invalid, &backup, &other_backup] {
        std::fs::File::create(path)
            .unwrap()
            .set_modified(stale)
            .unwrap();
    }
    #[cfg(unix)]
    let alias = dir.path().join(".stalagmight-link00.tmp");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&legacy, &alias).unwrap();

    inject_into_next_staging(
        "CREATE TRIGGER fault BEFORE INSERT ON project BEGIN SELECT RAISE(FAIL, 'refused'); END;",
    );
    assert!(!state.save_project(None).success);
    assert!(old.exists());
    assert!(backup.exists());
    assert!(probe.exists());
    assert!(state.save_project(None).success);
    assert!(!old.exists());
    assert!(!backup.exists());
    assert!(active_backup.exists());
    assert!(other_backup.exists());
    assert!(!probe.exists());
    assert!(current.is_dir());
    assert!(parked.join("cave.stalx").exists());
    assert!(archive.join("cave.stalx").exists());
    assert!(mixed.join("notes.txt").exists());
    assert!(mixed.join("cave.stalx").exists());
    assert!(invalid_probe.join("cave.stalx").exists());
    assert!(recovery.join("cave.stalx").exists());
    assert!(recovery.join("sidecars").is_dir());
    assert!(invalid.exists());
    assert_eq!(std::fs::read_to_string(fresh).unwrap(), "in use");
    assert!(legacy.exists());
    assert!(folder.is_dir());
    #[cfg(unix)]
    assert!(alias.is_symlink());
}

#[cfg(unix)]
#[test]
fn a_dangling_legacy_temp_symlink_is_neither_followed_nor_deleted() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    let legacy = path.with_extension("stalx.tmp");
    let target = dir.path().join("missing");
    std::os::unix::fs::symlink(&target, &legacy).unwrap();
    assert!(state.save_project(None).success);
    assert_eq!(std::fs::read_link(&legacy).unwrap(), target);
    assert!(!target.exists());
    assert_still_carried(&path);
}

#[test]
fn detached_copy_parks_sidecars_and_restores_them_if_rename_fails() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    let dest = dir.path().join("copy.stalx");
    let sidecars =
        ["-journal", "-wal", "-shm"].map(|s| super::speleodb_sidecars::sidecar_path(&dest, s));
    for sidecar in &sidecars {
        std::fs::write(sidecar, b"stale").unwrap();
    }
    std::fs::create_dir(&dest).unwrap();
    assert!(!state.save_project(Some(dest.clone())).success);
    for sidecar in &sidecars {
        assert_eq!(std::fs::read(sidecar).unwrap(), b"stale");
    }
    std::fs::remove_dir(&dest).unwrap();
    std::fs::write(&dest, b"old").unwrap();
    assert!(state.save_project(Some(dest.clone())).success);
    assert_eq!(names_in(&dir), ["cave.stalx", "copy.stalx"]);
    assert_eq!(
        Database::open_existing(&dest)
            .unwrap()
            .load_project()
            .unwrap()
            .name,
        "Cave"
    );
}

#[cfg(unix)]
#[test]
fn an_unserializable_path_truncates_history_with_a_save_warning() {
    use std::os::unix::ffi::OsStringExt as _;
    let _config = crate::test_helpers::isolated_config();
    for redo in [false, true] {
        let dir = TempDir::new().unwrap();
        let path = linked_file(&dir);
        let state = open(&path);
        assert!(rename_section(&state, "Older").success);
        {
            let mut stack = state.undo_stack.lock().unwrap();
            stack.push(Command::SaveProject {
                path: Some(std::ffi::OsString::from_vec(vec![0xff]).into()),
            });
            if redo {
                let entry = stack.pop_undo().unwrap();
                stack.push_redo(entry);
            }
        }
        if !redo {
            assert!(rename_section(&state, "Newest").success);
        }
        let saved = state.save_project(None);
        assert!(saved.success, "{:?}", saved.error);
        assert!(saved
            .warnings
            .iter()
            .any(|w| w.code == "UNDO_HISTORY_DROPPED"));
        let db = Database::open_existing(&path).unwrap();
        assert_eq!(db.load_undo_stack_with_timestamps().unwrap().len(), 1);
        assert!(db.load_redo_stack_with_timestamps().unwrap().is_empty());
    }
}

#[test]
fn publish_checks_the_disconnected_file_before_creating_a_server_record() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    *state.database.lock().unwrap() = None;
    let project = state.get_project_state().unwrap();
    assert!(state
        .verify_publish_source(&project)
        .unwrap_err()
        .contains("already linked"));
    state.speleodb_set_open_gate(None);
    assert!(state
        .verify_publish_source(&project)
        .unwrap_err()
        .contains("already linked"));
    alter(&path, "DELETE FROM speleo_link");
    assert!(state.verify_publish_source(&project).is_ok());
    alter(
        &path,
        "ALTER TABLE speleo_link RENAME COLUMN endpoint TO other",
    );
    assert!(state
        .verify_publish_source(&project)
        .unwrap_err()
        .contains("could not be read"));
    alter(
        &path,
        "UPDATE project SET created_at='2000-01-01T00:00:00Z'",
    );
    assert!(state
        .verify_publish_source(&project)
        .unwrap_err()
        .contains("different project"));
    std::fs::remove_file(&path).unwrap();
    assert!(state.verify_publish_source(&project).is_err());
}

#[test]
fn upload_explains_the_save_refusal_without_the_editor_marker() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let path = linked_file(&dir);
    let state = open(&path);
    alter(&path, "CREATE TABLE future_data (n INTEGER)");
    let error = state
        .speleodb_upload(
            "http://localhost/",
            "",
            true,
            &link(),
            None,
            false,
            state.speleodb_session_generation(),
        )
        .err()
        .unwrap();
    assert!(error.message.contains("future_data"), "{}", error.message);
    assert!(!error.message.contains(SAVE_WOULD_LOSE_DATA_CODE));
}

#[test]
fn a_table_listing_error_is_distinct_from_a_link_error_and_allows_rescue() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    // SQLite accepts identifier bytes that cannot be represented in a String.
    alter(
        &path,
        "CREATE TABLE other (x);
        PRAGMA writable_schema=ON;
        UPDATE sqlite_master SET name=CAST(x'FF' AS TEXT), tbl_name=CAST(x'FF' AS TEXT),
            sql='CREATE TABLE ' || CAST(x'FF' AS TEXT) || ' (x)' WHERE name='other';
        PRAGMA writable_schema=RESET;",
    );
    let before = std::fs::read(&path).unwrap();
    let copy = dir.path().join("rescue.stalx");
    let saved = state.save_project(Some(copy.clone()));
    assert_detached(&saved, &copy);
    assert!(
        saved
            .warnings
            .iter()
            .any(|w| w.message.contains("list of tables")),
        "{:?}",
        saved.warnings
    );
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn disconnected_edits_belong_only_to_their_session() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    for transition in ["create", "open", "close"] {
        let state = open(&path);
        *state.database.lock().unwrap() = None;
        assert!(rename_section(&state, "Pending").success);
        assert!(state.disconnected_edit_at().is_some());
        let result = match transition {
            "create" => state.create_project("New".to_owned(), None),
            "open" => state.open_project(path.clone()),
            _ => state.close_project(),
        };
        assert!(result.success, "{:?}", result.error);
        assert!(state.disconnected_edit_at().is_none(), "{transition}");
    }
}

#[test]
fn only_a_deferred_save_can_fill_an_empty_placeholder() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("first.stalx");
    let state = AppState::new().unwrap();
    let mut project = Project::new("First".to_owned(), None);
    project.file_path = Some(path.clone());
    state.set_project_for_tests(project);
    std::fs::write(&path, b"").unwrap();
    assert_refused(&state.save_project(None), "could not be opened");
    state.set_initial_save_deferred_for_tests(true);
    assert!(state.save_project(None).success);
    assert_eq!(
        Database::open_existing(&path)
            .unwrap()
            .load_project()
            .unwrap()
            .name,
        "First"
    );
}

#[cfg(unix)]
fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt as _;
    path.metadata().unwrap().permissions().mode() & 0o777
}

#[cfg(unix)]
fn fresh_mode(dir: &TempDir) -> u32 {
    let path = dir.path().join("reference");
    std::fs::File::create(&path).unwrap();
    mode(&path)
}

#[cfg(unix)]
#[test]
fn save_preserves_sharing_and_save_as_uses_the_directory_defaults() {
    use std::os::unix::fs::PermissionsExt as _;
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    alter(&path, "DELETE FROM speleo_link");
    let state = open(&path);
    for expected in [0o640, 0o664, 0o600, 0o444] {
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(expected)).unwrap();
        let result = state.save_project(None);
        assert!(result.success, "{:?}", result.error);
        assert_eq!(mode(&path), expected | 0o200);
        state.save_display_setting("showGrid", "true").unwrap();
    }
    let copy = dir.path().join("new.stalx");
    assert!(state.save_project(Some(copy.clone())).success);
    assert_eq!(mode(&copy), fresh_mode(&dir));
    let alias = dir.path().join("alias.stalx");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o777)).unwrap();
    std::os::unix::fs::symlink(&path, &alias).unwrap();
    let state = open(&alias);
    assert!(state.save_project(None).success);
    assert!(!alias.is_symlink());
    assert_eq!(mode(&alias), 0o600);
    assert_eq!(mode(&path), 0o777);
}

#[cfg(unix)]
#[test]
fn implicit_save_reports_denied_parent_access_as_a_permission_error() {
    use std::os::unix::fs::PermissionsExt as _;
    struct Restore<'a>(&'a Path, std::fs::Permissions);
    impl Drop for Restore<'_> {
        fn drop(&mut self) {
            std::fs::set_permissions(self.0, self.1.clone()).unwrap();
        }
    }
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    let _restore = Restore(dir.path(), dir.path().metadata().unwrap().permissions());
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o000)).unwrap();
    if path.metadata().is_ok() {
        // Privileged users can traverse a directory despite its mode.
        return;
    }
    assert_eq!(
        path.metadata().unwrap_err().kind(),
        std::io::ErrorKind::PermissionDenied
    );
    let error = state.save_project(None).error.unwrap();
    assert!(error.starts_with("FS_PERMISSION_DENIED:"), "{error}");
    assert!(state.database.lock().unwrap().is_some());
}

#[cfg(unix)]
#[test]
fn save_refusals_do_not_quote_control_characters_or_quotes_from_the_file_name() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("evil\n\"\u{202e}.stalx");
    std::fs::rename(linked_file(&dir), &path).unwrap();
    let state = open(&path);
    replace_with_json(&path);
    let error = state.save_project(None).error.unwrap();
    assert!(error.contains("\"evil.stalx\""), "{error}");
    assert!(!error.contains(['\n', '\u{202e}']), "{error}");
}

#[test]
fn late_warning_and_link_updates_survive_a_refused_save() {
    let _config = crate::test_helpers::isolated_config();
    for comment in [true, false] {
        let dir = TempDir::new().unwrap();
        let path = linked_file(&dir);
        let state = open(&path);
        super::project_io::before_replace::inject(if comment {
            |p| {
                alter(
                    p,
                    "UPDATE resolved_warnings SET resolved_comment='concurrent'",
                );
            }
        } else {
            |p| alter(p, "UPDATE speleo_link SET project_name='concurrent'")
        });
        let result = state.save_project(None);
        assert_refused(&result, "changed while saving");
        if comment {
            assert_refused(&result, "Try saving again");
            assert_refused(&result, "Save As");
        }
        assert!(state.database.lock().unwrap().is_some());
        let db = Database::open_for_metadata(&path).unwrap();
        if comment {
            let rows = db.load_resolved_warnings_verbatim().unwrap();
            assert_eq!(rows[0].resolved_comment.as_deref(), Some("concurrent"));
        } else {
            assert_eq!(
                db.load_speleo_link().unwrap().unwrap().project_name,
                "concurrent"
            );
        }
    }
}

fn assert_pending_edit(state: &AppState, at: &str) {
    let effective = state.speleodb_open_link().unwrap();
    assert!(effective.has_unpushed_edits);
    assert_eq!(effective.last_edit_at.as_deref(), Some(at));
    assert!(state.speleodb_unwound_from().is_none());
    assert!(
        state
            .speleodb_session_snapshot()
            .unwrap()
            .1
            .has_unpushed_edits
    );
    for ids in [None, Some(vec![effective.project_id.clone()])] {
        let listing = state.speleodb_local_project_states(ids);
        let row = &listing[&effective.project_id];
        assert!(row.is_open && row.has_unpushed_edits);
        assert_eq!(row.last_edit_at.as_deref(), Some(at));
    }
}

fn managed_file(dir: &TempDir) -> PathBuf {
    let path = super::speleodb_local_state::cache_path_in(dir.path(), &link().project_id);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::rename(linked_file(dir), &path).unwrap();
    path
}

#[test]
fn missing_disconnected_cache_slot_only_allows_detached_rescue() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let path = managed_file(&dir);
    let state = open(&path);
    *state.database.lock().unwrap() = None;
    std::fs::remove_file(&path).unwrap();
    assert!(rename_section(&state, "Offline").success);
    let at = state.disconnected_edit_at().unwrap();
    assert_refused(&state.save_project(None), "missing");
    assert!(!path.exists());
    let rescue = dir.path().join("detached.stalx");
    assert_detached(&state.save_project(Some(rescue.clone())), &rescue);
    assert_eq!(
        Database::open_existing(&rescue)
            .unwrap()
            .load_project()
            .unwrap()
            .sections[0]
            .name
            .as_deref(),
        Some("Offline")
    );
    assert_eq!(state.disconnected_edit_at().unwrap(), at);
    assert_pending_edit(&state, &at);
    assert!(state.guard_local_edits(&link().project_id, &path).is_err());
    assert!(!path.exists());
}

#[test]
fn an_unlinked_save_as_cannot_take_another_projects_cache_slot() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let dest = managed_file(&dir);
    let before = std::fs::read(&dest).unwrap();
    let source = linked_file(&dir);
    alter(&source, "DELETE FROM speleo_link");
    let state = open(&source);
    assert_refused(&state.save_project(Some(dest.clone())), "reserved");
    assert_eq!(std::fs::read(&dest).unwrap(), before);
    assert_eq!(state.open_project_path().as_ref(), Some(&source));
}

#[test]
fn pending_edit_times_are_ordered_by_instant() {
    let whole = "2026-01-01T00:00:00Z";
    let half = "2026-01-01T00:00:00.500+00:00";
    for (stored, pending, expected) in [
        (whole, half, half),
        (half, whole, half),
        ("2026-01-01T01:00:00+02:00", whole, whole),
        ("invalid", half, half),
    ] {
        let mut current = link();
        current.last_edit_at = Some(stored.to_owned());
        super::speleodb_session::apply_pending_edit(&mut current, pending);
        assert_eq!(current.last_edit_at.as_deref(), Some(expected));
    }
}

#[test]
fn full_upload_refuses_incomplete_history_and_keeps_live_undo() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let path = managed_file(&dir);
    let full = SpeleoLink {
        undo_mode: Some(crate::models::UndoMode::Full),
        ..link()
    };
    Database::open_existing(&path)
        .unwrap()
        .save_speleo_link(Some(&full))
        .unwrap();
    let state = open(&path);
    assert!(rename_section(&state, "Pending").success);
    let count = state.undo_stack.lock().unwrap().len();
    assert!(count > 0);
    inject_into_next_staging(
        "CREATE TRIGGER fault BEFORE INSERT ON undo_stack BEGIN SELECT RAISE(FAIL, 'injected'); END;"
    );
    let (url, seen) = super::tests_support::lock_server(&full.project_id, None);
    let error = state
        .speleodb_upload(
            &url,
            "tok",
            true,
            &full,
            None,
            false,
            state.speleodb_session_generation(),
        )
        .unwrap_err();
    assert!(error.message.contains("undo history"), "{}", error.message);
    assert!(
        error
            .message
            .contains("Reopen the project or retry saving before uploading"),
        "{}",
        error.message
    );
    assert!(seen.lock().unwrap().is_empty());
    assert_eq!(state.undo_stack.lock().unwrap().len(), count);
    assert!(state.speleodb_open_link().unwrap().has_unpushed_edits);
    assert!(state.save_project(None).success);
    assert_eq!(
        Database::open_existing(&path)
            .unwrap()
            .load_undo_stack_with_timestamps()
            .unwrap()
            .len(),
        count
    );
}

#[test]
fn done_checks_for_a_push_after_reconnecting_but_failing_to_save() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let path = managed_file(&dir);
    let (url, seen) = super::speleodb_cached_tests::loopback(|line| {
        if line.contains("/revisions") {
            return (403, r#"{"detail":"unavailable"}"#.to_owned());
        }
        (
            200,
            super::tests_support::sdk_fixture(
                r#"{"id":"11111111-1111-1111-1111-111111111111","name":"Remote","permission":"READ_AND_WRITE","active_mutex":{"user":"editor@example.com"}}"#,
            ),
        )
    });
    let clean = SpeleoLink {
        endpoint: url.clone(),
        has_unpushed_edits: false,
        ..link()
    };
    Database::open_existing(&path)
        .unwrap()
        .save_speleo_link(Some(&clean))
        .unwrap();
    let state = AppState::new().unwrap();
    super::speleodb_cached_tests::sign_in(&state, &url, "editor@example.com");
    state.config.lock().unwrap().speleodb.insecure_http = true;
    assert!(state.open_project(path.clone()).success);
    state.set_edit_enabled(true);
    *state.database.lock().unwrap() = None;
    assert!(rename_section(&state, "Offline").success);
    let at = state.disconnected_edit_at().unwrap();
    assert_pending_edit(&state, &at);
    inject_into_next_staging(
        "CREATE TRIGGER fault BEFORE INSERT ON shots BEGIN SELECT RAISE(FAIL, 'injected'); END;",
    );
    assert!(!state.save_project(None).success);
    assert_pending_edit(&state, &at);
    assert!(
        !Database::open_for_metadata(&path)
            .unwrap()
            .load_speleo_link()
            .unwrap()
            .unwrap()
            .has_unpushed_edits
    );
    let result = state.speleodb_done(None);
    let requests = seen.lock().unwrap();
    assert!(
        requests.iter().any(|r| r.contains("/revisions")),
        "{requests:?} {result:?}"
    );
    assert!(!requests.iter().any(|r| r.contains("/release")));
    assert!(state.edit_enabled());
}

#[test]
fn retry_after_failed_reconnection_cannot_detach_pending_edits_in_place() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let path = managed_file(&dir);
    let state = open(&path);
    *state.database.lock().unwrap() = None;
    assert!(rename_section(&state, "Offline").success);
    let at = state.disconnected_edit_at().unwrap();
    inject_into_next_staging(
        "CREATE TRIGGER fault BEFORE INSERT ON shots BEGIN SELECT RAISE(FAIL, 'injected'); END;",
    );
    assert!(!state.save_project(None).success);
    assert!(state.database.lock().unwrap().is_some());
    alter(&path, "DELETE FROM speleo_link");
    let before = std::fs::read(&path).unwrap();
    assert_refused(&state.save_project(None), "link changed");
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_pending_edit(&state, &at);
    assert!(state.guard_local_edits(&link().project_id, &path).is_err());
    let rescue = dir.path().join("detached.stalx");
    assert_detached(&state.save_project(Some(rescue.clone())), &rescue);
    assert_pending_edit(&state, &at);
}

#[cfg(unix)]
#[test]
fn failed_install_reports_a_genuinely_lost_database_handle() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let source = linked_file(&dir);
    alter(&source, "DELETE FROM speleo_link");
    let state = open(&source);
    replace_with_json(&source);
    let dest = dir.path().join("directory.stalx");
    std::fs::create_dir(&dest).unwrap();
    let failed = state.save_project(Some(dest));
    assert!(!failed.success);
    assert!(state.database.lock().unwrap().is_none());
    assert!(failed
        .warnings
        .iter()
        .any(|w| w.code == "DATABASE_NOT_REOPENED"));
}

#[test]
fn disconnected_history_steps_preserve_unwind_and_require_push_confirmation() {
    let _config = crate::test_helpers::isolated_config();
    for redo in [false, true] {
        let dir = TempDir::new().unwrap();
        let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
        let path = managed_file(&dir);
        let state = open(&path);
        assert!(rename_section(&state, "History").success);
        state.speleodb_set_unwound_from(Some("older"));
        *state.database.lock().unwrap() = None;
        alter(
            &path,
            "UPDATE speleo_link SET has_unpushed_edits=0, last_edit_at=NULL",
        );
        assert!(state.undo().success);
        if redo {
            assert!(state.redo().success);
            let error = state.speleodb_done(None).unwrap_err();
            assert!(
                error
                    .message
                    .contains("older unwound revision must be confirmed"),
                "{error:?}"
            );
        }
        let at = state.disconnected_edit_at().unwrap();
        inject_into_next_staging(
            "CREATE TRIGGER fault BEFORE INSERT ON shots BEGIN SELECT RAISE(FAIL, 'injected'); END;",
        );
        assert!(!state.save_project(None).success);
        assert_eq!(state.speleodb_unwound_from().as_deref(), Some("older"));
        let saved = state.save_project(None);
        assert!(saved.success, "{:?}", saved.error);
        assert!(state.disconnected_edit_at().is_none());
        let db = Database::open_for_metadata(&path).unwrap();
        let link = db.load_speleo_link().unwrap().unwrap();
        assert_eq!(link.last_edit_at, Some(at));
        assert!(link.has_unpushed_edits);
        assert_eq!(
            db.load_speleo_undo_chain().unwrap().as_deref(),
            Some("older")
        );
        let err = state.speleodb_push_only(None).unwrap_err();
        assert!(
            err.message
                .contains("older unwound revision must be confirmed"),
            "{err:?}"
        );
    }
}

#[test]
fn detaching_cannot_remove_another_revisions_link() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let path = managed_file(&dir);
    let state = open(&path);
    alter(&path, "UPDATE speleo_link SET base_commit_sha='def456'");
    let before = std::fs::read(&path).unwrap();
    let copy = dir.path().join("rescue.stalx");
    assert_detached(&state.save_project(Some(copy.clone())), &copy);
    assert!(state.speleodb_unlink().is_err());
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(
        state.bound_link().unwrap().base_commit_sha,
        link().base_commit_sha
    );
    assert_eq!(
        state
            .speleodb_open_link()
            .unwrap()
            .base_commit_sha
            .as_deref(),
        Some("def456")
    );
}

#[cfg(unix)]
#[test]
fn unlink_refuses_a_replaced_inode_even_when_the_old_handle_still_matches() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let editor = "editor@example.com";
    let (endpoint, seen) =
        super::tests_support::lock_server(&link().project_id, Some(editor.into()));
    alter(
        &path,
        &format!("UPDATE speleo_link SET endpoint='{endpoint}'"),
    );
    let state = AppState::new().unwrap();
    super::speleodb_cached_tests::sign_in(&state, &endpoint, editor);
    assert!(state.open_project(path.clone()).success);
    state.set_edit_enabled(true);
    assert!(state.speleodb_holds_claim(&link().project_id));
    assert!(state.edit_enabled());
    let replacement = dir.path().join("replacement.stalx");
    std::fs::copy(&path, &replacement).unwrap();
    alter(
        &replacement,
        "UPDATE speleo_link SET base_commit_sha='def456'",
    );
    let before = std::fs::read(&replacement).unwrap();
    std::fs::rename(replacement, &path).unwrap();
    assert!(state.speleodb_unlink().is_err());
    assert_eq!(super::tests_support::release_posts(&seen), 0);
    assert!(seen.lock().unwrap().is_empty());
    assert!(state.edit_enabled());
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(
        state.speleodb_open_link().unwrap().base_commit_sha,
        link().base_commit_sha
    );
}

#[test]
fn disconnected_recovery_refuses_a_replacement_with_a_new_base() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let path = managed_file(&dir);
    let state = open(&path);
    state.database.lock().unwrap().take();
    let replacement = dir.path().join("replacement.stalx");
    std::fs::copy(&path, &replacement).unwrap();
    alter(
        &replacement,
        "UPDATE speleo_link SET base_commit_sha='def456', has_unpushed_edits=0;
                         UPDATE sections SET name='Newer survey'",
    );
    std::fs::rename(replacement, &path).unwrap();
    let before = std::fs::read(&path).unwrap();
    assert_refused(&state.save_project(None), "link changed");
    assert!(state.database.lock().unwrap().is_none());
    assert!(rename_section(&state, "Offline").success);
    let at = state.disconnected_edit_at().unwrap();
    assert_refused(&state.save_project(None), "link changed");
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(
        state.speleodb_open_link().unwrap().base_commit_sha,
        link().base_commit_sha
    );
    assert_pending_edit(&state, &at);
}

#[test]
fn protected_install_rechecks_pending_edits_after_download() {
    use super::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let dest = managed_file(&dir);
    alter(&dest, "UPDATE speleo_link SET has_unpushed_edits=0");
    let source = linked_file(&dir);
    let state = std::rc::Rc::new(open(&dest));
    let editing = std::rc::Rc::clone(&state);
    super::project_io::before_replace::inject_once(move |_| {
        editing.database.lock().unwrap().take();
        assert!(rename_section(&editing, "During download").success);
        inject_into_next_staging(
            "CREATE TRIGGER fault BEFORE INSERT ON shots BEGIN SELECT RAISE(FAIL, 'injected'); END;",
        );
        assert!(!editing.save_project(None).success);
        let guard = editing.database.lock().unwrap();
        assert!(
            !guard
                .as_ref()
                .unwrap()
                .load_speleo_link()
                .unwrap()
                .unwrap()
                .has_unpushed_edits
        );
    });
    let result = state.replace_cache_for_session(
        &source,
        &dest,
        &link().project_id,
        LocalEditsPolicy::Protect,
        InheritedUndo::Keep,
        state.speleodb_session_generation(),
    );
    let pending = state.disconnected_edit_at().unwrap();
    assert!(
        matches!(result, Err(crate::speleodb::SpeleoDbError::WouldDiscardLocalEdits {
        last_edit_at: Some(at), ..
    }) if at == pending)
    );
    assert_eq!(state.open_project_path(), Some(dest));
    assert_pending_edit(&state, &pending);
}

#[test]
fn publish_and_merge_never_replace_a_competing_file_or_touch_its_journals() {
    let _config = crate::test_helpers::isolated_config();
    for publish in [true, false] {
        let dir = TempDir::new().unwrap();
        let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
        let source = linked_file(&dir);
        alter(&source, "DELETE FROM speleo_link");
        let state = open(&source);
        let output = if publish {
            super::speleodb_local_state::cache_path_in(dir.path(), &link().project_id)
        } else {
            dir.path().join("merged.stalx")
        };
        std::fs::create_dir_all(output.parent().unwrap()).unwrap();
        super::project_io::before_replace::inject(|path| {
            std::fs::write(path, b"competing project").unwrap();
            std::fs::write(path.with_extension("stalx-wal"), b"competing WAL").unwrap();
            std::fs::write(path.with_extension("stalx-journal"), b"competing journal").unwrap();
        });
        let result = if publish {
            state.save_project_at_generation(
                Some(output.clone()),
                Some(state.speleodb_session_generation()),
                Some(&link()),
            )
        } else {
            let second = dir.path().join("second.stalx");
            Database::open(&second)
                .unwrap()
                .save_project(&Project::new("Second".into(), None))
                .unwrap();
            state.merge_projects(
                vec![source.clone(), second],
                output.clone(),
                "Merged".into(),
                true,
            )
        };
        assert!(!result.success, "{result:?}");
        assert_eq!(std::fs::read(&output).unwrap(), b"competing project");
        assert_eq!(
            std::fs::read(output.with_extension("stalx-wal")).unwrap(),
            b"competing WAL"
        );
        assert_eq!(
            std::fs::read(output.with_extension("stalx-journal")).unwrap(),
            b"competing journal"
        );
        assert!(source.exists());
        assert_eq!(state.open_project_path().as_ref(), Some(&source));
        assert!(state.database.lock().unwrap().is_some());
        crate::test_helpers::assert_no_save_staging(&output);
    }
}

#[test]
fn windows_path_budget_includes_the_staging_filename() {
    let target = |parent_len| PathBuf::from("a".repeat(parent_len)).join("a.stalx");
    assert!(!super::project_io::save_exceeds_path_limit(&target(235)));
    assert!(super::project_io::save_exceeds_path_limit(&target(236)));
    assert!(super::project_io::save_exceeds_path_limit(Path::new(
        &"a".repeat(260)
    )));
}

#[test]
fn display_writes_during_save_survive_reopening_the_installed_file() {
    let _config = crate::test_helpers::isolated_config();
    for connected in [true, false] {
        let dir = TempDir::new().unwrap();
        let path = linked_file(&dir);
        let state = std::rc::Rc::new(open(&path));
        state.save_display_setting("showGrid", "true").unwrap();
        let writing = std::rc::Rc::clone(&state);
        super::project_io::before_replace::inject_once(move |_| {
            if !connected {
                writing.database.lock().unwrap().take();
            }
            writing.save_display_setting("showGrid", "false").unwrap();
            writing.save_display_setting("gridSpacing", "42").unwrap();
        });
        let result = state.save_project(None);
        assert!(result.success, "{:?}", result.error);
        let db = Database::open_for_metadata(&path).unwrap();
        for (key, value) in [("showGrid", "false"), ("gridSpacing", "42")] {
            assert_eq!(
                state.get_display_setting(key).unwrap().as_deref(),
                Some(value)
            );
            assert_eq!(db.get_display_setting(key).unwrap().as_deref(), Some(value));
        }
        assert!(state.display_settings_cache.lock().unwrap().is_empty());
    }
}

#[test]
fn legacy_undo_prefix_remains_readable_after_edit_save_and_reopen() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    alter(&path, "DELETE FROM speleo_link");
    {
        let state = open(&path);
        for name in ["First", "Second", "Stamped"] {
            assert!(rename_section(&state, name).success);
        }
        assert!(state.save_project(None).success);
    }
    alter(
        &path,
        "ALTER TABLE undo_stack RENAME TO old_undo;
        CREATE TABLE undo_stack AS SELECT sequence, command_json, undo_data_json,
            CASE WHEN sequence < 2 THEN NULL ELSE '2020-01-01T00:00:00Z' END AS executed_at
            FROM old_undo;
        DROP TABLE old_undo;",
    );
    {
        let state = open(&path);
        assert_eq!(state.undo_stack.lock().unwrap().len(), 3);
        assert!(rename_section(&state, "New edit").success);
        let saved = state.save_project(None);
        assert!(saved.success, "{:?}", saved.error);
    }
    let state = open(&path);
    assert!(!state.history_discarded());
    let rows = state
        .undo_stack
        .lock()
        .unwrap()
        .rows_to_persist(crate::core::PersistStack::Undo, None);
    assert_eq!(rows.len(), 4);
    assert_eq!(rows[0].2, None);
    assert_eq!(rows[1].2, None);
    assert!(rows[2].2.is_some());
    for expected in [Some("Stamped"), Some("Second"), Some("First"), None] {
        assert!(state.undo().success);
        assert_eq!(
            state.get_project_state().unwrap().sections[0]
                .name
                .as_deref(),
            expected
        );
    }
}

#[test]
fn a_committed_save_as_reports_the_new_path_even_when_reopen_fails() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let source = linked_file(&dir);
    alter(&source, "DELETE FROM speleo_link");
    let state = open(&source);
    let dest = dir.path().join("moved.stalx");
    assert!(rename_section(&state, "Moved").success);
    super::project_io::FAIL_NEXT_REOPEN.set(true);
    let saved = state.save_project(Some(dest.clone()));
    assert!(saved.success);
    assert_eq!(saved.saved_path.as_deref(), dest.to_str());
    assert_eq!(state.open_project_path().as_ref(), Some(&dest));
    assert!(saved
        .warnings
        .iter()
        .any(|w| w.code == "DATABASE_NOT_REOPENED"));
    assert!(state.database.lock().unwrap().is_none());
    assert_eq!(
        Database::open_existing(&dest)
            .unwrap()
            .load_project()
            .unwrap()
            .sections[0]
            .name
            .as_deref(),
        Some("Moved")
    );
    assert!(state.save_project(None).success);
}

#[test]
fn a_dirty_save_without_a_reopened_database_keeps_the_claim_on_close() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let path = managed_file(&dir);
    alter(&path, "UPDATE speleo_link SET has_unpushed_edits=0");
    let state = open(&path);
    state.database.lock().unwrap().take();
    assert!(rename_section(&state, "Pending").success);
    let edit = state.disconnected_edit_at().unwrap();
    super::project_io::FAIL_NEXT_REOPEN.set(true);
    let saved = state.save_project(None);
    assert!(saved.success);
    assert!(saved
        .warnings
        .iter()
        .any(|w| w.code == "DATABASE_NOT_REOPENED"));
    assert!(state.database.lock().unwrap().is_none());
    assert!(state.disconnected_edit_at().is_none());
    let bound = state.speleodb_open_link().unwrap();
    assert!(bound.has_unpushed_edits);
    assert_eq!(bound.last_edit_at, Some(edit));
    assert!(!state.speleodb_claim_is_kept(&bound.project_id));
    assert!(state.speleodb_close_releasing_lock().success);
    assert!(state.speleodb_claim_is_kept(&bound.project_id));
}

#[test]
fn a_missing_linked_file_outside_the_cache_cannot_be_recreated_unlinked() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    super::project_io::FAIL_NEXT_REOPEN.set(true);
    assert!(state.save_project(None).success);
    let parked = dir.path().join("parked.stalx");
    std::fs::rename(&path, &parked).unwrap();
    for _ in 0..2 {
        assert_refused(
            &state.save_project(None),
            "managed SpeleoDB file is missing",
        );
        assert!(!path.exists());
        assert_eq!(
            state.speleodb_open_link().unwrap().project_id,
            link().project_id
        );
    }
    std::fs::rename(parked, &path).unwrap();
    for _ in 0..2 {
        assert!(state.save_project(None).success);
        assert_still_carried(&path);
    }
}

#[test]
fn a_concurrent_shot_save_preserves_the_other_writers_version() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    assert!(rename_section(&state, "First save").success);
    assert!(state.save_project(None).success);
    assert!(rename_section(&state, "Unsaved").success);
    super::project_io::before_replace::inject(|path| {
        alter(
            path,
            "UPDATE shots SET length=42;
                     UPDATE project SET modified_at='2025-02-01T00:00:00Z';",
        );
    });
    for _ in 0..2 {
        assert_refused(
            &state.save_project(None),
            "another save changed the project",
        );
        let project = Database::open_existing(&path)
            .unwrap()
            .load_project()
            .unwrap();
        assert!((project.sections[0].shots[0].length - 42.0).abs() < f64::EPSILON);
        assert_eq!(project.sections[0].name.as_deref(), Some("First save"));
        assert_still_carried(&path);
    }
}

#[cfg(unix)]
#[test]
fn protected_install_checks_the_current_disk_file_even_when_a_clean_handle_is_open() {
    use super::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
    use crate::speleodb::SpeleoDbError;
    let _config = crate::test_helpers::isolated_config();
    for opened in [false, true] {
        for json in [false, true] {
            let dir = TempDir::new().unwrap();
            let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
            let dest = managed_file(&dir);
            alter(&dest, "UPDATE speleo_link SET has_unpushed_edits=0");
            let source = linked_file(&dir);
            let state = if opened {
                open(&dest)
            } else {
                AppState::new().unwrap()
            };
            let replacement = dir.path().join("replacement.stalx");
            if json {
                replace_with_json(&replacement);
            } else {
                std::fs::copy(&source, &replacement).unwrap();
                alter(&replacement, "UPDATE project SET name='External edits'");
            }
            let before = std::fs::read(&replacement).unwrap();
            super::project_io::before_replace::inject_once(move |path| {
                std::fs::rename(replacement, path).unwrap();
            });
            let result = state.replace_cache_for_session(
                &source,
                &dest,
                &link().project_id,
                LocalEditsPolicy::Protect,
                InheritedUndo::Keep,
                state.speleodb_session_generation(),
            );
            if json {
                assert!(matches!(result, Err(SpeleoDbError::NewerSchema(_))));
            } else {
                assert!(matches!(
                    result,
                    Err(SpeleoDbError::WouldDiscardLocalEdits { .. })
                ));
            }
            assert_eq!(state.database.lock().unwrap().is_some(), opened);
            assert_eq!(std::fs::read(&dest).unwrap(), before);
        }
    }
}

#[cfg(unix)]
#[test]
fn save_probes_leave_sqlite_process_locks_intact() {
    const CHILD_PATH: &str = "STALAGMIGHT_TEST_RESERVED_LOCK_PATH";
    if let Some(path) = std::env::var_os(CHILD_PATH) {
        let other = rusqlite::Connection::open(path).unwrap();
        other.busy_timeout(std::time::Duration::ZERO).unwrap();
        let err = other.execute_batch("BEGIN IMMEDIATE").unwrap_err();
        assert_eq!(
            err.sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseBusy)
        );
        return;
    }
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let path = managed_file(&dir);
    let state = open(&path);
    // Keep the original inode addressable after the staged replacement.
    let original = dir.path().join("original.stalx");
    std::fs::hard_link(&path, &original).unwrap();
    let writer = rusqlite::Connection::open(&path).unwrap();
    state.recent_projects.lock().unwrap().push(original.clone());
    writer.execute_batch("BEGIN IMMEDIATE").unwrap();
    assert!(state
        .get_recent_projects()
        .iter()
        .any(|entry| entry.file_path == original));
    let id = link().project_id;
    for ids in [None, Some(vec![id.clone()])] {
        assert!(state.speleodb_local_project_states(ids)[&id].has_unpushed_edits);
    }
    assert!(
        state
            .local_copy_state(&id, &path)
            .unwrap()
            .has_unpushed_edits
    );
    assert_eq!(state.speleodb_cached_projects().len(), 1);
    state.preserved_display_settings(&path);
    assert!(state
        .speleodb_project_access_at(path.display().to_string(), true)
        .unwrap()
        .is_some());
    let _ = state.foreign_link(&path);
    {
        let mut db = state.database.lock().unwrap();
        assert!(super::speleodb_cache_install::guard_disk_copy(&id, &path, db.as_mut()).is_err());
    }
    let saved = state.save_project(None);
    assert!(saved.success, "{:?}", saved.error);
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--exact")
        .arg(std::thread::current().name().unwrap())
        .env(CHILD_PATH, original)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{stdout}"
    );
    writer.execute_batch("ROLLBACK").unwrap();
}

#[test]
fn a_concurrent_link_refresh_suggests_retrying_the_managed_save() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let state = open(&linked_file(&dir));
    super::project_io::before_replace::inject(|path| {
        alter(
            path,
            "UPDATE speleo_link SET last_verify_at='2026-01-01T00:00:00Z'",
        );
    });
    let result = state.save_project(None);
    assert_refused(&result, "Try saving again");
    assert!(!result.error.unwrap().contains("Save As"));
    assert!(state.save_project(None).success);
}

#[test]
fn failed_reopen_keeps_unwind_visible_and_guards_push_and_done() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
    let path = managed_file(&dir);
    let state = open(&path);
    assert!(rename_section(&state, "History").success);
    state.speleodb_set_unwound_from(Some("older"));
    state.database.lock().unwrap().take();
    assert!(state.undo().success);
    assert!(state.disconnected_edit_at().is_some());
    super::project_io::FAIL_NEXT_REOPEN.set(true);
    let saved = state.save_project(None);
    assert!(saved.success, "{:?}", saved.error);
    assert!(state.disconnected_edit_at().is_none());
    assert!(state.database.lock().unwrap().is_none());
    let status = state.speleodb_link_status().unwrap();
    assert!(status.unwound && status.has_unpushed_edits);
    for error in [
        state.speleodb_push_only(None).unwrap_err(),
        state.speleodb_done(None).unwrap_err(),
    ] {
        assert!(
            error
                .message
                .contains("older unwound revision must be confirmed"),
            "{error:?}"
        );
    }
    assert!(state.database.lock().unwrap().is_none());
    assert!(rename_section(&state, "Forward edit").success);
    assert!(!state.speleodb_link_status().unwrap().unwound);
    assert!(state.close_project().success);
    assert!(state.speleodb_unwound_from().is_none());
}

#[test]
fn disconnected_local_save_refuses_a_new_managed_link() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    alter(&path, "DELETE FROM speleo_link");
    let state = open(&path);
    super::project_io::FAIL_NEXT_REOPEN.set(true);
    assert!(state.save_project(None).success);
    assert!(state.database.lock().unwrap().is_none());
    Database::open_existing(&path)
        .unwrap()
        .save_speleo_link(Some(&link()))
        .unwrap();
    let before = std::fs::read(&path).unwrap();
    assert_refused(&state.save_project(None), "link changed");
    assert!(state.database.lock().unwrap().is_none());
    assert!(state.speleodb_open_link().is_err());
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn reconnect_checks_the_saved_timestamp_before_migrating_legacy_history() {
    let _config = crate::test_helpers::isolated_config();
    let dir = TempDir::new().unwrap();
    let path = linked_file(&dir);
    let state = open(&path);
    state.database.lock().unwrap().take();
    let replacement = dir.path().join("other.stalx");
    std::fs::copy(&path, &replacement).unwrap();
    Database::open_existing(&replacement)
        .unwrap()
        .save_undo_stack_with_timestamps(vec![("{}".into(), "{}".into(), None)])
        .unwrap();
    alter(&replacement, "PRAGMA user_version=16; UPDATE project SET schema_version=16, modified_at='2001-01-01T00:00:00Z'");
    std::fs::rename(replacement, &path).unwrap();
    let before = std::fs::read(&path).unwrap();
    assert_refused(&state.save_project(None), "another save changed");
    assert!(state.database.lock().unwrap().is_none());
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(
        Database::open_for_metadata(&path)
            .unwrap()
            .load_undo_stack_with_timestamps()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn save_as_and_publish_keep_the_source_open_if_an_ignore_changes() {
    let _config = crate::test_helpers::isolated_config();
    for publish in [false, true] {
        let dir = TempDir::new().unwrap();
        let _cache = super::speleodb_local_state::TestCacheRoot::set(dir.path());
        let source = linked_file(&dir);
        alter(&source, "DELETE FROM speleo_link");
        let state = open(&source);
        let dest = if publish {
            super::speleodb_local_state::cache_path_in(dir.path(), &link().project_id)
        } else {
            dir.path().join("saved-as.stalx")
        };
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        let changed = source.clone();
        super::project_io::before_replace::inject_once(move |_| {
            alter(
                &changed,
                "UPDATE resolved_warnings SET resolved_comment='late'",
            );
        });
        let saved = if publish {
            state.save_project_at_generation(
                Some(dest.clone()),
                Some(state.speleodb_session_generation()),
                Some(&link()),
            )
        } else {
            state.save_project(Some(dest.clone()))
        };
        assert_refused(&saved, "ignored warnings changed");
        assert!(!dest.exists());
        crate::test_helpers::assert_no_save_staging(&dest);
        assert_eq!(state.open_project_path(), Some(source));
        let database = state.database.lock().unwrap();
        let db = database.as_ref().unwrap();
        assert_eq!(
            db.load_resolved_warnings_verbatim().unwrap()[0]
                .resolved_comment
                .as_deref(),
            Some("late")
        );
        assert!(db.load_speleo_link().unwrap().is_none());
    }
}
