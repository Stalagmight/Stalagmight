//! Tests for explicit `CommandResult::no_change` reporting:
//! commands whose captured changeset is empty, empty imports, unchanged
//! settings/elevation, and closed-project renames must tell the frontend that
//! the open project did not change so it never falsely marks a clean project
//! dirty or arms autosave.

use std::path::PathBuf;

use crate::core::state::AppState;
use crate::core::{Command, VirtualShotMode};
use crate::models::{ImportLineConfig, LineUpdates, ShotData};

const BLUE: &str = "#2563eb";
const RED: &str = "#ef4444";

fn saved_state_with_section_and_line(
    dir: &tempfile::TempDir,
    file_name: &str,
    section_color: &str,
    line_color: &str,
) -> (AppState, PathBuf, u32, u32) {
    let state = AppState::new().expect("state");
    let path = dir.path().join(file_name);
    assert!(
        state
            .execute(Command::CreateProject {
                name: "Clean Survey".to_string(),
                location: None,
            })
            .success
    );
    let created_line = state.execute(Command::CreateLine {
        name: Some("Main".to_string()),
        surveyor: None,
        date: None,
        color: line_color.to_string(),
        direction: None,
        shots: vec![ShotData {
            length: 10.0,
            azimuth_in: 90.0,
            azimuth_out: 90.0,
            depth_in: 5.0,
            depth_out: 6.0,
            ..ShotData::default()
        }],
        cave_section_id: None,
        placement: None,
    });
    assert!(created_line.success, "{:?}", created_line.error);
    let line_id = created_line.line_id.expect("line id");

    let created_section = state.execute(Command::CreateCaveSection {
        name: "Blue Section".to_string(),
        color: section_color.to_string(),
        line_ids: vec![line_id],
    });
    assert!(created_section.success, "{:?}", created_section.error);
    let section_id = created_section.cave_section_id.expect("section id");

    let saved = state.execute(Command::SaveProject {
        path: Some(path.clone()),
    });
    assert!(saved.success, "{:?}", saved.error);
    assert!(
        !state.has_unsaved_changes(),
        "precondition: project must be clean after save"
    );
    (state, path, line_id, section_id)
}

#[test]
fn apply_cave_section_color_reports_no_change_when_line_already_matches() {
    let dir = tempfile::tempdir().expect("temp dir");
    let (state, _path, _line_id, section_id) =
        saved_state_with_section_and_line(&dir, "same-color.stalx", BLUE, BLUE);
    let undo_before = state.get_undo_stack().len();

    let result = state.execute(Command::ApplyCaveSectionColor { section_id });

    assert!(result.success, "{:?}", result.error);
    assert_eq!(result.no_change, Some(true));
    assert!(
        !state.has_unsaved_changes(),
        "reapplying the same colour must leave backend clean"
    );
    assert_eq!(state.get_undo_stack().len(), undo_before);
}

#[test]
fn apply_cave_section_color_reports_change_when_line_differs_then_no_change_on_repeat() {
    let dir = tempfile::tempdir().expect("temp dir");
    let (state, path, line_id, section_id) =
        saved_state_with_section_and_line(&dir, "diff-color.stalx", BLUE, RED);
    let undo_before = state.get_undo_stack().len();

    let changed = state.execute(Command::ApplyCaveSectionColor { section_id });
    assert!(changed.success, "{:?}", changed.error);
    assert_eq!(changed.no_change, None);
    assert!(state.has_unsaved_changes());
    assert_eq!(state.get_undo_stack().len(), undo_before + 1);
    let line_color = state
        .get_project_state()
        .expect("project")
        .line(line_id)
        .expect("line")
        .color
        .clone();
    assert_eq!(line_color, BLUE);

    // Save clean, then reapply the identical colour: must now report no_change.
    assert!(
        state
            .execute(Command::SaveProject { path: Some(path) })
            .success
    );
    assert!(!state.has_unsaved_changes());

    let repeat = state.execute(Command::ApplyCaveSectionColor { section_id });
    assert!(repeat.success, "{:?}", repeat.error);
    assert_eq!(repeat.no_change, Some(true));
    assert!(!state.has_unsaved_changes());
    assert_eq!(state.get_undo_stack().len(), undo_before + 1);
}

#[test]
fn unchanged_settings_elevation_metadata_and_empty_import_report_no_change() {
    let dir = tempfile::tempdir().expect("temp dir");
    let (state, _path, line_id, _section_id) =
        saved_state_with_section_and_line(&dir, "misc-noops.stalx", BLUE, BLUE);
    let project = state.get_project_state().expect("project");

    let settings =
        state.update_project_settings(project.name.clone(), project.settings.validation.clone());
    assert!(settings.success);
    assert_eq!(settings.no_change, Some(true));
    assert!(!state.has_unsaved_changes());

    let elevation = state.set_surface_elevation(project.settings.surface_elevation);
    assert!(elevation.success);
    assert_eq!(elevation.no_change, Some(true));
    assert!(!state.has_unsaved_changes());

    let metadata = state.execute(Command::UpdateLineMetadata {
        line_id,
        updates: LineUpdates {
            name: Some(Some("Main".to_string())),
            color: Some(BLUE.to_string()),
            ..LineUpdates::default()
        },
    });
    assert!(metadata.success);
    assert_eq!(metadata.no_change, Some(true));
    assert!(!state.has_unsaved_changes());

    let empty_import = state.execute_import_lines(
        Vec::<ImportLineConfig>::new(),
        Vec::new(),
        None,
        Vec::new(),
        Vec::new(),
        VirtualShotMode::Auto,
    );
    assert!(empty_import.success);
    assert_eq!(empty_import.no_change, Some(true));
    assert!(!state.has_unsaved_changes());

    // Genuine elevation change must clear no_change and mark dirty.
    let changed_elevation = state.set_surface_elevation(Some(123.4));
    assert!(changed_elevation.success);
    assert_eq!(changed_elevation.no_change, None);
    assert!(state.has_unsaved_changes());
}

#[test]
fn rename_closed_project_reports_no_change_and_leaves_open_project_clean() {
    let dir = tempfile::tempdir().expect("temp dir");

    // Create and save a closed project on disk first.
    let closed_path = dir.path().join("closed.stalx");
    {
        let closed_state = AppState::new().expect("closed state");
        assert!(
            closed_state
                .execute(Command::CreateProject {
                    name: "Closed Original".to_string(),
                    location: None,
                })
                .success
        );
        assert!(
            closed_state
                .execute(Command::SaveProject {
                    path: Some(closed_path.clone()),
                })
                .success
        );
    }

    // Open another clean project in the active session.
    let (state, open_path, _line_id, _section_id) =
        saved_state_with_section_and_line(&dir, "open.stalx", BLUE, BLUE);

    // Renaming the closed project must report no_change for the open session.
    let closed_rename =
        state.set_project_name_for_path(closed_path.clone(), "Closed Renamed".to_string());
    assert!(closed_rename.success, "{:?}", closed_rename.error);
    assert_eq!(closed_rename.no_change, Some(true));
    assert!(!state.has_unsaved_changes());
    assert_eq!(
        state.get_project_state().expect("open").name,
        "Clean Survey"
    );

    // Confirm the closed file really was renamed on disk.
    let reopened = AppState::new().expect("reopened");
    assert!(
        reopened
            .execute(Command::OpenProject { path: closed_path })
            .success
    );
    assert_eq!(
        reopened.get_project_state().expect("closed").name,
        "Closed Renamed"
    );

    // Renaming the open project to its identical name reports no_change.
    let same_name = state.set_project_name_for_path(open_path.clone(), "Clean Survey".to_string());
    assert!(same_name.success);
    assert_eq!(same_name.no_change, Some(true));
    assert!(!state.has_unsaved_changes());

    // Renaming the open V2 saved project to a new name updates memory and disk
    // atomically: no_change is None (UI must refresh the header), and
    // has_unsaved_changes stays false because disk already matches.
    let open_rename = state.set_project_name_for_path(open_path, "Open Renamed".to_string());
    assert!(open_rename.success, "{:?}", open_rename.error);
    assert_eq!(open_rename.no_change, None);
    assert_eq!(
        state.get_project_state().expect("open").name,
        "Open Renamed"
    );
    assert!(!state.has_unsaved_changes());
}
