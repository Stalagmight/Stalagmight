//! Command wrapper tests focused on critical/edge behaviors.

use super::{
    cache, config, export, history, import, line, project, raw_data, shot, station, validation,
};
use crate::core::{AppState, Command, CommandResult};
use crate::models::survey::{self, LineMeta, Project, StartAt, ZeroDatum};
use crate::models::{
    ClosureStrategy, Coordinates, GpsCoordinates, LineId, LineUpdates, ShotData, ShotKind,
    ShotUpdates, StationRef, SurveyDirection,
};
use crate::persistence::stalx_v2::{self, Extras, Mode};
use crate::test_helpers::TestDb;
use chrono::NaiveDate;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::{env, fs};
use tauri::test::{mock_app, MockRuntime};
use tauri::{Manager, State};
use tempfile::{NamedTempFile, TempDir};

fn app_with_state() -> tauri::App<MockRuntime> {
    let app = mock_app();
    app.manage(AppState::new().expect("app state"));
    app
}

fn app_with_custom_state(state: AppState) -> tauri::App<MockRuntime> {
    let app = mock_app();
    app.manage(state);
    app
}

fn state(app: &tauri::App<MockRuntime>) -> State<'_, AppState> {
    app.state::<AppState>()
}

fn get_project_state(app: &tauri::App<MockRuntime>) -> Option<project::ProjectState> {
    tauri::async_runtime::block_on(project::get_project_state(app.handle().clone()))
}

fn get_project_warnings(app: &tauri::App<MockRuntime>) -> Vec<validation::ProjectWarning> {
    tauri::async_runtime::block_on(validation::get_project_warnings(app.handle().clone()))
}

fn with_config_lock<T>(f: impl FnOnce() -> T) -> T {
    // Redirect the config path to a fresh temp dir for the duration, so a test
    // neither reads nor pollutes the real ~/.config/stalagmight/config.toml.
    // Resolution is per-thread now (see `test_helpers`), so this no longer takes
    // a process-global lock and no longer serializes with anything; the name is
    // kept because dozens of tests call it.
    crate::test_helpers::with_isolated_config(f)
}

fn with_restored_config<T>(app: &tauri::App<MockRuntime>, f: impl FnOnce() -> T) -> T {
    let original = config::get_config(state(app));
    let result = f();
    config::update_config_impl(state(app).inner(), original).expect("restore config");
    result
}

struct EnvVarGuard {
    key: String,
    original: Option<String>,
}

impl EnvVarGuard {
    fn set(key: &str, value: &str) -> Self {
        let original = env::var(key).ok();
        env::set_var(key, value);
        Self {
            key: key.to_string(),
            original,
        }
    }
}

impl Drop for EnvVarGuard {
    fn drop(&mut self) {
        if let Some(value) = &self.original {
            env::set_var(&self.key, value);
        } else {
            env::remove_var(&self.key);
        }
    }
}

fn assert_success(result: &CommandResult) {
    assert!(
        result.success,
        "expected success, got error: {:?}",
        result.error
    );
    assert!(result.error.is_none());
}

fn assert_failure_contains(result: &CommandResult, needle: &str) {
    assert!(!result.success, "expected failure");
    let err = result.error.as_deref().unwrap_or("<none>");
    assert!(
        err.contains(needle),
        "expected error containing '{needle}', got '{err}'"
    );
}

fn shot_data(length: f64) -> ShotData {
    ShotData {
        azimuth_in: 0.0,
        azimuth_out: 5.0,
        length,
        depth_in: 0.0,
        depth_out: 0.0,
        ..Default::default()
    }
}

fn shot_data_with_depth(length: f64, depth_in: f64, depth_out: f64) -> ShotData {
    ShotData {
        azimuth_in: 10.0,
        azimuth_out: 15.0,
        length,
        depth_in,
        depth_out,
        ..Default::default()
    }
}

fn create_project(app: &tauri::App<MockRuntime>) {
    let result = state(app).execute(Command::CreateProject {
        name: "Test Cave".to_string(),
        location: Some("Test Location".to_string()),
    });
    assert_success(&result);
}

/// Test read-back helper; replaces the retired get_line IPC command (#275).
fn get_line(state: State<'_, AppState>, line_id: LineId) -> Option<survey::Line> {
    let project = state.get_project_state()?;
    project.line(line_id).cloned()
}

/// Test helper; replaces the retired open_project IPC command (#275). Calls
/// the internal Command::OpenProject path the command wrapped, preserving
/// exact opening semantics (recent-projects update, undo/redo restore, etc).
fn open_project(state: State<'_, AppState>, path: PathBuf) -> CommandResult {
    state.execute(Command::OpenProject { path })
}

fn set_project_for_tests(app: &tauri::App<MockRuntime>, project: Project) {
    state(app).inner().set_project_for_tests(project);
}

fn create_line_with_shots(app: &tauri::App<MockRuntime>, shots: Vec<ShotData>) -> u32 {
    // Line names are unique (the create_line IPC refuses a taken one): the
    // first line is "Line A", later ones "Line A2", "Line A3", ...
    let taken = state(app)
        .get_project_state()
        .map_or(0, |project| project.lines().len());
    let name = if taken == 0 {
        "Line A".to_string()
    } else {
        format!("Line A{}", taken + 1)
    };
    let result = line::create_line(
        state(app),
        Some(name),
        Some("Surveyor".to_string()),
        None,
        "#4ecdc4".to_string(),
        Some(SurveyDirection::In),
        shots,
        None,
        None,
    );
    assert_success(&result);
    result.line_id.expect("line id")
}

/// Line metadata for a synthetic line called `name`.
fn meta(name: &str) -> LineMeta {
    LineMeta {
        name: Some(name.to_string()),
        color: "#4ecdc4".to_string(),
        ..LineMeta::default()
    }
}

/// Add a free line (a new piece) placed with its start at local `(x, 0)`.
fn add_free_line(
    project: &mut Project,
    line_meta: LineMeta,
    shots: Vec<ShotData>,
    x: f64,
) -> LineId {
    let id = project
        .add_line(line_meta, StartAt::New, shots)
        .expect("add line");
    let start = project.line(id).expect("line").start;
    project.set_placement(start, x, 0.0).expect("placement");
    id
}

/// The station at `index` along `line`.
fn station_of(project: &Project, line: LineId, index: u32) -> crate::models::StationId {
    project
        .station_at(StationRef::new(line, index))
        .expect("station on the line")
}

fn project_with_line(shots: Vec<ShotData>) -> Project {
    let mut project = Project::new("Test Cave", None);
    add_free_line(&mut project, meta("Line A"), shots, 0.0);
    assert!(project.validate().is_empty(), "{:?}", project.validate());
    project
}

/// Put a datum at `gps` on `line`'s station `index`, attached via that line.
fn push_datum_at(project: &mut Project, line: LineId, index: u32, gps: GpsCoordinates) {
    let station = station_of(project, line, index);
    project.push_datum(ZeroDatum {
        via: Some(line),
        ..ZeroDatum::new(station, gps)
    });
}

/// The earliest survey date of `line`'s shots (0.6.0's `first_survey_date`).
fn first_survey_date(line: &survey::Line) -> Option<NaiveDate> {
    line.shots
        .iter()
        .filter_map(|s| s.credit.as_ref().and_then(|c| c.date))
        .min()
}

/// Write `project` as a `.stalx` version 2 file at `path` (empty history).
fn write_v2(project: &Project, path: &Path) {
    assert!(project.validate().is_empty(), "{:?}", project.validate());
    let bytes = stalx_v2::encode(project, &Extras::default(), Mode::Normal).expect("encode");
    fs::write(path, bytes).expect("write .stalx");
}

/// Decode a `.stalx` version 2 file (survey, history and the other members).
fn decode_v2(path: &Path) -> stalx_v2::Decoded {
    let bytes = fs::read(path).expect("read .stalx");
    stalx_v2::decode(&bytes, &stalx_v2::DecodeOptions::default()).expect("decode")
}

/// Read a `.stalx` version 2 file back as a survey.
fn read_v2(path: &Path) -> Project {
    decode_v2(path).project
}

fn save_project_to_temp(app: &tauri::App<MockRuntime>, dir: &TempDir) -> PathBuf {
    let path = dir.path().join("project");
    let result = project::save_project_impl(state(app).inner(), Some(path.clone()));
    assert_success(&result);
    path.with_extension("stalx")
}

// === Config commands ===

#[test]
fn test_get_config_defaults_general_auto_save() {
    // Isolate from the real config file: this asserts DEFAULTS, which only
    // holds when no user config (e.g. auto_save = false) is readable.
    with_config_lock(|| {
        let app = app_with_state();
        let cfg = config::get_config(state(&app));
        assert!(cfg.general.auto_save);
        assert_eq!(cfg.general.auto_save_interval_seconds, 30);
    });
}

#[test]
fn test_get_config_defaults_panels() {
    // Test the actual defaults, not user config which may differ
    let cfg = crate::config::Config::default();
    assert_eq!(cfg.panels.sections_panel_width, 250);
    assert_eq!(cfg.panels.detail_panel_width, 300);
    assert_eq!(cfg.panels.data_table_height, 200);
    assert!(cfg.panels.data_table_station_column_order.is_empty());
    assert_eq!(
        cfg.panels.data_table_station_hidden_columns,
        vec!["_x", "_y", "_lat", "_long", "name"]
    );
    assert_eq!(cfg.panels.data_table_station_columns_seen, vec!["name"]);
    // The raw ids and the survey credit columns start hidden in the shots table.
    assert_eq!(
        cfg.panels.data_table_shot_hidden_columns,
        vec![
            "line_id",
            "shot_id",
            "surveyors",
            "explorers",
            "survey_date"
        ]
    );
    assert_eq!(
        cfg.panels.data_table_shot_columns_seen,
        vec!["surveyors", "explorers", "survey_date"]
    );
    // The new-line dialog opens on what the old hand-rolled table showed.
    assert!(cfg.panels.new_line_column_order.is_empty());
    assert_eq!(
        cfg.panels.new_line_hidden_columns,
        vec![
            "azimuth_in",
            "azimuth_out",
            "_pitch_avg",
            "pitch_in",
            "pitch_out",
            "left",
            "right",
            "up",
            "down"
        ]
    );
    assert!(cfg.panels.new_line_column_widths.is_empty());
    // The edit-line grid edits an existing survey, so it opens on everything
    // except the five columns added to it after the fact - hiding those is what
    // keeps its four host dialogs looking as they did before they existed.
    assert!(cfg.panels.edit_line_column_order.is_empty());
    assert_eq!(
        cfg.panels.edit_line_hidden_columns,
        vec![
            "azimuth_in",
            "azimuth_out",
            "_pitch_avg",
            "pitch_in",
            "pitch_out"
        ]
    );
    assert!(cfg.panels.edit_line_column_widths.is_empty());
}

#[test]
fn test_update_data_table_view_roundtrip() {
    with_config_lock(|| {
        let app = app_with_state();
        config::update_data_table_view_impl(
            state(&app).inner(),
            Some(vec!["length".to_string(), "_azimuth_avg".to_string()]),
            Some(vec![
                "left".to_string(),
                "right".to_string(),
                "up".to_string(),
                "down".to_string(),
            ]),
            Some("inout".to_string()),
            None,
            Some(vec!["_zeroDatum".to_string(), "_x".to_string()]),
            Some(vec!["_connections".to_string()]),
            Some(BTreeMap::from([
                ("length".to_string(), 180),
                ("_azimuth_avg".to_string(), 95),
            ])),
            Some(BTreeMap::from([("_zeroDatum".to_string(), 140)])),
        )
        .expect("update data-table view");
        let cfg = config::get_config(state(&app));
        assert_eq!(
            cfg.panels.data_table_shot_column_order,
            vec!["length", "_azimuth_avg"]
        );
        assert_eq!(
            cfg.panels.data_table_shot_hidden_columns,
            vec!["left", "right", "up", "down"]
        );
        assert_eq!(cfg.panels.data_table_azimuth_mode, "inout");
        // untouched field keeps its default
        assert_eq!(cfg.panels.data_table_inclination_mode, "off");
        assert_eq!(
            cfg.panels.data_table_station_column_order,
            vec!["_zeroDatum", "_x"]
        );
        assert_eq!(
            cfg.panels.data_table_station_hidden_columns,
            vec!["_connections"]
        );
        assert_eq!(
            cfg.panels.data_table_shot_column_widths,
            BTreeMap::from([
                ("length".to_string(), 180),
                ("_azimuth_avg".to_string(), 95)
            ])
        );
        assert_eq!(
            cfg.panels.data_table_station_column_widths,
            BTreeMap::from([("_zeroDatum".to_string(), 140)])
        );
        // invalid mode is rejected, config untouched
        let err = config::update_data_table_view_impl(
            state(&app).inner(),
            None,
            None,
            Some("sideways".to_string()),
            None,
            None,
            None,
            None,
            None,
        );
        assert!(err.is_err());
        assert_eq!(
            config::get_config(state(&app))
                .panels
                .data_table_azimuth_mode,
            "inout"
        );
    });
}

#[test]
fn test_update_new_line_view_roundtrip() {
    with_config_lock(|| {
        let app = app_with_state();
        config::update_new_line_view_impl(
            state(&app).inner(),
            Some(vec!["length".to_string(), "_azimuth_avg".to_string()]),
            Some(vec!["comment".to_string()]),
            Some(BTreeMap::from([("length".to_string(), 180)])),
        )
        .expect("update new-line view");
        let cfg = config::get_config(state(&app));
        assert_eq!(
            cfg.panels.new_line_column_order,
            vec!["length", "_azimuth_avg"]
        );
        assert_eq!(cfg.panels.new_line_hidden_columns, vec!["comment"]);
        assert_eq!(
            cfg.panels.new_line_column_widths,
            BTreeMap::from([("length".to_string(), 180)])
        );

        // The dialog's layout is its OWN: writing it must not disturb the data
        // table's, which the two commands keep in separate fields.
        assert!(cfg.panels.data_table_shot_column_order.is_empty());
        assert_eq!(
            cfg.panels.data_table_shot_hidden_columns,
            vec![
                "line_id",
                "shot_id",
                "surveyors",
                "explorers",
                "survey_date"
            ]
        );

        // A partial update leaves the fields it omits alone.
        config::update_new_line_view_impl(
            state(&app).inner(),
            None,
            Some(vec!["left".to_string()]),
            None,
        )
        .expect("update new-line view");
        let cfg = config::get_config(state(&app));
        assert_eq!(cfg.panels.new_line_hidden_columns, vec!["left"]);
        assert_eq!(
            cfg.panels.new_line_column_order,
            vec!["length", "_azimuth_avg"],
            "an omitted field keeps its stored value"
        );
    });
}

#[test]
fn test_update_edit_line_view_roundtrip() {
    with_config_lock(|| {
        let app = app_with_state();
        config::update_edit_line_view_impl(
            state(&app).inner(),
            Some(vec!["length".to_string()]),
            Some(vec!["comment".to_string()]),
            Some(BTreeMap::from([("length".to_string(), 190)])),
        )
        .expect("update edit-line view");
        let cfg = config::get_config(state(&app));
        assert_eq!(cfg.panels.edit_line_column_order, vec!["length"]);
        assert_eq!(cfg.panels.edit_line_hidden_columns, vec!["comment"]);
        assert_eq!(
            cfg.panels.edit_line_column_widths,
            BTreeMap::from([("length".to_string(), 190)])
        );

        // Three grids, three disjoint field sets: writing one leaves the others.
        assert!(cfg.panels.new_line_column_order.is_empty());
        assert!(cfg.panels.data_table_shot_column_order.is_empty());

        // Degenerate widths are clamped on the way in, as everywhere else.
        config::update_edit_line_view_impl(
            state(&app).inner(),
            None,
            None,
            Some(BTreeMap::from([
                ("collapsed".to_string(), 0),
                ("runaway".to_string(), 100_000),
            ])),
        )
        .expect("update edit-line view");
        assert_eq!(
            config::get_config(state(&app))
                .panels
                .edit_line_column_widths,
            BTreeMap::from([("collapsed".to_string(), 40), ("runaway".to_string(), 2000),])
        );
    });
}

#[test]
fn test_update_new_line_view_clamps_degenerate_widths() {
    with_config_lock(|| {
        let app = app_with_state();
        config::update_new_line_view_impl(
            state(&app).inner(),
            None,
            None,
            Some(BTreeMap::from([
                ("collapsed".to_string(), 0),
                ("runaway".to_string(), 100_000),
                ("sane".to_string(), 150),
            ])),
        )
        .expect("update new-line view");
        assert_eq!(
            config::get_config(state(&app))
                .panels
                .new_line_column_widths,
            BTreeMap::from([
                ("collapsed".to_string(), 40),
                ("runaway".to_string(), 2000),
                ("sane".to_string(), 150),
            ]),
            "degenerate widths clamp to the renderable range, sane ones pass through"
        );
    });
}

#[test]
fn test_update_data_table_view_clamps_degenerate_widths() {
    with_config_lock(|| {
        let app = app_with_state();
        // A 0-px column renders invisible AND un-resizable (no border left to
        // grab), and a 100000-px one pushes every later column off-screen. Both
        // must be repaired before they reach disk.
        config::update_data_table_view_impl(
            state(&app).inner(),
            None,
            None,
            None,
            None,
            None,
            None,
            Some(BTreeMap::from([
                ("collapsed".to_string(), 0),
                ("runaway".to_string(), 100_000),
                ("sane".to_string(), 150),
            ])),
            Some(BTreeMap::from([("also_collapsed".to_string(), 3)])),
        )
        .expect("update data-table view");
        let cfg = config::get_config(state(&app));
        assert_eq!(
            cfg.panels.data_table_shot_column_widths,
            BTreeMap::from([
                ("collapsed".to_string(), 40),
                ("runaway".to_string(), 2000),
                ("sane".to_string(), 150),
            ]),
            "degenerate widths clamp to the renderable range, sane ones pass through"
        );
        assert_eq!(
            cfg.panels.data_table_station_column_widths,
            BTreeMap::from([("also_collapsed".to_string(), 40)])
        );
    });
}

/// Every field of the Data workspace view round-trips, and a partial write
/// leaves the fields it does not name alone.
#[test]
fn test_update_data_workspace_view_roundtrip() {
    with_config_lock(|| {
        let app = app_with_state();
        let defaults = config::get_config(state(&app)).panels;
        assert_eq!(defaults.data_workspace_tint_mode, "none");
        assert_eq!(defaults.data_workspace_map_pane_width, 480);
        assert!(!defaults.data_workspace_map_pane_open);
        assert!(defaults.data_workspace_line_headers);
        assert!(defaults
            .data_workspace_hidden_columns
            .iter()
            .any(|key| key == "depth"));

        config::update_data_workspace_view_impl(
            state(&app).inner(),
            Some(vec!["comment".to_string(), "length".to_string()]),
            Some(vec!["x".to_string(), "y".to_string()]),
            Some(BTreeMap::from([
                ("comment".to_string(), 320),
                ("length".to_string(), 90),
            ])),
            Some("depth".to_string()),
            Some(true),
            Some(640),
            Some(false),
        )
        .expect("update data workspace view");
        let panels = config::get_config(state(&app)).panels;
        assert_eq!(
            panels.data_workspace_column_order,
            vec!["comment", "length"]
        );
        assert_eq!(panels.data_workspace_hidden_columns, vec!["x", "y"]);
        assert_eq!(
            panels.data_workspace_column_widths,
            BTreeMap::from([("comment".to_string(), 320), ("length".to_string(), 90)])
        );
        assert_eq!(panels.data_workspace_tint_mode, "depth");
        assert!(panels.data_workspace_map_pane_open);
        assert_eq!(panels.data_workspace_map_pane_width, 640);
        assert!(!panels.data_workspace_line_headers);

        // A partial write (just the tint) leaves every other field as it was,
        // and touches no other view's fields.
        config::update_data_workspace_view_impl(
            state(&app).inner(),
            None,
            None,
            None,
            Some("issues".to_string()),
            None,
            None,
            None,
        )
        .expect("partial update");
        let after = config::get_config(state(&app)).panels;
        assert_eq!(after.data_workspace_tint_mode, "issues");
        assert_eq!(after.data_workspace_column_order, vec!["comment", "length"]);
        assert_eq!(after.data_workspace_map_pane_width, 640);
        assert!(after.data_workspace_map_pane_open);
        assert!(!after.data_workspace_line_headers);
        assert_eq!(
            after.data_table_shot_hidden_columns,
            defaults.data_table_shot_hidden_columns
        );

        // An empty hidden list is stored as such ("show all"), not re-defaulted.
        config::update_data_workspace_view_impl(
            state(&app).inner(),
            None,
            Some(Vec::new()),
            None,
            None,
            None,
            None,
            None,
        )
        .expect("show all");
        assert!(config::get_config(state(&app))
            .panels
            .data_workspace_hidden_columns
            .is_empty());
    });
}

/// Hostile input through the partial door: an unknown tint is REJECTED with the
/// whole call (nothing else in it is written), while degenerate widths, pane
/// widths and column keys are REPAIRED on the way in.
#[test]
fn test_update_data_workspace_view_rejects_unknown_tint_and_repairs_the_rest() {
    with_config_lock(|| {
        let app = app_with_state();
        let err = config::update_data_workspace_view_impl(
            state(&app).inner(),
            Some(vec!["length".to_string()]),
            None,
            None,
            Some("rainbow".to_string()),
            Some(true),
            None,
            None,
        );
        assert!(err.is_err(), "an unknown tint must be refused");
        let panels = config::get_config(state(&app)).panels;
        assert!(
            panels.data_workspace_column_order.is_empty(),
            "a refused call writes none of its other fields"
        );
        assert!(!panels.data_workspace_map_pane_open);
        assert_eq!(panels.data_workspace_tint_mode, "none");

        let mut hostile_order: Vec<String> = (0..300).map(|i| format!("col{i}")).collect();
        hostile_order.push(String::new());
        hostile_order.push("z".repeat(129));
        hostile_order.push("col0".to_string());
        config::update_data_workspace_view_impl(
            state(&app).inner(),
            Some(hostile_order),
            Some(vec![
                "x".to_string(),
                String::new(),
                "x".to_string(),
                "q".repeat(500),
            ]),
            Some(BTreeMap::from([
                ("collapsed".to_string(), 0),
                ("runaway".to_string(), u32::MAX),
                (String::new(), 100),
                ("k".repeat(200), 100),
            ])),
            None,
            None,
            Some(u32::MAX),
            None,
        )
        .expect("repairable input is accepted");
        let panels = config::get_config(state(&app)).panels;
        assert_eq!(panels.data_workspace_column_order.len(), 256);
        assert_eq!(panels.data_workspace_column_order[0], "col0");
        assert!(panels
            .data_workspace_column_order
            .iter()
            .all(|k| !k.is_empty() && k.len() <= 128));
        assert_eq!(panels.data_workspace_hidden_columns, vec!["x"]);
        assert_eq!(
            panels.data_workspace_column_widths,
            BTreeMap::from([("collapsed".to_string(), 40), ("runaway".to_string(), 2000),])
        );
        assert_eq!(panels.data_workspace_map_pane_width, 4000);

        config::update_data_workspace_view_impl(
            state(&app).inner(),
            None,
            None,
            None,
            None,
            None,
            Some(0),
            None,
        )
        .expect("a collapsed pane is repaired, not refused");
        assert_eq!(
            config::get_config(state(&app))
                .panels
                .data_workspace_map_pane_width,
            360
        );
    });
}

/// The whole-`Config` door cannot reject, so it repairs: an unknown tint falls
/// back to the default and the pane width is clamped, while a valid value
/// survives the same door.
#[test]
fn test_update_config_repairs_the_data_workspace_view() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let mut cfg = config::get_config(state(&app));
            cfg.panels.data_workspace_tint_mode = "rainbow".to_string();
            cfg.panels.data_workspace_map_pane_width = 9;
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");
            let panels = config::get_config(state(&app)).panels;
            assert_eq!(panels.data_workspace_tint_mode, "none");
            assert_eq!(panels.data_workspace_map_pane_width, 360);

            let mut cfg = config::get_config(state(&app));
            cfg.panels.data_workspace_tint_mode = "distance".to_string();
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");
            assert_eq!(
                config::get_config(state(&app))
                    .panels
                    .data_workspace_tint_mode,
                "distance"
            );
        });
    });
}

/// The column-key LISTS (order + hidden, shot + station) get the same ceiling as
/// the width maps beside them. They used to be written straight through from the
/// renderer with no cap at all: `config.toml` is re-parsed at every launch, so an
/// oversized list is not a one-off cost but a permanent one, and nothing on the
/// load path pruned it either.
///
/// Both doors are checked here because the fix lives in `PanelsConfig::normalize`
/// precisely so it covers both: the partial IPC command AND the whole-`Config`
/// `update_config` (which is also the load path's normalizer).
#[test]
fn test_column_name_lists_are_bounded_on_both_write_paths() {
    // Mirrors MAX_COLUMN_WIDTH_ENTRIES / MAX_COLUMN_KEY_LEN in
    // src-tauri/src/config/column_widths.rs (private to that module).
    const MAX_ENTRIES: usize = 256;
    const OVERSIZE_KEY_LEN: usize = 129;

    // 300 distinct keys, plus the three shapes that must not survive: an empty
    // key, a key too long to name a real grid column, and a duplicate.
    let hostile_order = || {
        let mut names: Vec<String> = (0..300).map(|i| format!("col{i}")).collect();
        names.push(String::new());
        names.push("z".repeat(OVERSIZE_KEY_LEN));
        names.push("col0".to_string());
        names
    };
    let hostile_hidden = || {
        vec![
            "left".to_string(),
            String::new(),
            "left".to_string(),
            "z".repeat(OVERSIZE_KEY_LEN),
        ]
    };
    let assert_bounded = |names: &[String], field: &str| {
        assert!(
            names.len() <= MAX_ENTRIES,
            "{field} kept {} entries, past the {MAX_ENTRIES} cap",
            names.len()
        );
        assert!(
            names
                .iter()
                .all(|n| !n.is_empty() && n.len() < OVERSIZE_KEY_LEN),
            "{field} kept an empty or oversize key: {names:?}"
        );
        let mut sorted = names.to_vec();
        sorted.sort();
        let before = sorted.len();
        sorted.dedup();
        assert_eq!(before, sorted.len(), "{field} kept a duplicate key");
    };

    with_config_lock(|| {
        let app = app_with_state();

        // Door 1: the partial command the frontend actually calls.
        config::update_data_table_view_impl(
            state(&app).inner(),
            Some(hostile_order()),
            Some(hostile_hidden()),
            None,
            None,
            Some(hostile_order()),
            Some(hostile_hidden()),
            None,
            None,
        )
        .expect("update data-table view");
        let panels = config::get_config(state(&app)).panels;
        assert_bounded(&panels.data_table_shot_column_order, "shot_column_order");
        assert_bounded(
            &panels.data_table_shot_hidden_columns,
            "shot_hidden_columns",
        );
        assert_bounded(
            &panels.data_table_station_column_order,
            "station_column_order",
        );
        assert_bounded(
            &panels.data_table_station_hidden_columns,
            "station_hidden_columns",
        );
        // Survivors keep their ORDER - these lists ARE the user's column order,
        // so pruning must never reshuffle what is left.
        assert_eq!(
            panels.data_table_shot_column_order.len(),
            MAX_ENTRIES,
            "the 300 valid keys should truncate to exactly the cap"
        );
        assert_eq!(panels.data_table_shot_column_order[0], "col0");
        assert_eq!(
            panels.data_table_shot_column_order[MAX_ENTRIES - 1],
            "col255"
        );
        assert_eq!(panels.data_table_shot_hidden_columns, vec!["left"]);

        // Same door, the new-line dialog's own lists.
        config::update_new_line_view_impl(
            state(&app).inner(),
            Some(hostile_order()),
            Some(hostile_hidden()),
            None,
        )
        .expect("update new-line view");
        let panels = config::get_config(state(&app)).panels;
        assert_bounded(&panels.new_line_column_order, "new_line_column_order");
        assert_bounded(&panels.new_line_hidden_columns, "new_line_hidden_columns");

        config::update_edit_line_view_impl(
            state(&app).inner(),
            Some(hostile_order()),
            Some(hostile_hidden()),
            None,
        )
        .expect("update edit-line view");
        let panels = config::get_config(state(&app)).panels;
        assert_bounded(&panels.edit_line_column_order, "edit_line_column_order");
        assert_bounded(&panels.edit_line_hidden_columns, "edit_line_hidden_columns");

        // Door 2: the whole-`Config` write, which does no per-field validation of
        // its own and so relies entirely on the normalize pass.
        with_restored_config(&app, || {
            let mut cfg = config::get_config(state(&app));
            cfg.panels.data_table_shot_column_order = hostile_order();
            cfg.panels.data_table_shot_hidden_columns = hostile_hidden();
            cfg.panels.data_table_station_column_order = hostile_order();
            cfg.panels.data_table_station_hidden_columns = hostile_hidden();
            cfg.panels.new_line_column_order = hostile_order();
            cfg.panels.new_line_hidden_columns = hostile_hidden();
            cfg.panels.edit_line_column_order = hostile_order();
            cfg.panels.edit_line_hidden_columns = hostile_hidden();
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");

            let panels = config::get_config(state(&app)).panels;
            assert_bounded(&panels.data_table_shot_column_order, "shot_column_order");
            assert_bounded(
                &panels.data_table_shot_hidden_columns,
                "shot_hidden_columns",
            );
            assert_bounded(
                &panels.data_table_station_column_order,
                "station_column_order",
            );
            assert_bounded(
                &panels.data_table_station_hidden_columns,
                "station_hidden_columns",
            );
            assert_bounded(&panels.new_line_column_order, "new_line_column_order");
            assert_bounded(&panels.new_line_hidden_columns, "new_line_hidden_columns");
            assert_bounded(&panels.edit_line_column_order, "edit_line_column_order");
            assert_bounded(&panels.edit_line_hidden_columns, "edit_line_hidden_columns");
        });
    });
}

/// An angle display mode the PARTIAL command rejects must not sail through the
/// whole-`Config` door. `update_data_table_view_impl` returns `Err` for
/// "sideways", but `update_config` writes a whole `Config` and validated neither
/// mode string - so the same value was refused at one door and persisted cleanly
/// through the other, and the load path never repaired it either.
///
/// The whole-payload door cannot REJECT (it has one field's worth of nothing to
/// report against a 20-block config), so the contract here is repair-to-default,
/// which is also what the frontend already renders for an unknown mode.
#[test]
fn test_update_config_repairs_invalid_angle_modes() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            // Precondition: this is exactly the value the partial door refuses.
            assert!(
                config::update_data_table_view_impl(
                    state(&app).inner(),
                    None,
                    None,
                    Some("sideways".to_string()),
                    None,
                    None,
                    None,
                    None,
                    None,
                )
                .is_err(),
                "precondition: the partial command rejects 'sideways'"
            );

            let mut cfg = config::get_config(state(&app));
            cfg.panels.data_table_azimuth_mode = "sideways".to_string();
            cfg.panels.data_table_inclination_mode = String::new();
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");

            let panels = config::get_config(state(&app)).panels;
            assert_eq!(
                panels.data_table_azimuth_mode, "avg",
                "an invalid azimuth mode must fall back to its documented default"
            );
            assert_eq!(
                panels.data_table_inclination_mode, "off",
                "an invalid inclination mode must fall back to its documented default"
            );

            // The repair must be a repair, not a reset: a VALID non-default mode
            // still has to survive the same door.
            let mut cfg = config::get_config(state(&app));
            cfg.panels.data_table_azimuth_mode = "inout".to_string();
            cfg.panels.data_table_inclination_mode = "avg".to_string();
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");

            let panels = config::get_config(state(&app)).panels;
            assert_eq!(panels.data_table_azimuth_mode, "inout");
            assert_eq!(panels.data_table_inclination_mode, "avg");
        });
    });
}

/// `update_gas_config` is the partial door for the `[gas]` block, and both halves
/// of what makes it correct are asserted here:
///
/// (a) going partial did not skip normalization - `modify_config` still ends in
///     `normalize_except_shortcuts`, so a negative swim speed (which would later
///     divide into `edge_gas` and poison the whole reachability field with +Inf
///     or NaN) is repaired on the way in, exactly as the whole-`Config` door does;
/// (b) the partial semantics that are the entire point of the command - an
///     unrelated `[panels]` value written just before must SURVIVE. The whole-
///     payload write this replaced carried a stale snapshot of every other field
///     and silently reverted whatever landed inside its debounce window.
#[test]
fn test_update_gas_config_normalizes_and_leaves_other_lines_alone() {
    with_config_lock(|| {
        let app = app_with_state();
        // A value inside the 100..500 clamp, so anything other than 321 coming
        // back means the write was lost rather than clamped.
        config::update_panel_sizes_impl(state(&app).inner(), None, None, Some(321), None)
            .expect("update panel sizes");

        let mut gas = config::get_config(state(&app)).gas;
        gas.swim_speed_m_per_min = -1.0;
        // A valid change alongside it, so the test cannot pass by the command
        // being a no-op.
        gas.include_reference_legs = true;
        config::update_gas_config_impl(state(&app).inner(), gas).expect("update gas config");

        let cfg = config::get_config(state(&app));
        assert_eq!(
            cfg.gas.swim_speed_m_per_min, 10.0,
            "a non-positive swim speed must be repaired to the default, not persisted"
        );
        assert!(
            cfg.gas.include_reference_legs,
            "the valid part of the gas payload must land"
        );
        assert_eq!(
            cfg.panels.data_table_height, 321,
            "a partial gas write must not revert an unrelated [panels] value"
        );
    });
}

/// `update_map_palette` is the partial door for `[map_palette]`: it normalizes
/// (an invalid id falls back to the theme palette, pins are deduped) and leaves
/// every other line alone, like `update_gas_config` above.
#[test]
fn test_update_map_palette_normalizes_and_leaves_other_lines_alone() {
    with_config_lock(|| {
        let app = app_with_state();
        config::update_panel_sizes_impl(state(&app).inner(), None, None, Some(321), None)
            .expect("update panel sizes");

        let palette = crate::config::MapPaletteConfig {
            depth: crate::config::PaletteChoiceConfig {
                id: "mpl.viridis".into(),
                reversed: true,
            },
            distance: crate::config::PaletteChoiceConfig {
                id: "NOT a palette".into(),
                reversed: false,
            },
            pinned: vec![
                "mpl.viridis".into(),
                "mpl.viridis".into(),
                "grad.cenote".into(),
            ],
            ..crate::config::MapPaletteConfig::default()
        };
        config::update_map_palette_impl(state(&app).inner(), palette).expect("update palette");

        let cfg = config::get_config(state(&app));
        assert_eq!(cfg.map_palette.depth.id, "mpl.viridis");
        assert!(cfg.map_palette.depth.reversed);
        assert_eq!(
            cfg.map_palette.distance.id,
            crate::config::THEME_PALETTE_ID,
            "an invalid palette id must fall back to the theme palette"
        );
        assert_eq!(cfg.map_palette.pinned, vec!["mpl.viridis", "grad.cenote"]);
        assert_eq!(
            cfg.panels.data_table_height, 321,
            "a partial palette write must not revert an unrelated [panels] value"
        );
    });
}

/// `remember_people` is the partial door for `[people].recent`: the given
/// people move to the front in order, a known identity takes the new spelling,
/// an empty call writes nothing, and other lines are left alone.
#[test]
fn test_remember_people_orders_dedupes_and_leaves_other_lines_alone() {
    use crate::models::Person;
    let person = |name: &str, email: Option<&str>| Person {
        name: name.to_string(),
        email: email.map(str::to_string),
    };
    with_config_lock(|| {
        let app = app_with_state();
        config::update_panel_sizes_impl(state(&app).inner(), None, None, Some(321), None)
            .expect("update panel sizes");

        let stored = config::remember_people_impl(
            state(&app).inner(),
            &[person("Ann", None), person("Bob", Some("bob@x.org"))],
        )
        .expect("remember");
        assert_eq!(
            stored,
            vec![person("Ann", None), person("Bob", Some("bob@x.org"))]
        );

        let stored = config::remember_people_impl(
            state(&app).inner(),
            &[person(" BOB ", Some("Bob@X.org")), person("Cy", None)],
        )
        .expect("remember again");
        assert_eq!(
            stored,
            vec![
                person("BOB", Some("Bob@X.org")),
                person("Cy", None),
                person("Ann", None),
            ],
            "the new spelling wins and moves to the front"
        );

        let unchanged =
            config::remember_people_impl(state(&app).inner(), &[]).expect("empty remember");
        assert_eq!(unchanged, stored);
        let unchanged = config::remember_people_impl(state(&app).inner(), &[person("  ", None)])
            .expect("invalid remember");
        assert_eq!(unchanged, stored);

        let cfg = config::get_config(state(&app));
        assert_eq!(cfg.people.recent, stored);
        assert_eq!(
            cfg.panels.data_table_height, 321,
            "a partial people write must not revert an unrelated [panels] value"
        );
    });
}

/// A whole-config save (Settings) never touches `[people]`: it is built from a
/// snapshot that may predate the last remembered person, or omit the table.
#[test]
fn test_update_config_keeps_the_remembered_people() {
    use crate::models::Person;
    with_config_lock(|| {
        let app = app_with_state();
        let ann = Person {
            name: "Ann".to_string(),
            email: Some("ann@x.org".to_string()),
        };
        config::remember_people_impl(state(&app).inner(), std::slice::from_ref(&ann))
            .expect("remember");

        let mut snapshot = config::get_config(state(&app));
        snapshot.people = crate::config::PeopleConfig::default();
        snapshot.panels.data_table_height = 222;
        config::update_config_impl(state(&app).inner(), snapshot).expect("whole save");

        let cfg = config::get_config(state(&app));
        assert_eq!(cfg.panels.data_table_height, 222, "the whole save applied");
        assert_eq!(cfg.people.recent, vec![ann], "but left [people] alone");
    });
}

/// The recent list never grows past `MAX_RECENT_PEOPLE`; the oldest fall off.
#[test]
fn test_remember_people_caps_the_list() {
    use crate::config::MAX_RECENT_PEOPLE;
    use crate::models::Person;
    with_config_lock(|| {
        let app = app_with_state();
        let many: Vec<Person> = (0..MAX_RECENT_PEOPLE + 10)
            .map(|i| Person {
                name: format!("Person {i}"),
                email: None,
            })
            .collect();
        let stored =
            config::remember_people_impl(state(&app).inner(), &many).expect("remember many");
        assert_eq!(stored.len(), MAX_RECENT_PEOPLE);
        assert_eq!(stored[0].name, "Person 0");
        let newest = Person {
            name: "Newest".to_string(),
            email: None,
        };
        let stored =
            config::remember_people_impl(state(&app).inner(), std::slice::from_ref(&newest))
                .expect("remember one more");
        assert_eq!(stored.len(), MAX_RECENT_PEOPLE);
        assert_eq!(stored[0], newest);
        assert_eq!(
            stored.last().map(|p| p.name.as_str()),
            Some(format!("Person {}", MAX_RECENT_PEOPLE - 2).as_str())
        );
    });
}

#[test]
fn test_get_config_defaults_validation() {
    // Same isolation as above: defaults must not depend on the real config.
    with_config_lock(|| {
        let app = app_with_state();
        let cfg = config::get_config(state(&app));
        assert_eq!(cfg.validation.warn_shot_length_min, 0.3);
        assert_eq!(cfg.validation.warn_shot_length_max, 50.0);
    });
}

/// The `[general]` collections are writable through the whole-`Config` door and
/// nothing pruned them: `onboarding_completed_flows` was deduped but uncapped,
/// `locale` was checked only for emptiness, and `recent_projects` was not touched
/// at all while its own `recent_projects_max` was unclamped. `config.toml` is
/// re-parsed at every launch, so one oversized write is re-read forever.
///
/// The same unbounded-growth shape `normalize_column_names` was written to close,
/// asserted at the same door, and against the PERSISTED value rather than the
/// in-memory one - the caps only matter if they reach disk.
#[test]
fn test_update_config_caps_general_collections() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let mut cfg = config::get_config(state(&app));
            cfg.general.onboarding_completed_flows =
                (0..100_000).map(|i| format!("flow-{i}")).collect();
            cfg.general.locale = "e".repeat(10_000);
            // Large, but still inside i64 and therefore still serializable to
            // TOML. `usize::MAX` would also fail this door - it overflows TOML's
            // integer and the save errors out before any of these assertions are
            // reached - which is a different (and quieter) consequence of the
            // same missing clamp, covered by the unit test in `config::tests`.
            cfg.general.recent_projects_max = 1_000_000;
            cfg.general.recent_projects = (0..100_000)
                .map(|i| PathBuf::from(format!("/caves/{i}.stalx")))
                .collect();
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");

            let general = config::get_config(state(&app)).general;
            assert!(
                general.onboarding_completed_flows.len() <= 256,
                "100k flow ids reached the config: {}",
                general.onboarding_completed_flows.len()
            );
            assert_eq!(
                general.locale, "system",
                "an unusable locale tag must be repaired to its default before it is persisted"
            );
            assert!(
                general.recent_projects_max <= 256,
                "recent_projects_max reached the config unclamped: {}",
                general.recent_projects_max
            );
            assert_eq!(
                general.recent_projects.len(),
                general.recent_projects_max,
                "the recents list must obey the clamped maximum"
            );
        });
    });
}

#[test]
fn test_update_config_roundtrip_auto_save() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let mut cfg = config::get_config(state(&app));
            cfg.general.auto_save = false;
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");
            let updated = config::get_config(state(&app));
            assert!(!updated.general.auto_save);
        });
    });
}

#[test]
fn test_update_config_roundtrip_recent_projects() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let mut cfg = config::get_config(state(&app));
            cfg.general.recent_projects = vec![PathBuf::from("/tmp/example.stalx")];
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");
            let updated = config::get_config(state(&app));
            assert_eq!(updated.general.recent_projects.len(), 1);
            assert!(updated
                .general
                .recent_projects
                .first()
                .unwrap()
                .to_string_lossy()
                .contains("example.stalx"));
        });
    });
}

#[test]
fn test_update_panel_sizes_lines_only() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let before = config::get_config(state(&app));
            config::update_panel_sizes(state(&app), Some(333), None, None, None).unwrap();
            let after = config::get_config(state(&app));
            assert_eq!(after.panels.sections_panel_width, 333);
            assert_eq!(
                after.panels.detail_panel_width,
                before.panels.detail_panel_width
            );
            assert_eq!(
                after.panels.data_table_height,
                before.panels.data_table_height
            );
        });
    });
}

#[test]
fn test_update_panel_sizes_detail_only() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let before = config::get_config(state(&app));
            config::update_panel_sizes(state(&app), None, Some(444), None, None).unwrap();
            let after = config::get_config(state(&app));
            assert_eq!(after.panels.detail_panel_width, 444);
            assert_eq!(
                after.panels.sections_panel_width,
                before.panels.sections_panel_width
            );
            assert_eq!(
                after.panels.data_table_height,
                before.panels.data_table_height
            );
        });
    });
}

#[test]
fn test_update_panel_sizes_data_only() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let before = config::get_config(state(&app));
            // IN-RANGE on purpose (`data_table_height` is clamped to 100..500).
            // This test is about the PARTIAL semantics - only the field passed is
            // touched - so it must not also be straddling the clamp. It used to
            // pass 555 and assert 555 came back, which quietly encoded the old
            // "the write path normalizes nothing" behaviour as the spec: the value
            // reached disk out of range and was repaired on the NEXT load instead.
            // Clamping on the way in is covered by its own test below.
            config::update_panel_sizes(state(&app), None, None, Some(400), None).unwrap();
            let after = config::get_config(state(&app));
            assert_eq!(after.panels.data_table_height, 400);
            assert_eq!(
                after.panels.sections_panel_width,
                before.panels.sections_panel_width
            );
            assert_eq!(
                after.panels.detail_panel_width,
                before.panels.detail_panel_width
            );
        });
    });
}

#[test]
fn test_update_panel_sizes_all() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            // All four IN RANGE (150..400, 200..500, 100..500, 280..900) - see
            // the note in `test_update_panel_sizes_data_only`. The old 111 for a
            // field with a 150 floor made this assert that an out-of-range value
            // survives.
            config::update_panel_sizes(state(&app), Some(200), Some(222), Some(333), Some(600))
                .unwrap();
            let after = config::get_config(state(&app));
            assert_eq!(after.panels.sections_panel_width, 200);
            assert_eq!(after.panels.detail_panel_width, 222);
            assert_eq!(after.panels.data_table_height, 333);
            assert_eq!(after.panels.wizard_map_panel_width, 600);
        });
    });
}

/// The behaviour the two tests above USED to contradict: a partial panel-size
/// write is repaired on the way in, not left for the next load to fix.
///
/// Worth its own test rather than folding it into those: they are about the
/// partial semantics (only the field you pass moves), and a fixture that
/// straddles the clamp cannot show both things at once - which is how it went
/// wrong the first time.
#[test]
fn test_update_panel_sizes_clamps_out_of_range_values() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            // Below the 150 floor, above the 500 ceiling.
            config::update_panel_sizes(state(&app), Some(1), None, Some(9999), Some(9999)).unwrap();
            let after = config::get_config(state(&app));
            assert_eq!(after.panels.sections_panel_width, 150);
            assert_eq!(after.panels.data_table_height, 500);
            // The wizard map column clamps to 280..900, not 100..500.
            assert_eq!(after.panels.wizard_map_panel_width, 900);
        });
    });
}

#[test]
fn test_update_panel_sizes_none_keeps_values() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let before = config::get_config(state(&app));
            config::update_panel_sizes(state(&app), None, None, None, None).unwrap();
            let after = config::get_config(state(&app));
            assert_eq!(
                after.panels.sections_panel_width,
                before.panels.sections_panel_width
            );
            assert_eq!(
                after.panels.detail_panel_width,
                before.panels.detail_panel_width
            );
            assert_eq!(
                after.panels.data_table_height,
                before.panels.data_table_height
            );
        });
    });
}

#[test]
fn test_update_panel_layout_partial() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let before = config::get_config(state(&app));
            // Update only the sections panel: close it + switch to hover.
            config::update_panel_layout(
                state(&app),
                Some(false),
                Some("hover".to_string()),
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let after = config::get_config(state(&app));
            assert!(!after.panels.sections_panel_open);
            assert_eq!(after.panels.sections_panel_mode, "hover");
            // Other panels untouched.
            assert_eq!(
                after.panels.detail_panel_open,
                before.panels.detail_panel_open
            );
            assert_eq!(after.panels.data_table_mode, before.panels.data_table_mode);
        });
    });
}

#[test]
fn test_update_panel_layout_rejects_invalid_mode() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let result = config::update_panel_layout(
                state(&app),
                None,
                Some("nope".to_string()),
                None,
                None,
                None,
                None,
            );
            assert!(result.is_err());
            // A rejected mode must not have mutated config.
            let after = config::get_config(state(&app));
            assert_eq!(after.panels.sections_panel_mode, "pin");
        });
    });
}

#[test]
fn test_save_display_setting_then_get() {
    let app = app_with_state();
    config::save_display_setting_impl(state(&app).inner(), "k1".to_string(), "v1".to_string())
        .unwrap();
    let value = state(&app).get_display_setting("k1").unwrap();
    assert_eq!(value, Some("v1".to_string()));
}

#[test]
fn test_save_display_setting_overwrites() {
    let app = app_with_state();
    config::save_display_setting_impl(state(&app).inner(), "k2".to_string(), "v1".to_string())
        .unwrap();
    config::save_display_setting_impl(state(&app).inner(), "k2".to_string(), "v2".to_string())
        .unwrap();
    let value = state(&app).get_display_setting("k2").unwrap();
    assert_eq!(value, Some("v2".to_string()));
}

#[test]
fn test_get_display_setting_missing_returns_none() {
    let app = app_with_state();
    let value = state(&app).get_display_setting("missing").unwrap();
    assert_eq!(value, None);
}

#[test]
fn test_load_display_settings_empty_default() {
    let app = app_with_state();
    let values = config::load_display_settings(state(&app)).unwrap();
    assert!(values.is_empty());
}

#[test]
fn test_load_display_settings_returns_all() {
    let app = app_with_state();
    config::save_display_setting_impl(state(&app).inner(), "k1".to_string(), "v1".to_string())
        .unwrap();
    config::save_display_setting_impl(state(&app).inner(), "k2".to_string(), "v2".to_string())
        .unwrap();
    let values = config::load_display_settings(state(&app)).unwrap();
    assert_eq!(values.len(), 2);
    assert_eq!(values.get("k1").cloned(), Some("v1".to_string()));
    assert_eq!(values.get("k2").cloned(), Some("v2".to_string()));
}

// === History commands ===

#[test]
fn test_can_undo_false_initial() {
    let app = app_with_state();
    assert!(!history::can_undo(state(&app)));
}

#[test]
fn test_can_redo_false_initial() {
    let app = app_with_state();
    assert!(!history::can_redo(state(&app)));
}

#[test]
fn test_undo_fails_when_empty() {
    // No project open: refused (the station-graph core names the reason; 0.6.0
    // said "Nothing to undo" here too).
    let app = app_with_state();
    let result = history::undo(state(&app));
    assert_failure_contains(&result, "No project open");
    // A project with an empty stack: nothing to undo.
    create_project(&app);
    let result = history::undo(state(&app));
    assert_failure_contains(&result, "Nothing to undo");
}

#[test]
fn test_redo_fails_when_empty() {
    let app = app_with_state();
    let result = history::redo(state(&app));
    assert_failure_contains(&result, "No project open");
    create_project(&app);
    let result = history::redo(state(&app));
    assert_failure_contains(&result, "Nothing to redo");
}

#[test]
fn test_can_undo_true_after_create_line() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    assert!(history::can_undo(state(&app)));
}

#[test]
fn test_undo_removes_line() {
    let app = app_with_state();
    create_project(&app);
    let line_id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let undo_result = history::undo(state(&app));
    assert_success(&undo_result);
    let line = get_line(state(&app), line_id);
    assert!(line.is_none());
}

#[test]
fn test_can_redo_true_after_undo() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let _ = history::undo(state(&app));
    assert!(history::can_redo(state(&app)));
}

#[test]
fn test_redo_restores_line() {
    let app = app_with_state();
    create_project(&app);
    let _line_id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let _ = history::undo(state(&app));
    let redo_result = history::redo(state(&app));
    assert_success(&redo_result);
    let project_state = get_project_state(&app).expect("project state");
    assert_eq!(project_state.project.lines.len(), 1);
}

#[test]
fn test_undo_to_fails_when_index_out_of_bounds() {
    let app = app_with_state();
    create_project(&app);
    // Create one line - only 1 item in undo stack
    create_line_with_shots(&app, vec![shot_data(1.0)]);

    // Index 0 should work (1 item), but index 1 should fail
    let result = history::undo_to(1, state(&app));
    assert!(!result.success);
    assert!(result.error.unwrap().contains("Invalid undo index"));
}

#[test]
fn test_undo_to_index_0_undoes_one_operation() {
    let app = app_with_state();
    create_project(&app);
    let line_id = create_line_with_shots(&app, vec![shot_data(1.0)]);

    // Undo to index 0 should undo just the most recent action
    let result = history::undo_to(0, state(&app));
    assert_success(&result);

    // Line should be removed
    let line = get_line(state(&app), line_id);
    assert!(line.is_none());
}

#[test]
fn test_undo_to_index_2_undoes_three_operations() {
    let app = app_with_state();
    create_project(&app);

    // Create 3 lines (3 undo entries)
    let _line_1 = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let _line_2 = create_line_with_shots(&app, vec![shot_data(2.0)]);
    let _line_3 = create_line_with_shots(&app, vec![shot_data(3.0)]);

    // Verify we have 3 lines
    let project_state = get_project_state(&app).expect("project state");
    assert_eq!(project_state.project.lines.len(), 3);

    // Undo to index 2 should undo all 3 lines (indices 0, 1, 2)
    let result = history::undo_to(2, state(&app));
    assert_success(&result);

    // All lines should be removed
    let project_state = get_project_state(&app).expect("project state");
    assert_eq!(project_state.project.lines.len(), 0);
}

#[test]
fn test_redo_to_fails_when_index_out_of_bounds() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    // Undo to create a redo entry
    let _ = history::undo(state(&app));

    // Index 0 should work (1 item), but index 1 should fail
    let result = history::redo_to(1, state(&app));
    assert!(!result.success);
    assert!(result.error.unwrap().contains("Invalid redo index"));
}

#[test]
fn test_redo_to_index_0_redoes_one_operation() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let _ = history::undo(state(&app));

    // Verify line is gone
    let project_state = get_project_state(&app).expect("project state");
    assert_eq!(project_state.project.lines.len(), 0);

    // Redo to index 0 should redo just the most recent undone action
    let result = history::redo_to(0, state(&app));
    assert_success(&result);

    // Line should be restored
    let project_state = get_project_state(&app).expect("project state");
    assert_eq!(project_state.project.lines.len(), 1);
}

#[test]
fn test_redo_to_index_2_redoes_three_operations() {
    let app = app_with_state();
    create_project(&app);

    // Create 3 lines
    let _line_1 = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let _line_2 = create_line_with_shots(&app, vec![shot_data(2.0)]);
    let _line_3 = create_line_with_shots(&app, vec![shot_data(3.0)]);

    // Undo all 3
    let _ = history::undo_to(2, state(&app));

    // Verify all lines are gone
    let project_state = get_project_state(&app).expect("project state");
    assert_eq!(project_state.project.lines.len(), 0);

    // Redo to index 2 should redo all 3 lines (indices 0, 1, 2)
    let result = history::redo_to(2, state(&app));
    assert_success(&result);

    // All lines should be restored
    let project_state = get_project_state(&app).expect("project state");
    assert_eq!(project_state.project.lines.len(), 3);
}

#[test]
fn test_undo_to_fails_when_stack_empty() {
    let app = app_with_state();
    // No project or actions
    let result = history::undo_to(0, state(&app));
    assert_failure_contains(&result, "No project open");
    // A project, but no actions
    create_project(&app);
    let result = history::undo_to(0, state(&app));
    assert_failure_contains(&result, "Invalid undo index");
}

#[test]
fn test_redo_to_fails_when_stack_empty() {
    let app = app_with_state();
    // No project or actions, so no redo available
    let result = history::redo_to(0, state(&app));
    assert_failure_contains(&result, "No project open");
    create_project(&app);
    let result = history::redo_to(0, state(&app));
    assert_failure_contains(&result, "Invalid redo index");
}

// === Project commands ===

#[test]
fn test_get_project_state_none_when_no_project() {
    let app = app_with_state();
    assert!(get_project_state(&app).is_none());
}

fn unwrap_raw_response(resp: tauri::ipc::Response) -> Vec<u8> {
    use tauri::ipc::{InvokeResponseBody, IpcResponse};
    match resp.body().expect("raw body") {
        InvokeResponseBody::Raw(bytes) => Some(bytes),
        InvokeResponseBody::Json(_) => None,
    }
    .expect("expected raw binary response")
}

#[test]
fn test_get_project_state_binary_empty_when_no_project_and_matches_open_project() {
    let app = app_with_state();
    let empty_resp =
        tauri::async_runtime::block_on(project::get_project_state_binary(app.handle().clone()))
            .expect("binary refresh without open project");
    let empty_bytes = unwrap_raw_response(empty_resp);
    assert!(
        empty_bytes.is_empty(),
        "no open project must return 0 bytes"
    );

    create_project(&app);
    create_line_with_shots(
        &app,
        vec![
            shot_data_with_depth(10.0, 5.0, 6.0),
            shot_data_with_depth(10.0, 6.0, 8.0),
        ],
    );

    let resp =
        tauri::async_runtime::block_on(project::get_project_state_binary(app.handle().clone()))
            .expect("binary refresh with open project");
    let bytes = unwrap_raw_response(resp);
    let expected = state(&app)
        .project_state_binary()
        .expect("encode binary")
        .expect("open project bytes");
    assert!(!bytes.is_empty());
    assert_eq!(bytes, expected);
}

#[test]
fn test_get_adjusted_stations_binary_empty_and_matches_json_coords() {
    let app = app_with_state();
    let empty_resp =
        tauri::async_runtime::block_on(project::get_adjusted_stations_binary(app.handle().clone()))
            .expect("adjusted binary without open project");
    let empty_bytes = unwrap_raw_response(empty_resp);
    assert!(empty_bytes.is_empty());

    create_project(&app);
    let line_id = create_line_with_shots(
        &app,
        vec![
            shot_data_with_depth(10.0, 5.0, 6.0),
            shot_data_with_depth(10.0, 6.0, 7.0),
            shot_data_with_depth(10.0, 7.0, 8.0),
        ],
    );
    assert_success(&state(&app).execute(Command::CreateLoopClosure {
        station_a: StationRef::new(LineId::from(line_id), 0),
        station_b: StationRef::new(LineId::from(line_id), 3),
        closure_strategy: ClosureStrategy::Batch,
        keep: None,
        renames: None,
    }));

    let json_adjusted = state(&app)
        .get_adjusted_stations()
        .expect("adjusted stations");
    let resp =
        tauri::async_runtime::block_on(project::get_adjusted_stations_binary(app.handle().clone()))
            .expect("adjusted binary with open project");
    let bytes = unwrap_raw_response(resp);
    assert_eq!(bytes.len(), json_adjusted.len() * 3 * 8);
    for (i, station) in json_adjusted.iter().enumerate() {
        let base = i * 24;
        let x = f64::from_le_bytes(bytes[base..base + 8].try_into().unwrap());
        let y = f64::from_le_bytes(bytes[base + 8..base + 16].try_into().unwrap());
        let z = f64::from_le_bytes(bytes[base + 16..base + 24].try_into().unwrap());
        assert_eq!(x.to_bits(), station.coordinates.x.to_bits());
        assert_eq!(y.to_bits(), station.coordinates.y.to_bits());
        assert_eq!(z.to_bits(), station.coordinates.z.to_bits());
    }
}

/// The depth stats the frontend gets are the ABSOLUTE station range, matching
/// the station z on the very same payload - not the per-line delta walk that
/// reported 0..3 for a survey that never leaves 5..8 m (#481).
#[test]
fn test_get_project_state_depth_stats_match_station_z() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(
        &app,
        vec![
            shot_data_with_depth(10.0, 5.0, 6.0),
            shot_data_with_depth(10.0, 6.0, 8.0),
        ],
    );

    let project_state = get_project_state(&app).expect("project state");
    let depths: Vec<f64> = project_state
        .stations
        .iter()
        .map(|s| s.coordinates.z)
        .collect();
    assert_eq!(depths, vec![5.0, 6.0, 8.0]);
    assert_eq!(project_state.stats.min_depth, 5.0);
    assert_eq!(project_state.stats.max_depth, 8.0);
}

#[test]
fn test_close_project_clears_state() {
    let app = app_with_state();
    create_project(&app);
    assert_success(&project::close_project_impl(
        state(&app).inner(),
        project::CloseLock::Release,
        None,
    ));
    assert!(get_project_state(&app).is_none());
}

#[test]
fn test_save_project_fails_when_no_project() {
    let app = app_with_state();
    let result =
        project::save_project_impl(state(&app).inner(), Some(PathBuf::from("/tmp/nope.stalx")));
    assert_failure_contains(&result, "No project open");
}

#[test]
fn test_open_project_fails_when_missing() {
    let app = app_with_state();
    let result = open_project(state(&app), PathBuf::from("/tmp/missing.stalx"));
    assert_failure_contains(&result, "File not found");
}

#[test]
fn test_save_project_creates_stalx_extension() {
    with_config_lock(|| {
        let app = app_with_state();
        create_project(&app);
        let dir = TempDir::new().unwrap();
        let raw_path = dir.path().join("project_data");
        let result = project::save_project_impl(state(&app).inner(), Some(raw_path));
        assert_success(&result);
        let saved_path = dir.path().join("project_data.stalx");
        assert!(saved_path.exists());
    });
}

#[test]
fn test_open_project_loads_saved_project() {
    with_config_lock(|| {
        let app = app_with_state();
        create_project(&app);
        let dir = TempDir::new().unwrap();
        let saved_path = save_project_to_temp(&app, &dir);

        let app2 = app_with_state();
        let result = open_project(state(&app2), saved_path);
        assert_success(&result);
        let project_state = get_project_state(&app2).expect("project state");
        assert_eq!(project_state.project.name, "Test Cave");
    });
}

#[test]
fn test_project_lifecycle_persists_undo_and_state() {
    with_config_lock(|| {
        let app = app_with_state();
        create_project(&app);
        let line_a = create_line_with_shots(&app, vec![shot_data(10.0), shot_data(5.0)]);
        let line_b = create_line_with_shots(&app, vec![shot_data(7.0)]);

        let merge_result = station::merge_stations(
            state(&app),
            StationRef::new(line_a, 0),
            StationRef::new(line_b, 0),
            None,
            None,
        );
        assert_success(&merge_result);

        let gps = GpsCoordinates::new(10.0, 20.0, 0.0).unwrap();
        let datum_result =
            station::set_zero_datum(state(&app), StationRef::new(line_a, 0), gps, None, None);
        assert_success(&datum_result);

        let updates = ShotUpdates {
            length: Some(12.5),
            comment: Some(Some("recalc".to_string())),
            ..Default::default()
        };
        let update_result = shot::update_shot(state(&app), line_a, 0, updates);
        assert_success(&update_result);

        let undo_before = history::get_undo_stack(state(&app));
        assert!(!undo_before.is_empty());
        assert_eq!(undo_before[0].command_type, "update_shot");

        let dir = TempDir::new().unwrap();
        let saved_path = save_project_to_temp(&app, &dir);

        // Wait for background undo persistence thread to complete
        std::thread::sleep(std::time::Duration::from_millis(200));

        assert_success(&project::close_project_impl(
            state(&app).inner(),
            project::CloseLock::Release,
            None,
        ));
        let open_result = open_project(state(&app), saved_path);
        assert_success(&open_result);

        let project_state = get_project_state(&app).expect("project state");
        assert_eq!(project_state.project.lines.len(), 2);
        assert_eq!(project_state.project.station_merges.len(), 1);
        assert_eq!(project_state.project.zero_datums.len(), 1);

        let line = project_state
            .project
            .lines
            .iter()
            .find(|line| line.id == line_a)
            .expect("line a");
        assert!((line.shots[0].length - 12.5).abs() < f64::EPSILON);
        assert_eq!(line.shots[0].comment.as_deref(), Some("recalc"));

        let undo_after = history::get_undo_stack(state(&app));
        assert_eq!(undo_after.len(), undo_before.len());
        assert_eq!(undo_after[0].command_type, "update_shot");
    });
}

#[test]
fn test_get_project_state_emits_positional_wire_refs() {
    with_config_lock(|| {
        let app = app_with_state();
        create_project(&app);
        let line_a = create_line_with_shots(&app, vec![shot_data(10.0), shot_data(5.0)]);
        let line_b = create_line_with_shots(&app, vec![shot_data(7.0)]);
        // Merge two AfterShot stations across lines so the wire form must
        // resolve a non-trivial positional index.
        assert_success(&station::merge_stations(
            state(&app),
            StationRef::new(line_a, 1),
            StationRef::new(line_b, 1),
            None,
            None,
        ));

        let project_state = get_project_state(&app).expect("project state");

        // The IPC payload (ProjectState) must carry the positional StationRef
        // wire shape: `station_index` present, no StationKey `anchor`.
        let ipc = serde_json::to_value(&project_state).unwrap();
        let merge = &ipc["project"]["station_merges"][0];
        assert!(
            merge["station_a"]["station_index"].is_number(),
            "wire merge endpoint must expose station_index, got: {merge}"
        );
        assert!(
            merge["station_a"].get("anchor").is_none(),
            "wire merge endpoint must NOT expose the StationKey anchor, got: {merge}"
        );

        // The two encodings diverge by design: only the IPC view is
        // positional. The model names a junction by its Station ID (one
        // station on both lines), never by a slot.
        let model = state(&app).get_project_state().unwrap();
        let raw = serde_json::to_string(&model).unwrap();
        assert!(
            !raw.contains("station_index"),
            "the survey model must not carry positional slots"
        );
        let junction = model.station_at(StationRef::new(line_a, 1)).unwrap();
        assert_eq!(model.station_at(StationRef::new(line_b, 1)), Some(junction));
        assert_eq!(
            merge["station_a"]["station_index"].as_u64(),
            Some(1),
            "the wire names the junction by its slot on each line"
        );
    });
}

#[test]
#[cfg(target_os = "linux")]
fn test_open_project_updates_recent_projects_when_config_save_fails() {
    use std::os::unix::fs::PermissionsExt;

    // Skip when running as root - file permission restrictions don't apply to UID 0
    if unsafe { libc::geteuid() } == 0 {
        eprintln!("Skipping: test requires non-root (chmod 555 has no effect as root)");
        return;
    }

    // Resolve the config path for REAL rather than into this thread's own temp
    // dir: this test drives config_path() itself by pointing XDG_CONFIG_HOME at
    // a read-only dir to force a save failure. The env is process-wide, so the
    // guard also serializes against the other real-resolution tests.
    let _config_guard = crate::test_helpers::real_config_resolution();
    {
        let readonly_dir = TempDir::new().unwrap();
        let mut perms = fs::metadata(readonly_dir.path()).unwrap().permissions();
        perms.set_mode(0o555);
        fs::set_permissions(readonly_dir.path(), perms).unwrap();

        let _env_guard = EnvVarGuard::set("XDG_CONFIG_HOME", readonly_dir.path().to_str().unwrap());

        let app = app_with_state();
        let project_dir = TempDir::new().unwrap();
        let project_path = project_dir.path().join("config-fail.stalx");

        let mut project = Project::new("Config Fail", None);
        add_free_line(&mut project, LineMeta::default(), vec![shot_data(1.0)], 0.0);
        write_v2(&project, &project_path);

        let result = open_project(state(&app), project_path.clone());
        assert_success(&result);

        let cfg = config::get_config(state(&app));
        assert_eq!(cfg.general.recent_projects.first(), Some(&project_path));

        let config_path = crate::config::Config::config_path().unwrap();
        assert!(
            !config_path.exists(),
            "config file should not be written when config dir is read-only"
        );

        // Reset permissions so TempDir can clean up.
        let mut perms = fs::metadata(readonly_dir.path()).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(readonly_dir.path(), perms).unwrap();

        // The same path is already first in memory. Persist it now that the
        // directory is writable again, even though the list did not change.
        assert_success(&open_project(state(&app), project_path.clone()));
        let saved = crate::config::Config::load_from_path(&config_path).unwrap();
        assert_eq!(saved.general.recent_projects.first(), Some(&project_path));
    }
}

/// macOS sibling of the Linux test above. On macOS the `directories` crate ignores
/// XDG_CONFIG_HOME, deriving paths from $HOME instead. We override HOME to a
/// read-only temp dir so config.save() fails, then verify in-memory state is
/// still updated.
#[test]
#[cfg(target_os = "macos")]
fn test_open_project_updates_recent_projects_when_config_save_fails_macos() {
    use std::os::unix::fs::PermissionsExt;

    if unsafe { libc::geteuid() } == 0 {
        eprintln!("Skipping: test requires non-root (chmod 555 has no effect as root)");
        return;
    }

    // Real resolution (not this thread's temp dir): drives config_path() via HOME.
    let _config_guard = crate::test_helpers::real_config_resolution();
    {
        let readonly_dir = TempDir::new().unwrap();
        let mut perms = fs::metadata(readonly_dir.path()).unwrap().permissions();
        perms.set_mode(0o555);
        fs::set_permissions(readonly_dir.path(), perms).unwrap();

        // On macOS, directories crate uses ~/Library/Application Support/...
        // Setting HOME to a read-only dir makes create_dir_all fail for config save.
        let _env_guard = EnvVarGuard::set("HOME", readonly_dir.path().to_str().unwrap());

        let app = app_with_state();
        let project_dir = TempDir::new().unwrap();
        let project_path = project_dir.path().join("config-fail.stalx");

        let mut project = Project::new("Config Fail", None);
        add_free_line(&mut project, LineMeta::default(), vec![shot_data(1.0)], 0.0);
        write_v2(&project, &project_path);

        let result = open_project(state(&app), project_path.clone());
        assert_success(&result);

        let cfg = config::get_config(state(&app));
        assert_eq!(cfg.general.recent_projects.first(), Some(&project_path));

        let config_path = crate::config::Config::config_path().unwrap();
        assert!(
            !config_path.exists(),
            "config file should not be written when HOME points to a read-only dir"
        );

        // Reset permissions so TempDir can clean up.
        let mut perms = fs::metadata(readonly_dir.path()).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(readonly_dir.path(), perms).unwrap();
    }
}

#[test]
fn test_open_project_updates_recent_projects_order_and_truncates() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let mut cfg = config::get_config(state(&app));
            cfg.general.recent_projects_max = 2;
            cfg.general.recent_projects = Vec::new();
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");

            let dir = TempDir::new().unwrap();
            let path_a = dir.path().join("a.stalx");
            let path_b = dir.path().join("b.stalx");
            let path_c = dir.path().join("c.stalx");

            for (path, name) in [(&path_a, "A"), (&path_b, "B"), (&path_c, "C")] {
                let mut project = Project::new(name, None);
                add_free_line(&mut project, LineMeta::default(), vec![shot_data(1.0)], 0.0);
                write_v2(&project, path);
            }

            assert_success(&open_project(state(&app), path_a));
            assert_success(&open_project(state(&app), path_b.clone()));
            assert_success(&open_project(state(&app), path_c.clone()));

            let cfg = config::get_config(state(&app));
            assert_eq!(
                cfg.general.recent_projects,
                vec![path_c.clone(), path_b.clone()]
            );

            assert_success(&open_project(state(&app), path_b.clone()));
            let cfg = config::get_config(state(&app));
            assert_eq!(cfg.general.recent_projects, vec![path_b, path_c]);
        });
    });
}

#[test]
fn test_save_project_persists_lines() {
    with_config_lock(|| {
        let app = app_with_state();
        create_project(&app);
        create_line_with_shots(&app, vec![shot_data(1.0)]);
        let dir = TempDir::new().unwrap();
        let saved_path = save_project_to_temp(&app, &dir);

        let app2 = app_with_state();
        let _ = open_project(state(&app2), saved_path);
        let project_state = get_project_state(&app2).expect("project state");
        assert_eq!(project_state.project.lines.len(), 1);
    });
}

#[test]
fn test_save_project_fails_when_output_is_directory() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let blocked = dir.path().join("blocked.stalx");
            fs::create_dir_all(&blocked).unwrap();

            let result = project::save_project_impl(state(&app).inner(), Some(blocked.clone()));
            assert_failure_contains(&result, "Failed to save");

            let temp_path = blocked.with_extension("stalx.tmp");
            assert!(!temp_path.exists());

            let project_state = state(&app).inner().get_project_state().unwrap();
            assert!(project_state.file_path.is_none());
        });
    });
}

// #92: importing into a never-saved (deferred) project must durably persist it -
// write the .stalx and add it to Recent Projects - at the `import_lines`
// command every import path funnels through, so the fix survives changes to the
// import UI. Guards the backend chokepoint (PR #104).
#[test]
fn test_import_lines_persists_deferred_new_project() {
    with_config_lock(|| {
        let app = app_with_state();
        let dir = TempDir::new().unwrap();
        let project_path = dir.path().join("new-import.stalx");

        // A deferred project: its save path is known but it has never been written
        // (the AppState database handle stays None).
        let mut project = Project::new("New Import".to_string(), None);
        project.file_path = Some(project_path.clone());
        state(&app).inner().set_project_for_tests(project);
        state(&app)
            .inner()
            .set_initial_save_deferred_for_tests(true);
        assert!(
            state(&app).initial_save_deferred(),
            "precondition: project must be deferred (never saved)"
        );
        assert!(
            !project_path.exists(),
            "precondition: .stalx must not exist yet"
        );

        // Import one origin-placed line through the command.
        let lines = vec![crate::models::ImportLineConfig {
            cave_section: None,
            reverse: false,
            line_index: 0,
            name: Some("Imported".to_string()),
            surveyor: None,
            date: None,
            color: "#ff0000".to_string(),
            direction: None,
            quality: 1.0,
            shots: vec![shot_data(5.0)],
            station_comments: Vec::new(),
            station_names: Vec::new(),
            station_external: Vec::new(),
            placement: crate::models::ImportPlacement::Origin,
            azimuth_reference: None,
            explorers: None,
            override_date: None,
            surveyors: None,
            landed_warnings: Vec::new(),
        }];
        let result =
            import::import_lines(state(&app), lines, None, None, None, None, None, None, None);
        assert_success(&result);

        // The command resolved the deferred save: file on disk + in Recent Projects.
        assert!(
            project_path.exists(),
            "import must write the deferred project to disk"
        );
        let cfg = config::get_config(state(&app));
        assert_eq!(cfg.general.recent_projects.first(), Some(&project_path));
        assert!(
            !state(&app).initial_save_deferred(),
            "project should no longer be deferred after the import-triggered save"
        );

        let receipt = result
            .import_receipt
            .as_ref()
            .expect("import must attach an import receipt");
        assert_eq!(receipt.lines_imported, 1);
        assert_eq!(receipt.shot_count, 1);
    });
}

/// #674: `add_project_file` is an import door too - into a never-saved project
/// it resolves the deferred save, and its result carries exactly the added
/// line ids (the orphan-placement input) plus a receipt.
#[test]
fn test_add_project_file_reports_added_lines_and_persists_deferred_project() {
    with_config_lock(|| {
        let app = app_with_state();
        let dir = TempDir::new().unwrap();
        let project_path = dir.path().join("new-add.stalx");
        let mut project = Project::new("New Add".to_string(), None);
        project.file_path = Some(project_path.clone());
        state(&app).inner().set_project_for_tests(project);
        state(&app)
            .inner()
            .set_initial_save_deferred_for_tests(true);

        let mut source = Project::new("Source", None);
        add_free_line(
            &mut source,
            meta("Added"),
            vec![shot_data(5.0), shot_data(6.0)],
            0.0,
        );
        let source_path = dir.path().join("source.stalx");
        write_v2(&source, &source_path);

        // Through the async command itself, so the blocking-thread handoff is
        // what is tested; that thread resolves its own temp config dir.
        let result = tauri::async_runtime::block_on(import::add_project_file(
            app.handle().clone(),
            source_path.to_string_lossy().into_owned(),
        ));
        assert_success(&result);
        assert_eq!(result.line_ids, vec![0], "exactly the added line");
        let receipt = result.import_receipt.as_ref().expect("a receipt");
        assert_eq!(receipt.source_format, "Stalagmight");
        assert_eq!(receipt.file_name, "source.stalx");
        assert_eq!(receipt.lines_imported, 1);
        assert_eq!(receipt.shot_count, 2);
        assert!(project_path.exists(), "the deferred project was saved");
        assert!(!state(&app).initial_save_deferred());
    });
}

/// #674: `suggest_orphan_placements` runs on a blocking thread; driven through
/// the async command, a newly imported floating line that re-surveys an
/// anchored one is offered that line as its target.
#[test]
fn test_suggest_orphan_placements_command_offers_the_anchored_host() {
    with_config_lock(|| {
        let app = app_with_state();
        let leg = || -> Vec<ShotData> {
            [(45.0, 10.0), (90.0, 8.0), (135.0, 6.0), (180.0, 4.0)]
                .iter()
                .map(|&(azimuth, length)| ShotData {
                    azimuth_in: azimuth,
                    azimuth_out: azimuth,
                    length,
                    depth_in: 2.0,
                    depth_out: 2.5,
                    ..Default::default()
                })
                .collect()
        };
        let mut project = Project::new("Host", None);
        let host = project
            .add_line(LineMeta::default(), StartAt::New, leg())
            .unwrap();
        let host_start = station_of(&project, host, 0);
        project.push_datum(ZeroDatum {
            via: Some(host),
            ..ZeroDatum::new(host_start, GpsCoordinates::new(20.5, -87.3, 0.0).unwrap())
        });
        let added = add_free_line(&mut project, LineMeta::default(), leg(), 0.0);
        state(&app).inner().set_project_for_tests(project);

        let suggestions = tauri::async_runtime::block_on(import::suggest_orphan_placements(
            app.handle().clone(),
            vec![added],
        ))
        .unwrap();

        assert!(
            suggestions
                .iter()
                .any(|s| s.orphan_line_id == added && s.target_line_id == host),
            "the added line must be offered the anchored host: {suggestions:?}"
        );
    });
}

/// #391: `import_lines`' additive provenance params (used by the MNemo DMP
/// wizard) decorate the base receipt when passed, and leave it at its
/// (empty-provenance) defaults when omitted - the shape every other caller
/// still uses.
#[test]
fn test_import_lines_provenance_params_decorate_receipt() {
    with_config_lock(|| {
        let app = app_with_state();
        state(&app).execute(Command::CreateProject {
            name: "Test".to_string(),
            location: None,
        });

        let lines = vec![crate::models::ImportLineConfig {
            cave_section: None,
            reverse: false,
            line_index: 0,
            name: Some("Imported".to_string()),
            surveyor: None,
            date: None,
            color: "#ff0000".to_string(),
            direction: None,
            quality: 1.0,
            shots: vec![shot_data(5.0)],
            station_comments: Vec::new(),
            station_names: Vec::new(),
            station_external: Vec::new(),
            placement: crate::models::ImportPlacement::Origin,
            azimuth_reference: None,
            explorers: None,
            override_date: None,
            surveyors: None,
            landed_warnings: Vec::new(),
        }];

        let result = import::import_lines(
            state(&app),
            lines,
            None,
            None,
            None,
            None,
            Some("MNemo DMP".to_string()),
            Some("dive.dmp".to_string()),
            Some(1),
        );
        assert_success(&result);
        let receipt = result
            .import_receipt
            .as_ref()
            .expect("import must attach an import receipt");
        assert_eq!(receipt.source_format, "MNemo DMP");
        assert_eq!(receipt.file_name, "dive.dmp");
        assert_eq!(receipt.lines_found, 1);
    });
}

/// PR #529 Codex review: `import_lines` (the MNemo DMP wizard's actual IPC
/// entry point) never calls `decorate_receipt` - it only overwrites
/// source_format/file_name/lines_found directly (see above and
/// `import::import_lines`). A `zero_datum_created` sanitized ONLY in
/// `decorate_receipt` would therefore reach the frontend as a raw,
/// file-controlled `ImportLineConfig::name` through this exact command.
/// Drives the real command with a hostile name (a bidi override + 10k chars)
/// and asserts the receipt field arrives clean - proof this route, not just
/// `decorate_receipt`'s callers, is sanitized.
#[test]
fn test_import_lines_sanitizes_hostile_zero_datum_line_name() {
    with_config_lock(|| {
        let app = app_with_state();
        state(&app).execute(Command::CreateProject {
            name: "Test".to_string(),
            location: None,
        });

        let hostile_name = format!("A\u{202e}B{}", "x".repeat(10_000));
        let lines = vec![crate::models::ImportLineConfig {
            cave_section: None,
            reverse: false,
            line_index: 0,
            name: Some(hostile_name),
            surveyor: None,
            date: None,
            color: "#ff0000".to_string(),
            direction: None,
            quality: 1.0,
            shots: vec![shot_data(5.0)],
            station_comments: Vec::new(),
            station_names: Vec::new(),
            station_external: Vec::new(),
            placement: crate::models::ImportPlacement::ZeroDatum {
                coordinates: GpsCoordinates::new(10.0, 20.0, 0.0).unwrap(),
                station_index: 0,
            },
            azimuth_reference: None,
            explorers: None,
            override_date: None,
            surveyors: None,
            landed_warnings: Vec::new(),
        }];

        let result = import::import_lines(
            state(&app),
            lines,
            None,
            None,
            None,
            None,
            Some("MNemo DMP".to_string()),
            Some("dive.dmp".to_string()),
            Some(1),
        );
        assert_success(&result);

        let receipt = result
            .import_receipt
            .as_ref()
            .expect("import must attach an import receipt");
        let name = receipt
            .zero_datum_created
            .as_ref()
            .expect("field must still be Some after sanitizing");
        assert!(
            !name.contains('\u{202e}'),
            "bidi override must be stripped: {name:?}"
        );
        assert!(
            name.chars().count() <= 120,
            "must clamp to MAX_FILE_NAME_LEN chars, got {}",
            name.chars().count()
        );
    });
}

#[test]
fn test_import_lines_without_provenance_params_leaves_receipt_defaults() {
    with_config_lock(|| {
        let app = app_with_state();
        state(&app).execute(Command::CreateProject {
            name: "Test".to_string(),
            location: None,
        });

        let lines = vec![crate::models::ImportLineConfig {
            cave_section: None,
            reverse: false,
            line_index: 0,
            name: Some("Imported".to_string()),
            surveyor: None,
            date: None,
            color: "#ff0000".to_string(),
            direction: None,
            quality: 1.0,
            shots: vec![shot_data(5.0)],
            station_comments: Vec::new(),
            station_names: Vec::new(),
            station_external: Vec::new(),
            placement: crate::models::ImportPlacement::Origin,
            azimuth_reference: None,
            explorers: None,
            override_date: None,
            surveyors: None,
            landed_warnings: Vec::new(),
        }];

        let result =
            import::import_lines(state(&app), lines, None, None, None, None, None, None, None);
        assert_success(&result);
        let receipt = result
            .import_receipt
            .as_ref()
            .expect("import must attach an import receipt");
        assert_eq!(receipt.lines_imported, 1);
        assert_eq!(receipt.source_format, "");
        assert_eq!(receipt.file_name, "");
        assert_eq!(receipt.lines_found, 0);
    });
}

/// #391: `execute_gpx_import` decorates the import receipt with source format
/// "GPX", no unit conversion, and `lines_found` counting the tracks/routes/
/// waypoints actually selected for import.
#[test]
fn test_execute_gpx_import_decorates_receipt() {
    with_config_lock(|| {
        let app = app_with_state();
        state(&app).execute(Command::CreateProject {
            name: "Test".to_string(),
            location: None,
        });

        let gpx_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>Surface Path</name>
    <trkseg>
      <trkpt lat="45.5" lon="-90.5"><ele>350.2</ele></trkpt>
      <trkpt lat="45.5005" lon="-90.4995"><ele>351.0</ele></trkpt>
      <trkpt lat="45.501" lon="-90.499"><ele>348.0</ele></trkpt>
    </trkseg>
  </trk>
</gpx>"#;
        let mut file = NamedTempFile::with_suffix(".gpx").unwrap();
        use std::io::Write;
        file.write_all(gpx_xml.as_bytes()).unwrap();

        let result = import::execute_gpx_import(
            state(&app),
            file.path().to_path_buf(),
            None,
            false,
            true,
            false,
            Vec::new(),
            false,
        );
        assert_success(&result);
        let receipt = result
            .import_receipt
            .as_ref()
            .expect("import must attach an import receipt");
        assert_eq!(receipt.source_format, "GPX");
        assert_eq!(receipt.lines_found, 1);
        assert_eq!(receipt.unit_conversion, None);
    });
}

/// `execute_gpx_import` preserves track names when placement carries
/// `name: None`, applies explicit overrides to routes (including deduplicating
/// colliding overrides), offsets placement indices past imported waypoints,
/// and leaves unnamed tracks/routes to normal generated naming.
#[test]
fn test_execute_gpx_import_name_precedence_for_tracks_and_routes() {
    with_config_lock(|| {
        let app = app_with_state();
        state(&app).execute(Command::CreateProject {
            name: "Test".to_string(),
            location: None,
        });

        let gpx_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="45.5" lon="-90.5"><name>Cave Entrance</name><ele>350.0</ele></wpt>
  <trk>
    <name>Surface Path</name>
    <trkseg>
      <trkpt lat="45.5" lon="-90.5"><ele>350.0</ele></trkpt>
      <trkpt lat="45.5005" lon="-90.4995"><ele>351.0</ele></trkpt>
    </trkseg>
  </trk>
  <trk>
    <trkseg>
      <trkpt lat="45.501" lon="-90.499"><ele>350.0</ele></trkpt>
      <trkpt lat="45.5015" lon="-90.4985"><ele>351.0</ele></trkpt>
    </trkseg>
  </trk>
  <rte>
    <name>Original Route</name>
    <rtept lat="45.502" lon="-90.498"><ele>350.0</ele></rtept>
    <rtept lat="45.5025" lon="-90.4975"><ele>349.0</ele></rtept>
  </rte>
  <rte>
    <name>Second Route</name>
    <rtept lat="45.503" lon="-90.497"><ele>350.0</ele></rtept>
    <rtept lat="45.5035" lon="-90.4965"><ele>349.0</ele></rtept>
  </rte>
</gpx>"#;
        let mut file = NamedTempFile::with_suffix(".gpx").unwrap();
        use std::io::Write;
        file.write_all(gpx_xml.as_bytes()).unwrap();

        // line_index 0 is the waypoint; tracks/routes start at index 1.
        let placements = vec![
            crate::parsers::gpx::GpxLinePlacement {
                line_index: 1,
                placement: crate::models::ImportPlacement::ZeroDatum {
                    coordinates: GpsCoordinates::new(45.5, -90.5, 0.0).unwrap(),
                    station_index: 0,
                },
                name: None,
                color: "#2ecc71".to_string(),
            },
            crate::parsers::gpx::GpxLinePlacement {
                line_index: 2,
                placement: crate::models::ImportPlacement::ZeroDatum {
                    coordinates: GpsCoordinates::new(45.501, -90.499, 0.0).unwrap(),
                    station_index: 0,
                },
                name: None,
                color: "#3498db".to_string(),
            },
            crate::parsers::gpx::GpxLinePlacement {
                line_index: 3,
                placement: crate::models::ImportPlacement::ZeroDatum {
                    coordinates: GpsCoordinates::new(45.502, -90.498, 0.0).unwrap(),
                    station_index: 0,
                },
                name: Some("North".to_string()),
                color: "#9b59b6".to_string(),
            },
            crate::parsers::gpx::GpxLinePlacement {
                line_index: 4,
                placement: crate::models::ImportPlacement::ZeroDatum {
                    coordinates: GpsCoordinates::new(45.503, -90.497, 0.0).unwrap(),
                    station_index: 0,
                },
                name: Some("North".to_string()),
                color: "#e67e22".to_string(),
            },
        ];

        let result = import::execute_gpx_import(
            state(&app),
            file.path().to_path_buf(),
            None,
            true,
            true,
            true,
            placements,
            false,
        );
        assert_success(&result);

        let project = get_project_state(&app).unwrap();
        let names: Vec<_> = project
            .project
            .lines
            .iter()
            .map(|l| l.name.as_deref())
            .collect();
        assert_eq!(
            names,
            vec![
                Some("Cave Entrance"),
                Some("Surface Path"),
                Some("Line 1"),
                Some("North"),
                Some("North (2)"),
            ]
        );
        let receipt = result.import_receipt.as_ref().unwrap();
        assert_eq!(
            receipt.zero_datum_created.as_deref(),
            Some("Cave Entrance (and 4 more)")
        );
    });
}

/// #411: an import whose lines all vanished before they reached the command
/// (every shot excluded, or every line malformed) lands NOTHING. It must
/// still return a receipt - a zero one - because `decorate_receipt` hangs the
/// converter's "why" on that receipt and had nothing to hang it on when the
/// command returned a bare success. A silent, successful, empty import is the
/// exact failure this closes.
#[test]
fn test_import_lines_with_nothing_to_import_still_reports_a_receipt() {
    with_config_lock(|| {
        let app = app_with_state();
        state(&app).execute(Command::CreateProject {
            name: "Test".to_string(),
            location: None,
        });

        let result = import::import_lines(
            state(&app),
            Vec::new(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        );

        assert_success(&result);
        let receipt = result
            .import_receipt
            .as_ref()
            .expect("an import that landed nothing must still report a receipt");
        assert_eq!(receipt.lines_imported, 0);
        assert_eq!(receipt.shot_count, 0);
        assert_eq!(receipt.closures_requested, 0);
        assert!(receipt.warnings.is_empty());
    });
}

// #92 / #112: the adversarial twin of the success test above. When the deferred
// save *fails* (here: the save's parent directory is missing, so the temp
// `.stalx.tmp` can't be created), `finalize_deferred_import` must return a PARTIAL
// success -
// keep the import's `success` (so the frontend refreshes + marks dirty, keeping
// the in-memory import under the close-guard), attach a warning, and never
// phantom-add the never-written project to Recent Projects. A hard failure (or a
// silent "saved") would put us back in the #92 data-loss class.
#[test]
fn test_import_lines_deferred_save_failure_warns_no_phantom() {
    with_config_lock(|| {
        let app = app_with_state();
        let dir = TempDir::new().unwrap();
        // Force the deferred save to fail: point it at a path whose PARENT directory
        // doesn't exist, so the atomic save can't create the temp `.stalx.tmp`
        // (the save refuses up front: the folder no longer exists). NB a file
        // squatting the *exact* reserved path does NOT fail - the first implicit save
        // auto-renames around a collision (`next_available_project_path`) and
        // succeeds; and a read-only dir wouldn't fail under the root-in-container CI
        // runner. A missing parent fails the create regardless of uid. (This drives the
        // GENERIC save-failure branch; the permission-denied humanization in
        // `finalize_deferred_import` needs `dir_present && EACCES`, which isn't
        // root-safe to induce here - that sub-branch is covered by the
        // permission-denied twin test below.)
        let project_path = dir.path().join("missing-subdir").join("new-import.stalx");

        let mut project = Project::new("New Import".to_string(), None);
        project.file_path = Some(project_path.clone());
        state(&app).inner().set_project_for_tests(project);
        state(&app)
            .inner()
            .set_initial_save_deferred_for_tests(true);
        assert!(
            state(&app).initial_save_deferred(),
            "precondition: project must be deferred (never saved)"
        );

        // Import one origin-placed line through the command - same shape as the
        // success test, only the save target differs.
        let lines = vec![crate::models::ImportLineConfig {
            cave_section: None,
            reverse: false,
            line_index: 0,
            name: Some("Imported".to_string()),
            surveyor: None,
            date: None,
            color: "#ff0000".to_string(),
            direction: None,
            quality: 1.0,
            shots: vec![shot_data(5.0)],
            station_comments: Vec::new(),
            station_names: Vec::new(),
            station_external: Vec::new(),
            placement: crate::models::ImportPlacement::Origin,
            azimuth_reference: None,
            explorers: None,
            override_date: None,
            surveyors: None,
            landed_warnings: Vec::new(),
        }];
        let result =
            import::import_lines(state(&app), lines, None, None, None, None, None, None, None);

        // Partial success: the import itself still succeeds, but a warning flags the
        // failed save instead of reporting a phantom "saved".
        assert_success(&result);
        assert!(
            result
                .warnings
                .iter()
                .any(|w| w.message.contains("could not save")),
            "a failed deferred save must surface a warning, not a phantom save: {:?}",
            result.warnings
        );

        // No phantom: the never-written project must NOT appear in Recent Projects,
        // and it must remain deferred (still unsaved) so the app keeps prompting.
        let cfg = config::get_config(state(&app));
        assert!(
            !cfg.general.recent_projects.contains(&project_path),
            "a project whose save failed must not be added to Recent Projects"
        );
        assert!(
            state(&app).initial_save_deferred(),
            "a failed deferred save must leave the project deferred (still unsaved)"
        );

        // ...and the just-imported line must still be in memory: the partial-
        // success contract keeps the import under the close-guard so it isn't lost.
        // A regression that returns success+warning while dropping the in-memory
        // import would be the #92 data-loss class on the failure path - assert the
        // CommandResult flag (above) is NOT enough on its own.
        let project_state = state(&app).inner().get_project_state().unwrap();
        assert_eq!(
            project_state.lines().len(),
            1,
            "the imported line must survive in memory after a failed deferred save"
        );

        // The import receipt is orthogonal to the deferred-save-failure warning: the
        // receipt still reports the import went through, and its warnings list stays
        // empty (the deferred-save failure is a "SYSTEM" CommandResult warning, never
        // an ImportReceipt warning - see ImportReceipt's doc comment).
        assert!(
            result.import_receipt.is_some(),
            "a failed deferred save must not suppress the import receipt"
        );
        assert_eq!(
            result
                .warnings
                .iter()
                .filter(|w| w.code == "SYSTEM")
                .count(),
            1,
            "exactly one SYSTEM warning for the deferred-save failure: {:?}",
            result.warnings
        );
    });
}

// #92 / #112: the permission-denied face of the failure path - the macOS "folder
// access revoked" scenario the deferred-save warning was built for. When the save
// fails with a permission-classified error, `finalize_deferred_import` must HUMANIZE
// it ("permission denied (check folder access ...)") and must NOT leak the internal
// `FS_PERMISSION_DENIED` marker into the user-facing warning (import.rs:143-152).
//
// A real EACCES is the only route to that branch since #429: SQLite's generic
// "unable to open database file" is no longer read as a denial on its own (a
// directory squatting the temp path produces it too, and that is not a
// permission problem). So this is unix-only, and skips itself when the mode bits
// don't bite (container-root holds CAP_DAC_OVERRIDE) rather than false-failing -
// the same idiom as `save_into_unwritable_dir_reports_permission_code`. The
// partial-success invariants (no phantom, in-memory survival, still-deferred) are
// already covered by the generic-failure twin above; this test focuses on the
// message mapping.
#[cfg(unix)]
#[test]
fn test_import_lines_deferred_save_permission_denied_humanizes_no_marker_leak() {
    use std::os::unix::fs::PermissionsExt;
    with_config_lock(|| {
        let app = app_with_state();
        let dir = TempDir::new().unwrap();
        let locked = dir.path().join("locked");
        fs::create_dir_all(&locked).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        // Restore perms first so TempDir cleanup can remove the directory.
        if fs::File::create(locked.join(".probe")).is_ok() {
            let _ = fs::set_permissions(&locked, fs::Permissions::from_mode(0o755));
            return;
        }
        let project_path = locked.join("new-import.stalx");

        let mut project = Project::new("New Import".to_string(), None);
        project.file_path = Some(project_path);
        state(&app).inner().set_project_for_tests(project);
        state(&app)
            .inner()
            .set_initial_save_deferred_for_tests(true);
        assert!(
            state(&app).initial_save_deferred(),
            "precondition: project must be deferred (never saved)"
        );

        let lines = vec![crate::models::ImportLineConfig {
            cave_section: None,
            reverse: false,
            line_index: 0,
            name: Some("Imported".to_string()),
            surveyor: None,
            date: None,
            color: "#ff0000".to_string(),
            direction: None,
            quality: 1.0,
            shots: vec![shot_data(5.0)],
            station_comments: Vec::new(),
            station_names: Vec::new(),
            station_external: Vec::new(),
            placement: crate::models::ImportPlacement::Origin,
            azimuth_reference: None,
            explorers: None,
            override_date: None,
            surveyors: None,
            landed_warnings: Vec::new(),
        }];
        let result =
            import::import_lines(state(&app), lines, None, None, None, None, None, None, None);

        let _ = fs::set_permissions(&locked, fs::Permissions::from_mode(0o755));

        // Partial success carrying a HUMANIZED permission warning...
        assert_success(&result);
        assert!(
            result
                .warnings
                .iter()
                .any(|w| w.message.contains("permission denied (check folder access")),
            "a permission-classified save failure must be humanized: {:?}",
            result.warnings
        );
        // ...and the internal marker must never reach the user-facing message.
        assert!(
            result.warnings.iter().all(|w| !w
                .message
                .contains(crate::core::loading::PERMISSION_DENIED_CODE)),
            "the internal FS_PERMISSION_DENIED marker must be stripped, not leaked: {:?}",
            result.warnings
        );
    });
}

// #429: the scenario the test above used to run on - a DIRECTORY squatting the
// atomic-save temp path (`<stem>.stalx.tmp`), which made the 0.6.0 SQLite save
// report the generic "unable to open database file" (and which the version 2
// atomic write cannot clear either) while the destination folder exists and is
// perfectly writable. That is not a denial, and calling it
// one is what put Windows users in front of macOS folder-access instructions.
// The deferred-import warning must therefore carry the plain failure, with no
// marker of any kind in it.
#[test]
fn test_import_lines_deferred_save_generic_open_failure_is_not_a_denial() {
    with_config_lock(|| {
        let app = app_with_state();
        let dir = TempDir::new().unwrap();
        let project_path = dir.path().join("new-import.stalx");
        // The reserved `.stalx` path itself stays absent (so no collision
        // auto-rename); only the temp path is occupied.
        fs::create_dir_all(dir.path().join("new-import.stalx.tmp")).unwrap();

        let mut project = Project::new("New Import".to_string(), None);
        project.file_path = Some(project_path);
        state(&app).inner().set_project_for_tests(project);
        state(&app)
            .inner()
            .set_initial_save_deferred_for_tests(true);

        let lines = vec![crate::models::ImportLineConfig {
            cave_section: None,
            reverse: false,
            line_index: 0,
            name: Some("Imported".to_string()),
            surveyor: None,
            date: None,
            color: "#ff0000".to_string(),
            direction: None,
            quality: 1.0,
            shots: vec![shot_data(5.0)],
            station_comments: Vec::new(),
            station_names: Vec::new(),
            station_external: Vec::new(),
            placement: crate::models::ImportPlacement::Origin,
            azimuth_reference: None,
            explorers: None,
            override_date: None,
            surveyors: None,
            landed_warnings: Vec::new(),
        }];
        let result =
            import::import_lines(state(&app), lines, None, None, None, None, None, None, None);

        assert_success(&result);
        assert!(
            !result.warnings.is_empty(),
            "the deferred save failed, so the import must say it is unsaved"
        );
        assert!(
            result
                .warnings
                .iter()
                .all(|w| !w.message.contains("permission denied")),
            "a writable destination folder is denying nothing: {:?}",
            result.warnings
        );
        for marker in [
            crate::core::loading::PERMISSION_DENIED_CODE,
            crate::core::loading::PATH_NOT_FOUND_CODE,
            crate::core::loading::PATH_TOO_LONG_CODE,
        ] {
            assert!(
                result.warnings.iter().all(|w| !w.message.contains(marker)),
                "no internal marker may reach the user: {marker} in {:?}",
                result.warnings
            );
        }
    });
}

// #104 review: "deferred" is tracked by an explicit flag, not inferred from the DB
// handle or file existence (both ambiguous - dropped handles after a save, and
// reserved-path collisions). A persisted project must never read as deferred; a
// freshly-created deferred one must.
#[test]
fn test_initial_save_deferred_uses_explicit_flag() {
    let app = app_with_state();
    state(&app)
        .inner()
        .set_project_for_tests(Project::new("P".to_string(), None));

    // Persisted (flag cleared) - not deferred, even with no DB handle.
    state(&app)
        .inner()
        .set_initial_save_deferred_for_tests(false);
    assert!(!state(&app).initial_save_deferred());

    // Deferred new project (flag set) - deferred.
    state(&app)
        .inner()
        .set_initial_save_deferred_for_tests(true);
    assert!(state(&app).initial_save_deferred());
}

/// The first implicit save of a deferred project whose reserved path was taken
/// meanwhile moves to the next free name (`_1`), as 0.6.0 did, and leaves the
/// other file as it was; the session follows the renamed file.
#[test]
fn test_first_implicit_save_of_a_deferred_project_avoids_a_taken_path() {
    with_config_lock(|| {
        let app = app_with_state();
        let dir = TempDir::new().unwrap();
        let reserved = dir.path().join("Cave.stalx");
        let mut project = project_with_line(vec![shot_data(1.0)]);
        project.file_path = Some(reserved.clone());
        set_project_for_tests(&app, project);
        state(&app)
            .inner()
            .set_initial_save_deferred_for_tests(true);
        fs::write(&reserved, b"someone else's file").unwrap();

        let result = project::save_project_impl(state(&app).inner(), None);
        assert_success(&result);
        let renamed = dir.path().join("Cave_1.stalx");
        assert_eq!(result.saved_path.as_deref(), renamed.to_str());
        assert_eq!(fs::read(&reserved).unwrap(), b"someone else's file");
        assert_eq!(read_v2(&renamed).lines().len(), 1);
        assert_eq!(
            state(&app).get_project_state().unwrap().file_path,
            Some(renamed.clone())
        );
        assert!(!state(&app).initial_save_deferred());

        // The next implicit save goes to the renamed file, guarded as usual.
        create_line_with_shots(&app, vec![shot_data(2.0)]);
        assert_success(&project::save_project_impl(state(&app).inner(), None));
        assert_eq!(read_v2(&renamed).lines().len(), 2);
        assert!(!dir.path().join("Cave_2.stalx").exists());
        assert_eq!(fs::read(&reserved).unwrap(), b"someone else's file");
    });
}

/// An empty file at a deferred project's reserved path is a placeholder (a
/// document picker made it before returning the path): the first implicit
/// save writes over it, as 0.6.0 did, instead of moving or refusing.
#[test]
fn test_first_implicit_save_of_a_deferred_project_fills_an_empty_placeholder() {
    with_config_lock(|| {
        let app = app_with_state();
        let dir = TempDir::new().unwrap();
        let reserved = dir.path().join("Cave.stalx");
        let mut project = project_with_line(vec![shot_data(1.0)]);
        project.file_path = Some(reserved.clone());
        set_project_for_tests(&app, project);
        state(&app)
            .inner()
            .set_initial_save_deferred_for_tests(true);
        fs::write(&reserved, b"").unwrap();

        let result = project::save_project_impl(state(&app).inner(), None);
        assert_success(&result);
        assert_eq!(result.saved_path.as_deref(), reserved.to_str());
        assert_eq!(read_v2(&reserved).lines().len(), 1);
        assert!(!dir.path().join("Cave_1.stalx").exists());
    });
}

#[test]
fn test_list_recent_projects_includes_saved() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let saved_path = save_project_to_temp(&app, &dir);
            let recent = project::list_recent_projects(state(&app));
            assert!(recent.iter().any(|p| p.file_path == saved_path));
        });
    });
}

#[test]
fn test_remove_from_recent_projects_absent_is_idempotent_success() {
    // "Remove from recent" means "ensure this path is absent", so removing a path
    // that was never in the list is a NO-OP SUCCESS, not a failure. Returning a
    // failure used to strand a zombie "missing" row that the frontend (whose config
    // copy can lag the trimmed backend list) could never clear, because it only
    // refreshes the recents on success.
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let missing = PathBuf::from("/tmp/does-not-exist.stalx");
            let result = project::remove_from_recent_projects(state(&app), missing);
            assert_success(&result);
        });
    });
}

#[test]
fn test_remove_from_recent_projects_success() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let saved_path = save_project_to_temp(&app, &dir);
            let remove_result =
                project::remove_from_recent_projects(state(&app), saved_path.clone());
            assert_success(&remove_result);
            let recent = project::list_recent_projects(state(&app));
            assert!(!recent.iter().any(|p| p.file_path == saved_path));
        });
    });
}

// In test builds `send_to_trash` is a deterministic `fs::remove_file` (see
// recent_projects.rs), so these assert the file is actually gone without touching
// the developer's real Trash or needing a trash dir on a headless CI runner.

#[test]
fn test_delete_project_removes_file_and_recent() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let saved_path = save_project_to_temp(&app, &dir);
            assert!(saved_path.exists(), "precondition: .stalx written to disk");

            let result = project::delete_project_impl(state(&app).inner(), saved_path.clone());
            assert_success(&result);
            assert!(
                !saved_path.exists(),
                "project file should be deleted from disk"
            );
            let recent = project::list_recent_projects(state(&app));
            assert!(!recent.iter().any(|p| p.file_path == saved_path));
        });
    });
}

#[test]
fn test_delete_project_tolerates_missing_file() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            // Nothing was ever written here: deleting a path with no file on disk
            // should still succeed (there is simply nothing to remove).
            let dir = TempDir::new().unwrap();
            let missing = dir.path().join("never-saved.stalx");
            let result = project::delete_project_impl(state(&app).inner(), missing.clone());
            assert_success(&result);
            assert!(!missing.exists());
        });
    });
}

#[test]
fn test_delete_project_leaves_a_same_stem_tml_alone() {
    // Deleting a project trashes its `.stalx` and nothing else. A same-stem
    // `.tml` beside it is an ordinary file as far as this app is concerned -
    // very likely one the user imported from or exported to - so it must
    // survive. (It used to be trashed too, when it was a collaboration
    // sibling this app owned.)
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let saved_path = save_project_to_temp(&app, &dir);
            assert!(
                project::list_recent_projects(state(&app))
                    .iter()
                    .any(|p| p.file_path == saved_path),
                "precondition: saved project is listed in recents"
            );
            let tml = saved_path.with_extension("tml");
            fs::write(&tml, b"not ours").unwrap();

            let result = project::delete_project_impl(state(&app).inner(), saved_path.clone());

            assert!(result.success, "the .stalx delete succeeded");
            assert!(!saved_path.exists(), "project .stalx should be trashed");
            assert!(
                tml.exists(),
                "an unrelated same-stem .tml must be left alone"
            );
            assert!(
                !project::list_recent_projects(state(&app))
                    .iter()
                    .any(|p| p.file_path == saved_path),
                "recents must be pruned"
            );
        });
    });
}

/// Once the `.stalx` has been trashed the delete HAS happened, so a later problem
/// must not be reported as a failure.
///
/// The frontend refreshes its recents list only on `success`, so a failure returned
/// after the file is already gone leaves the deleted project rendered as a permanent
/// "File not found" zombie row that no amount of clicking can remove. The contract
/// is therefore all three of: `success: true`, a `delete_project_persist_failed`
/// warning naming what went wrong, and the recents entry dropped anyway.
///
/// The surviving post-trash failure is the recents persist (the `.tml` sibling this
/// used to fail on belonged to the removed collab mode, and is now an unrelated file
/// the delete never touches - see the same-stem test above).
#[test]
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn test_delete_project_partial_failure_still_prunes_recents() {
    use std::os::unix::fs::PermissionsExt;

    // Skip when running as root - file permission restrictions don't apply to UID 0
    if unsafe { libc::geteuid() } == 0 {
        eprintln!("Skipping: test requires non-root (chmod 555 has no effect as root)");
        return;
    }

    // Same technique as test_open_project_updates_recent_projects_when_config_save_fails:
    // resolve `config_path()` for real rather than into this thread's temp dir, and point
    // the platform's config root at a read-only directory so every `config.save()` fails
    // deterministically (`save_to_path` cannot create its parent there). Linux resolves
    // the root from XDG_CONFIG_HOME; the `directories` crate ignores that on macOS and
    // derives from HOME instead.
    let _config_guard = crate::test_helpers::real_config_resolution();
    let readonly_dir = TempDir::new().unwrap();
    let mut perms = fs::metadata(readonly_dir.path()).unwrap().permissions();
    perms.set_mode(0o555);
    fs::set_permissions(readonly_dir.path(), perms).unwrap();
    #[cfg(target_os = "linux")]
    let _env_guard = EnvVarGuard::set("XDG_CONFIG_HOME", readonly_dir.path().to_str().unwrap());
    #[cfg(target_os = "macos")]
    let _env_guard = EnvVarGuard::set("HOME", readonly_dir.path().to_str().unwrap());

    let app = app_with_state();
    create_project(&app);
    let project_dir = TempDir::new().unwrap();
    let saved_path = save_project_to_temp(&app, &project_dir);
    // The save could not persist the config either - that is the point - but it DID
    // update the in-memory recents, so there is a real entry for the delete to prune.
    assert!(
        config::get_config(state(&app))
            .general
            .recent_projects
            .contains(&saved_path),
        "precondition: the saved project is in recents"
    );
    assert!(
        !crate::config::Config::config_path().unwrap().exists(),
        "precondition: the config root is genuinely unwritable"
    );

    let result = project::delete_project_impl(state(&app).inner(), saved_path.clone());

    // Restore permissions BEFORE the assertions: a panicking assert would otherwise
    // unwind past this and leave TempDir unable to clean up.
    let mut perms = fs::metadata(readonly_dir.path()).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(readonly_dir.path(), perms).unwrap();

    assert!(
        result.success,
        "the .stalx was trashed, so the delete succeeded overall: {:?}",
        result.error
    );
    assert!(!saved_path.exists(), "project .stalx should be trashed");
    assert!(
        result
            .warnings
            .iter()
            .any(|w| w.code == "delete_project_persist_failed"),
        "the un-persisted recents list must be surfaced as a warning, got {:?}",
        result.warnings
    );
    assert!(
        !config::get_config(state(&app))
            .general
            .recent_projects
            .contains(&saved_path),
        "recents must be pruned even though the persist failed - otherwise the \
         deleted project stays on screen as an unremovable zombie row"
    );
}

/// Deleting the `.stalx` backing the OPEN project tears the whole SESSION down, not
/// just the project slot.
///
/// It used to only do `*self.project.lock() = None`, which left behind a live SQLite
/// handle on a file that no longer exists, plus the entire undo/redo stack - so an
/// undo could replay against a deleted project. `delete_project` now routes through
/// the same `close_project` teardown a real close uses.
///
/// Observed through the surface the frontend itself has: `get_project_state` for the
/// project slot, the raw-data reader for the database handle (the only command that
/// reports `self.database == None` distinctly - see
/// `test_raw_data_commands_fail_without_db`), and `can_undo`/`can_redo` +
/// `get_undo_stack`/`get_redo_stack` for the two stacks.
#[test]
fn test_delete_project_of_open_project_tears_down_the_session() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let saved_path = save_project_to_temp(&app, &dir);

            // Two undoable commands and then one undo, so BOTH stacks are genuinely
            // non-empty going in - asserting "empty afterwards" on a stack that was
            // already empty would prove nothing.
            create_line_with_shots(&app, vec![shot_data(1.0)]);
            create_line_with_shots(&app, vec![shot_data(2.0)]);
            assert_success(&history::undo(state(&app)));

            assert_eq!(
                get_project_state(&app)
                    .expect("precondition: a project is open")
                    .project
                    .file_path
                    .as_deref(),
                saved_path.to_str(),
                "precondition: the path being deleted IS the open project"
            );
            assert!(
                raw_data::get_raw_table_names_impl(state(&app).inner()).is_ok(),
                "precondition: the project database handle is live"
            );
            assert!(
                history::can_undo(state(&app)),
                "precondition: the undo stack is non-empty"
            );
            assert!(
                history::can_redo(state(&app)),
                "precondition: the redo stack is non-empty"
            );

            let result = project::delete_project_impl(state(&app).inner(), saved_path.clone());

            assert_success(&result);
            assert!(!saved_path.exists(), "project .stalx should be trashed");

            assert!(
                get_project_state(&app).is_none(),
                "the open project must be dropped when its file is deleted"
            );
            let db_err = raw_data::get_raw_table_names_impl(state(&app).inner()).expect_err(
                "the database handle LEAKED: still open on a file that was just deleted",
            );
            assert!(
                db_err.contains("save the project"),
                "expected the no-project-file error, got: {db_err}"
            );
            assert!(
                !history::can_undo(state(&app)),
                "the undo stack LEAKED ({} entries): an undo must never be able to \
                 replay against a deleted project",
                history::get_undo_stack(state(&app)).len()
            );
            assert!(
                history::get_undo_stack(state(&app)).is_empty(),
                "the undo stack LEAKED: {:?}",
                history::get_undo_stack(state(&app))
            );
            assert!(
                !history::can_redo(state(&app)),
                "the redo stack LEAKED ({} entries): a redo must never be able to \
                 replay against a deleted project",
                history::get_redo_stack(state(&app)).len()
            );
            assert!(
                history::get_redo_stack(state(&app)).is_empty(),
                "the redo stack LEAKED: {:?}",
                history::get_redo_stack(state(&app))
            );
        });
    });
}

/// The teardown runs BEFORE the file is handed to the OS delete, not after.
///
/// On Windows the ordering is what makes the delete possible at all (SQLite holds the
/// file without `FILE_SHARE_DELETE`, so both the Recycle-Bin move and the
/// `remove_file` fallback fail with "Access is denied" while the handle is alive), but
/// "the delete would have failed" is not observable on Unix. The other side of the
/// same coin is: force the removal to FAIL and the session must be torn down anyway -
/// which can only happen if the teardown ran FIRST, because the trash step returns
/// early on failure, so a teardown placed after it would never be reached. That is
/// exactly the trade-off `delete_project`'s own comment documents ("the project is now
/// closed and its undo history dropped even though the file survives").
///
/// Unix-only for the same reason as the partial-failure test above: making the removal
/// fail deterministically means taking write permission off the parent directory
/// (`fs::remove_file` needs it), and that is a POSIX mode bit.
#[test]
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn test_delete_project_tears_down_before_removing_the_file() {
    use std::os::unix::fs::PermissionsExt;

    // Skip when running as root - file permission restrictions don't apply to UID 0
    if unsafe { libc::geteuid() } == 0 {
        eprintln!("Skipping: test requires non-root (chmod 555 has no effect as root)");
        return;
    }

    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let saved_path = save_project_to_temp(&app, &dir);
            create_line_with_shots(&app, vec![shot_data(1.0)]);
            assert!(
                history::can_undo(state(&app)),
                "precondition: there is real undo history to tear down"
            );

            // Drop write permission on the project's parent directory so the
            // `fs::remove_file` behind `send_to_trash` fails with EACCES.
            let mut perms = fs::metadata(dir.path()).unwrap().permissions();
            perms.set_mode(0o555);
            fs::set_permissions(dir.path(), perms).unwrap();

            let result = project::delete_project_impl(state(&app).inner(), saved_path.clone());

            // Restore permissions BEFORE the assertions: a panicking assert would
            // otherwise unwind past this and leave TempDir unable to clean up.
            let mut perms = fs::metadata(dir.path()).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(dir.path(), perms).unwrap();

            assert_failure_contains(&result, "Failed to delete");
            assert!(
                saved_path.exists(),
                "precondition: the removal really did fail, so the file survived"
            );

            // The removal never happened, yet the session is gone - so the teardown
            // must have run before it.
            assert!(
                get_project_state(&app).is_none(),
                "the teardown must precede the file removal: the project is still open, \
                 so the close can only have been sequenced AFTER the (failed) delete"
            );
            assert!(
                raw_data::get_raw_table_names_impl(state(&app).inner()).is_err(),
                "the teardown must precede the file removal: the database handle is \
                 still live, so the close can only have been sequenced AFTER the \
                 (failed) delete"
            );
            assert!(
                !history::can_undo(state(&app)),
                "the teardown must precede the file removal: the undo stack still has \
                 {} entries",
                history::get_undo_stack(state(&app)).len()
            );

            // The documented cost of closing first: recents is left untouched on this
            // branch, so the user can reopen the project that survived.
            assert!(
                project::list_recent_projects(state(&app))
                    .iter()
                    .any(|p| p.file_path == saved_path),
                "a failed delete must leave the recents entry so the surviving project \
                 stays re-openable"
            );

            // ...and the FAILURE result still reports the teardown. This is the branch
            // the flag exists for: the frontend cannot derive it from `success` here,
            // and a frontend that tried kept rendering a project the backend had
            // already dropped.
            assert_eq!(
                result.session_closed,
                Some(true),
                "a failed delete that already tore the session down must still report it"
            );
        });
    });
}

/// The teardown is REPORTED to the caller (`CommandResult::session_closed`), and only
/// when it actually happened.
///
/// The frontend clears its own copy of the session off this bit. It cannot derive it:
/// not from `success` (see the pre-removal-teardown test above, where the teardown
/// happened and the result is a failure) and not from the path it asked to delete
/// (`same_file` canonicalizes - see the alias test below). The negative half matters
/// just as much: an absent flag is what tells the frontend the delete hit some OTHER
/// file, and acting on it anyway would throw a live project's undo history away.
#[test]
fn test_delete_project_reports_whether_it_closed_the_session() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let dir = TempDir::new().unwrap();

            // A project that is NOT open: save it, then close the session.
            create_project(&app);
            let other_path = save_project_to_temp(&app, &dir);
            assert_success(&project::close_project_impl(
                state(&app).inner(),
                project::CloseLock::Release,
                None,
            ));

            // ...and the one that IS open, in its own directory so the two saves
            // don't collide on `project.stalx`.
            let open_dir = TempDir::new().unwrap();
            create_project(&app);
            let open_path = save_project_to_temp(&app, &open_dir);
            create_line_with_shots(&app, vec![shot_data(1.0)]);

            let other = project::delete_project_impl(state(&app).inner(), other_path.clone());
            assert_success(&other);
            assert!(!other_path.exists(), "the unrelated .stalx was deleted");
            assert_eq!(
                other.session_closed, None,
                "deleting an unrelated project must not report - or perform - a close"
            );
            assert!(
                get_project_state(&app).is_some(),
                "the OPEN project must survive an unrelated delete"
            );
            assert!(
                raw_data::get_raw_table_names_impl(state(&app).inner()).is_ok(),
                "the open project's database handle must survive an unrelated delete"
            );
            assert!(
                history::can_undo(state(&app)),
                "the open project's undo stack must survive an unrelated delete"
            );

            let own = project::delete_project_impl(state(&app).inner(), open_path);
            assert_success(&own);
            assert_eq!(
                own.session_closed,
                Some(true),
                "deleting the OPEN project's own .stalx must report the close"
            );
            assert!(
                get_project_state(&app).is_none(),
                "precondition for the flag: the session really was torn down"
            );
        });
    });
}

/// A SECOND SPELLING of the open project's path still tears the session down, and
/// still reports it.
///
/// The match is `same_file`, which canonicalizes, so a `..` segment (and on Windows a
/// case or short-name variant) resolves to the same file. A plain `==` was survivable
/// while the check only kept an autosave from resurrecting the file, but the Windows
/// delete DEPENDS on it firing: SQLite holds the file without `FILE_SHARE_DELETE`, so
/// missing the close means the trash fails with "Access is denied".
///
/// The alias needs a `..` rather than a `.`: `Path`'s `PartialEq` compares
/// `components()`, which already normalizes `CurDir` away, so `<dir>/./x` and
/// `<dir>/x` are equal even to `==` and would prove nothing. `ParentDir` is NOT
/// normalized away, so only canonicalization resolves it.
#[test]
fn test_delete_project_matches_an_alias_of_the_open_path() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let saved_path = save_project_to_temp(&app, &dir);
            create_line_with_shots(&app, vec![shot_data(1.0)]);
            assert!(
                history::can_undo(state(&app)),
                "precondition: there is real undo history to tear down"
            );

            // Same file, different spelling: <dir>/sub/../project.stalx. The open
            // project's `file_path` is the plain <dir>/project.stalx, and `sub` has
            // to really exist for `canonicalize` to resolve the `..` through it.
            fs::create_dir(dir.path().join("sub")).unwrap();
            let alias = dir.path().join("sub").join("..").join("project.stalx");
            assert_ne!(
                alias, saved_path,
                "precondition: the alias is not literally the open project's path"
            );

            let result = project::delete_project_impl(state(&app).inner(), alias);

            assert_success(&result);
            assert_eq!(
                result.session_closed,
                Some(true),
                "an alias of the open project's path must still close the session"
            );
            assert!(!saved_path.exists(), "the aliased .stalx should be trashed");
            assert!(
                get_project_state(&app).is_none(),
                "the open project must be dropped when an alias of its path is deleted"
            );
            assert!(
                raw_data::get_raw_table_names_impl(state(&app).inner()).is_err(),
                "the database handle LEAKED: still open on a file that was just deleted"
            );
            assert!(
                !history::can_undo(state(&app)),
                "the undo stack LEAKED ({} entries)",
                history::get_undo_stack(state(&app)).len()
            );
            // The recents prune matches on file identity too, so the entry stored
            // under the plain path goes with it - see
            // `test_delete_project_by_an_alias_prunes_the_recents_entry` for the
            // focused version of that (this test is about the live SQLite handle,
            // which is what the Windows delete depends on).
            assert!(
                !config::get_config(state(&app))
                    .general
                    .recent_projects
                    .contains(&saved_path),
                "an aliased delete must prune the recents row too"
            );
        });
    });
}

/// Deleting a project through an ALIAS of the path stored in recents still prunes the
/// recents row.
///
/// The prune used to compare raw paths with `!=`, so a `..` segment (or a symlink, or a
/// Windows case variant) trashed the `.stalx` and left the row behind - the "File not
/// found" zombie row `delete_project`'s own doc promises to avoid, and a uniquely sticky
/// one: the row's file no longer exists, so a second delete cannot clear it either.
///
/// Two things make the assertion real:
///
/// - The alias uses a `..` segment, NOT a `.`: `Path`'s `PartialEq` compares
///   `components()`, which already normalizes `CurDir` away, so `<dir>/./x` and
///   `<dir>/x` are equal even to `==` and the test would prove nothing. `ParentDir` is
///   not normalized away, so only canonicalization resolves it. (Same trap as
///   `test_delete_project_matches_an_alias_of_the_open_path`.)
/// - It is asserted against `config.general.recent_projects` rather than
///   `list_recent_projects`, which reads each entry's metadata off disk and SKIPS the
///   ones it cannot open. A deleted project's file is gone either way, so that view
///   reports it as absent whether or not the row was actually pruned.
///
/// The project is CLOSED first so the delete's own session teardown is out of the
/// picture: this is about the prune alone. A second, unrelated project is left in
/// recents (and open) to pin the other half of the contract - matching on file identity
/// must not over-prune, and an alias of one project is not a delete of another.
#[test]
fn test_delete_project_by_an_alias_prunes_the_recents_entry() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            // The project to delete by alias, then closed.
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let saved_path = save_project_to_temp(&app, &dir);
            assert_success(&project::close_project_impl(
                state(&app).inner(),
                project::CloseLock::Release,
                None,
            ));

            // An unrelated bystander, in its own directory so the two saves don't
            // collide on `project.stalx`. Left OPEN as well.
            let other_dir = TempDir::new().unwrap();
            create_project(&app);
            let other_path = save_project_to_temp(&app, &other_dir);

            let recents_before = config::get_config(state(&app)).general.recent_projects;
            assert!(
                recents_before.contains(&saved_path) && recents_before.contains(&other_path),
                "precondition: both projects are in recents under their plain paths, \
                 got {recents_before:?}"
            );

            // Same file, different spelling: <dir>/sub/../project.stalx. `sub` has to
            // really exist for `canonicalize` to resolve the `..` through it.
            fs::create_dir(dir.path().join("sub")).unwrap();
            let alias = dir.path().join("sub").join("..").join("project.stalx");
            assert_ne!(
                alias, saved_path,
                "precondition: the alias is not literally the stored recents path"
            );

            let result = project::delete_project_impl(state(&app).inner(), alias);

            assert_success(&result);
            assert!(!saved_path.exists(), "the aliased .stalx should be trashed");
            let recents_after = config::get_config(state(&app)).general.recent_projects;
            assert!(
                !recents_after.contains(&saved_path),
                "an aliased delete must prune the recents row, or it becomes a \
                 permanent 'File not found' zombie: {recents_after:?}"
            );
            assert!(
                recents_after.contains(&other_path),
                "and must not over-prune: an unrelated project's row has to survive: \
                 {recents_after:?}"
            );
            assert_eq!(
                result.session_closed, None,
                "the deleted project was already closed and the OPEN one is a \
                 different file, so no session was torn down"
            );
            assert!(
                get_project_state(&app).is_some(),
                "the unrelated open project must survive"
            );
            assert!(other_path.exists(), "and so must its .stalx");
        });
    });
}

/// A DANGLING symlink is still an entry on disk, so deleting it unlinks it.
///
/// The removal is guarded on "is there anything at this path", and `Path::exists`
/// answers that by FOLLOWING the link - so for a broken link it says `false`, the
/// guard skipped the removal, and the recents row was pruned while the dead link
/// stayed on disk forever. `symlink_metadata` is the question that actually matches
/// what `send_to_trash` operates on.
///
/// Unix-only for the same reason as the tests below: creating a symlink on Windows
/// needs Developer Mode or `SeCreateSymbolicLinkPrivilege`.
#[test]
#[cfg(unix)]
fn test_delete_project_unlinks_a_dangling_symlink() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let dir = TempDir::new().unwrap();
            let link = dir.path().join("dangling.stalx");
            std::os::unix::fs::symlink(dir.path().join("gone.stalx"), &link).unwrap();
            assert!(
                !link.exists(),
                "precondition: `exists()` follows the link and reports false, which is \
                 exactly what made the old guard skip the removal"
            );
            assert!(
                fs::symlink_metadata(&link).is_ok(),
                "precondition: but there IS an entry at that path to unlink"
            );

            let result = project::delete_project_impl(state(&app).inner(), link.clone());

            assert_success(&result);
            assert!(
                fs::symlink_metadata(&link).is_err(),
                "the dead link the user named must be gone, not left behind under a \
                 `success: true`"
            );
        });
    });
}

/// Deleting a SYMLINK to the open project removes the link and NOTHING else: the
/// referent's `.stalx`, its session and its recents row all survive.
///
/// The removal never follows that last hop: the deterministic `cfg(test)`
/// `fs::remove_file` this test drives removes the LINK. `trash::delete` and its
/// `fs::remove_file` fallback are believed to behave the same, but no test config
/// can reach that real arm BY DESIGN (see `send_to_trash`'s doc comment in
/// `core::state::recent_projects`), so that belief is unverified from tests.
/// Applying referent identity here would report a destruction that had not happened:
/// the link vanished, and with it the user's open session and the recents row for a
/// project whose file was still sitting on disk, all under a `success: true`. Identity
/// is therefore EXACT-PATH when the final component is a symlink.
///
/// The `canonicalize` precondition is what makes this non-vacuous: it proves the link
/// really does resolve to the open project, i.e. that `same_file` WOULD have matched it
/// and torn the session down.
///
/// Unix-only because creating a symlink on Windows needs either Developer Mode or
/// `SeCreateSymbolicLinkPrivilege`; the production rule itself is platform-neutral
/// (`symlink_metadata` reports Windows symlinks the same way).
#[test]
#[cfg(unix)]
fn test_delete_project_of_a_symlink_to_the_open_project_spares_the_referent() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let saved_path = save_project_to_temp(&app, &dir);
            create_line_with_shots(&app, vec![shot_data(1.0)]);
            assert!(
                history::can_undo(state(&app)),
                "precondition: there is real undo history that must NOT be torn down"
            );

            let link = dir.path().join("link.stalx");
            std::os::unix::fs::symlink(&saved_path, &link).unwrap();
            assert_eq!(
                link.canonicalize().unwrap(),
                saved_path.canonicalize().unwrap(),
                "precondition: the link resolves to the open project, so referent \
                 identity WOULD have matched it - this is what stops the test being \
                 vacuous"
            );

            let result = project::delete_project_impl(state(&app).inner(), link.clone());

            assert_success(&result);
            assert!(
                fs::symlink_metadata(&link).is_err(),
                "the link the user named must be gone"
            );
            assert!(
                saved_path.exists(),
                "the referent was never named, so it must still be on disk - deleting a \
                 link must never destroy the project behind it"
            );

            // The session is still valid: its file is right there.
            assert_eq!(
                result.session_closed, None,
                "the referent's session is still backed by a real file, so nothing may \
                 be torn down - and the frontend must not be told it was"
            );
            assert_eq!(
                get_project_state(&app)
                    .expect("the open project must survive the deletion of a link to it")
                    .project
                    .file_path
                    .as_deref(),
                saved_path.to_str(),
                "the open project must still be the referent"
            );
            assert!(
                raw_data::get_raw_table_names_impl(state(&app).inner()).is_ok(),
                "the database handle must survive: its file was never deleted"
            );
            assert!(
                history::can_undo(state(&app)),
                "the undo history must survive: nothing was destroyed that it could \
                 replay against"
            );
            assert!(
                config::get_config(state(&app))
                    .general
                    .recent_projects
                    .contains(&saved_path),
                "the referent's recents row must survive - pruning it would cost the \
                 user their way back to a project that is still on disk"
            );
        });
    });
}

/// ...but a symlink that IS the path the project was OPENED THROUGH still tears the
/// session down.
///
/// The other half of the exact-path rule, and the reason it is exact-path rather than
/// "a symlink never closes anything": once the link is gone, a session whose
/// `file_path` points at it is backed by nothing, so every later autosave, save and
/// undo persist would target a path that no longer exists. The teardown is what keeps
/// that from happening.
///
/// The recents assertions are also what make this test non-vacuous: under referent
/// identity the prune took the REFERENT's row too, stranding the user with no route
/// back to a project that was never deleted.
#[test]
#[cfg(unix)]
fn test_delete_project_of_the_symlink_it_was_opened_through_closes_the_session() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            // Save under the real name, close, then reopen THROUGH the link so the
            // session's own `file_path` is the link rather than the referent.
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let real_path = save_project_to_temp(&app, &dir);
            assert_success(&project::close_project_impl(
                state(&app).inner(),
                project::CloseLock::Release,
                None,
            ));

            let link = dir.path().join("link.stalx");
            std::os::unix::fs::symlink(&real_path, &link).unwrap();
            assert_success(&open_project(state(&app), link.clone()));
            create_line_with_shots(&app, vec![shot_data(1.0)]);

            assert_eq!(
                get_project_state(&app)
                    .expect("precondition: a project is open")
                    .project
                    .file_path
                    .as_deref(),
                link.to_str(),
                "precondition: the session was opened through the link, so its \
                 file_path IS the link"
            );
            let recents_before = config::get_config(state(&app)).general.recent_projects;
            assert!(
                recents_before.contains(&link) && recents_before.contains(&real_path),
                "precondition: both spellings have their own recents row (the save \
                 stored one, the open through the link the other), got \
                 {recents_before:?}"
            );

            let result = project::delete_project_impl(state(&app).inner(), link.clone());

            assert_success(&result);
            assert!(
                fs::symlink_metadata(&link).is_err(),
                "the link must be gone"
            );
            assert!(
                real_path.exists(),
                "the referent was not named, so it survives even here"
            );

            assert_eq!(
                result.session_closed,
                Some(true),
                "the session's own file_path was the link we just removed, so it MUST \
                 be torn down - leaving it open points every later save at a path that \
                 no longer exists"
            );
            assert!(
                get_project_state(&app).is_none(),
                "precondition for the flag: the session really was torn down"
            );
            assert!(
                raw_data::get_raw_table_names_impl(state(&app).inner()).is_err(),
                "the database handle LEAKED: still open through a link that is gone"
            );
            assert!(
                !history::can_undo(state(&app)),
                "the undo stack LEAKED ({} entries)",
                history::get_undo_stack(state(&app)).len()
            );

            let recents_after = config::get_config(state(&app)).general.recent_projects;
            assert!(
                !recents_after.contains(&link),
                "the link's own row must be pruned - its file is gone, so it would be a \
                 'File not found' zombie: {recents_after:?}"
            );
            assert!(
                recents_after.contains(&real_path),
                "and the referent's row must NOT be: its .stalx is still on disk and \
                 that row is now the user's only route to it: {recents_after:?}"
            );
        });
    });
}

/// A symlink in a PARENT directory is not the same thing at all: the final component is
/// a real file, the delete really does destroy it, and referent identity still applies.
///
/// This is the regression guard for the stat that draws the line.
/// `symlink_metadata` resolves symlinks in the parent components but not the last one,
/// which is exactly the distinction the rule needs - swap it for anything that follows
/// the whole path (`metadata`) and a link to the open project is treated as the project
/// itself again; swap it for anything that follows none of it and THIS case loses the
/// teardown that the Windows delete depends on (SQLite holds the file without
/// `FILE_SHARE_DELETE`, so a missed close means "Access is denied").
#[test]
#[cfg(unix)]
fn test_delete_project_through_a_symlinked_parent_dir_matches_by_identity() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            create_project(&app);
            let dir = TempDir::new().unwrap();
            let real_dir = dir.path().join("realdir");
            fs::create_dir(&real_dir).unwrap();
            assert_success(&project::save_project_impl(
                state(&app).inner(),
                Some(real_dir.join("project")),
            ));
            let saved_path = real_dir.join("project.stalx");
            assert!(
                saved_path.exists(),
                "precondition: the .stalx really is under the real directory"
            );
            create_line_with_shots(&app, vec![shot_data(1.0)]);
            assert!(
                history::can_undo(state(&app)),
                "precondition: there is real undo history to tear down"
            );

            // <dir>/linkdir -> <dir>/realdir, so <dir>/linkdir/project.stalx is a
            // second spelling of the open project's path - NOT a link to it.
            let link_dir = dir.path().join("linkdir");
            std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();
            let through_link = link_dir.join("project.stalx");
            assert!(
                !fs::symlink_metadata(&through_link)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "precondition: only the PARENT is a link - the final component must \
                 stat as an ordinary file, or this test is exercising the other rule"
            );

            let result = project::delete_project_impl(state(&app).inner(), through_link);

            assert_success(&result);
            assert!(
                !saved_path.exists(),
                "the delete really did destroy the file under the real path, so \
                 referent identity is the correct reading here"
            );
            assert_eq!(
                result.session_closed,
                Some(true),
                "a second spelling of the open project's path must still close the \
                 session: on Windows the trash is denied outright while SQLite's handle \
                 is alive"
            );
            assert!(
                get_project_state(&app).is_none(),
                "the open project must be dropped when its file is deleted through a \
                 symlinked parent directory"
            );
            assert!(
                raw_data::get_raw_table_names_impl(state(&app).inner()).is_err(),
                "the database handle LEAKED: still open on a file that was just deleted"
            );
            assert!(
                !history::can_undo(state(&app)),
                "the undo stack LEAKED ({} entries)",
                history::get_undo_stack(state(&app)).len()
            );
            assert!(
                !config::get_config(state(&app))
                    .general
                    .recent_projects
                    .contains(&saved_path),
                "the recents row is stored under the real path and its file is gone, so \
                 it must be pruned or it becomes a 'File not found' zombie"
            );
        });
    });
}

#[test]
fn test_save_project_fails_when_directory_missing() {
    with_config_lock(|| {
        let app = app_with_state();
        create_project(&app);
        let dir = TempDir::new().unwrap();
        let missing_dir = dir.path().join("missing");
        let path = missing_dir.join("project");

        let result = project::save_project_impl(state(&app).inner(), Some(path));
        // #429: refused up front, naming the destination as the problem, rather
        // than relaying SQLite's "Failed to open database" from an attempt that
        // never had a folder to write into.
        assert_failure_contains(
            &result,
            "the folder no longer exists or the drive is not connected",
        );
        assert_failure_contains(&result, crate::core::loading::PATH_NOT_FOUND_CODE);
        assert!(!missing_dir.exists());
    });
}

#[test]
fn test_merge_projects_fails_when_source_missing() {
    let app = app_with_state();
    let project = project_with_line(vec![shot_data(1.0)]);
    let db_a = TestDb::with_project(&project).unwrap();
    let missing_path = db_a.path().with_file_name("missing.stalx");
    let output_dir = TempDir::new().unwrap();
    let output_path = output_dir.path().join("merged.stalx");

    let result = project::merge_projects_impl(
        state(&app).inner(),
        vec![db_a.path().to_path_buf(), missing_path],
        output_path,
        "Merged".to_string(),
        false,
    );

    assert_failure_contains(&result, "Source file not found");
}

// === Line commands ===

#[test]
fn test_create_line_fails_without_project() {
    let app = app_with_state();
    let result = line::create_line(
        state(&app),
        Some("Line".to_string()),
        None,
        None,
        "#4ecdc4".to_string(),
        None,
        vec![shot_data(1.0)],
        None,
        None,
    );
    assert_failure_contains(&result, "No project open");
}

#[test]
fn test_create_line_success_returns_id() {
    let app = app_with_state();
    create_project(&app);
    let line_id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    assert_eq!(line_id, 0);
}

#[test]
fn test_create_line_defaults_direction() {
    let app = app_with_state();
    create_project(&app);
    let result = line::create_line(
        state(&app),
        Some("Line".to_string()),
        None,
        None,
        "#4ecdc4".to_string(),
        None,
        vec![shot_data(1.0)],
        None,
        None,
    );
    assert_success(&result);
    let line = get_line(state(&app), result.line_id.unwrap()).unwrap();
    assert_eq!(line.direction, SurveyDirection::In);
}

#[test]
fn test_get_line_returns_none_missing() {
    let app = app_with_state();
    create_project(&app);
    assert!(get_line(state(&app), 999).is_none());
}

#[test]
fn test_get_line_returns_line() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let line = get_line(state(&app), id).unwrap();
    assert_eq!(line.id, id);
}

#[test]
fn test_update_line_fails_missing() {
    let app = app_with_state();
    create_project(&app);
    let result = line::update_line(state(&app), 99, LineUpdates::default());
    assert_failure_contains(&result, "That line no longer exists.");
}

#[test]
fn test_update_line_updates_name() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let updates = LineUpdates {
        name: Some(Some("Updated".to_string())),
        ..Default::default()
    };
    let result = line::update_line(state(&app), id, updates);
    assert_success(&result);
    let line = get_line(state(&app), id).unwrap();
    assert_eq!(line.name, Some("Updated".to_string()));
}

#[test]
fn test_update_line_updates_color() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let updates = LineUpdates {
        color: Some("#123456".to_string()),
        ..Default::default()
    };
    let result = line::update_line(state(&app), id, updates);
    assert_success(&result);
    let line = get_line(state(&app), id).unwrap();
    assert_eq!(line.color, "#123456".to_string());
}

#[test]
fn test_delete_line_fails_missing() {
    let app = app_with_state();
    create_project(&app);
    let result = line::delete_line(state(&app), 22);
    assert_failure_contains(&result, "That line no longer exists.");
}

#[test]
fn test_delete_line_removes_line() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = line::delete_line(state(&app), id);
    assert_success(&result);
    assert!(get_line(state(&app), id).is_none());
}

#[test]
fn test_move_line_fails_missing() {
    let app = app_with_state();
    create_project(&app);
    let result = line::move_line(state(&app), 22, Coordinates::new(1.0, 1.0, 0.0));
    assert_failure_contains(&result, "Line not found");
}

#[test]
fn test_move_line_success() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = line::move_line(state(&app), id, Coordinates::new(2.0, -3.0, 0.0));
    assert_success(&result);
}

#[test]
fn test_move_segment_moves_connected_lines() {
    let app = app_with_state();
    create_project(&app);
    let line_a = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let line_b = create_line_with_shots(&app, vec![shot_data(1.0)]);

    assert_success(&station::merge_stations(
        state(&app),
        StationRef::new(line_a, 1),
        StationRef::new(line_b, 0),
        None,
        None,
    ));

    // Every slot of both lines (one piece through the junction) moves by
    // the delta; positions are derived, so the wire stations are the oracle.
    let slot_xy = |app: &tauri::App<MockRuntime>| -> BTreeMap<(LineId, u32), (f64, f64)> {
        get_project_state(app)
            .expect("project state")
            .stations
            .iter()
            .map(|s| {
                (
                    (s.station_ref.line_id, s.station_ref.station_index),
                    (s.coordinates.x, s.coordinates.y),
                )
            })
            .collect()
    };
    let before = slot_xy(&app);

    let delta = Coordinates::new(3.0, -2.0, 0.0);
    assert_success(&line::move_segment(state(&app), line_a, delta));

    let after = slot_xy(&app);
    assert_eq!(before.len(), 4, "two slots per line");
    assert_eq!(
        before.keys().collect::<Vec<_>>(),
        after.keys().collect::<Vec<_>>()
    );
    for (slot, (x0, y0)) in &before {
        let (x1, y1) = after[slot];
        assert!(
            (x1 - (x0 + delta.x)).abs() < 1e-6 && (y1 - (y0 + delta.y)).abs() < 1e-6,
            "slot {slot:?} must move by the delta: ({x0}, {y0}) -> ({x1}, {y1})"
        );
    }
    assert!(before.keys().any(|(line, _)| *line == line_b));
}

#[test]
fn test_create_line_with_validation_warnings() {
    let app = app_with_state();
    create_project(&app);
    let result = line::create_line(
        state(&app),
        Some("Line".to_string()),
        None,
        None,
        "#4ecdc4".to_string(),
        None,
        vec![shot_data(0.05)],
        None,
        None,
    );
    assert!(result.success);
    assert!(!result.warnings.is_empty());
}

// === Shot commands ===

#[test]
fn test_create_shot_fails_without_project() {
    let app = app_with_state();
    let result = shot::create_shot(state(&app), 0, shot_data(1.0), None, None);
    assert_failure_contains(&result, "No project open");
}

#[test]
fn test_create_shot_fails_invalid_line() {
    let app = app_with_state();
    create_project(&app);
    let result = shot::create_shot(state(&app), 99, shot_data(1.0), None, None);
    assert_failure_contains(&result, "That line no longer exists.");
}

#[test]
fn test_create_shot_success_adds_shot() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![]);
    let result = shot::create_shot(state(&app), id, shot_data(1.0), None, None);
    assert_success(&result);
    let line = get_line(state(&app), id).unwrap();
    assert_eq!(line.shots.len(), 1);
}

#[test]
fn test_create_shot_after_shot_id_inserts() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0), shot_data(2.0)]);
    let result = shot::create_shot(state(&app), id, shot_data(3.0), Some(0), None);
    assert_success(&result);
    let line = get_line(state(&app), id).unwrap();
    assert_eq!(line.shots.len(), 3);
    assert_eq!(line.shots[1].length, 3.0);
}

#[test]
fn test_create_shot_returns_warning_for_short() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![]);
    let result = shot::create_shot(state(&app), id, shot_data(0.05), None, None);
    assert!(result.success);
    assert!(!result.warnings.is_empty());
    assert!(
        result.shot_id.is_some(),
        "shot_id must be returned even when warnings are present"
    );
}

#[test]
fn test_create_shot_rejects_both_after_and_before() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0), shot_data(2.0)]);
    let result = shot::create_shot(state(&app), id, shot_data(3.0), Some(0), Some(1));
    assert_failure_contains(&result, "Cannot specify both");
}

#[test]
fn test_create_shot_before_inserts_at_position() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0), shot_data(2.0)]);
    // Insert before the first shot (position 0)
    let result = shot::create_shot(state(&app), id, shot_data(5.0), None, Some(0));
    assert_success(&result);
    assert!(
        result.shot_id.is_some(),
        "shot_id must be returned on success"
    );
    let line = get_line(state(&app), id).unwrap();
    assert_eq!(line.shots.len(), 3);
    assert_eq!(
        line.shots[0].length, 5.0,
        "New shot should be at position 0 (prepended)"
    );
    assert_eq!(line.shots[1].length, 1.0);
    assert_eq!(line.shots[2].length, 2.0);
}

#[test]
fn test_create_shot_wrapper_strips_a_client_named_uuid() {
    // Identity is not the caller's to name (#423): `create_shot_impl` clears
    // `ShotData::uuid` before building the command. The executor clears its own
    // copy too, but `execute` records the command AS RECEIVED into the undo
    // stack, which every save persists - so the persisted-history assertion
    // below is the one only the wrapper's clear can hold.
    const SPOOFED: &str = "ffffffff-0000-4000-8000-000000000423";
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = shot::create_shot_impl(
        state(&app).inner(),
        id,
        ShotData {
            uuid: Some(SPOOFED.to_string()),
            ..shot_data(2.0)
        },
        None,
        None,
    );
    assert_success(&result);
    let line = get_line(state(&app), id).unwrap();
    let created = line.shots.last().unwrap();
    assert_ne!(
        created.uuid, SPOOFED,
        "the wrapper must clear a client-named identity before execution"
    );
    assert!(!created.uuid.is_empty(), "and the shot still gets a mint");

    let dir = TempDir::new().unwrap();
    let path = save_project_to_temp(&app, &dir);
    let decoded = decode_v2(&path);
    assert!(
        !decoded.extras.history.undo.is_empty(),
        "the save must persist the undo history"
    );
    let text = fs::read_to_string(&path).unwrap();
    assert!(
        !text.contains(SPOOFED),
        "a client-named uuid must reach neither the survey nor the persisted history"
    );
}

#[test]
fn test_update_shot_fails_missing() {
    let app = app_with_state();
    create_project(&app);
    // A line that is not there names the line (0.6.0 named the shot).
    let result = shot::update_shot(state(&app), 0, 999, ShotUpdates::default());
    assert_failure_contains(&result, "That line no longer exists.");
    // A shot that is not on an existing line names the shot.
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = shot::update_shot(state(&app), id, 999, ShotUpdates::default());
    assert_failure_contains(&result, "That shot no longer exists.");
}

#[test]
fn test_update_shot_updates_length() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let updates = ShotUpdates {
        length: Some(12.0),
        ..Default::default()
    };
    let result = shot::update_shot(state(&app), id, 0, updates);
    assert_success(&result);
    let line = get_line(state(&app), id).unwrap();
    assert_eq!(line.shots[0].length, 12.0);
}

#[test]
fn test_update_shot_updates_comment() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let updates = ShotUpdates {
        comment: Some(Some("note".to_string())),
        ..Default::default()
    };
    let result = shot::update_shot(state(&app), id, 0, updates);
    assert_success(&result);
    let line = get_line(state(&app), id).unwrap();
    assert_eq!(line.shots[0].comment, Some("note".to_string()));
}

#[test]
fn test_delete_shot_fails_missing() {
    let app = app_with_state();
    create_project(&app);
    let result = shot::delete_shot(state(&app), 0, 1);
    assert_failure_contains(&result, "no longer exists.");
}

#[test]
fn test_delete_shot_removes_shot() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = shot::delete_shot(state(&app), id, 0);
    assert_success(&result);
    let line = get_line(state(&app), id).unwrap();
    assert!(line.shots.is_empty());
}

/// The second half takes the colour the frontend sends (`colorB`, the
/// colour a new line gets, as Split Line Here's second half; demo finding
/// I-9: both halves of a Delete & Split kept the line's colour). Injection:
/// dropping `color_b` from the split leaves line B in line A's colour.
#[test]
fn test_delete_shot_and_split_creates_new_line() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0), shot_data(2.0), shot_data(3.0)]);
    let line_state = get_line(state(&app), id).unwrap();
    let shot_id = line_state.shots[1].id;
    let color = line_state.color;
    assert_ne!(color, "#00aa55");

    let result = shot::delete_shot_and_split(
        state(&app),
        id,
        shot_id,
        "Line A".to_string(),
        "Line B".to_string(),
        Some("#00aa55".to_string()),
    );
    assert_success(&result);
    let new_id = result.line_id.expect("new line id");

    let line_a = get_line(state(&app), id).unwrap();
    let line_b = get_line(state(&app), new_id).unwrap();
    assert_eq!(line_a.name, Some("Line A".to_string()));
    assert_eq!(line_b.name, Some("Line B".to_string()));
    assert_eq!(line_a.shots.len(), 1);
    assert_eq!(line_b.shots.len(), 1);
    assert_eq!(line_a.color, color);
    assert_eq!(line_b.color, "#00aa55");
}

/// The range split colours its second half the same way (I-9); without a
/// colour both halves keep the line's, as 0.6.0's split did.
#[test]
fn test_delete_shot_range_split_colours_the_new_line() {
    let app = app_with_state();
    create_project(&app);
    let shots = (1..=5).map(|i| shot_data(f64::from(i))).collect();
    let id = create_line_with_shots(&app, shots);
    let line_state = get_line(state(&app), id).unwrap();
    let (first, last) = (line_state.shots[1].id, line_state.shots[2].id);
    let color = line_state.color;

    let result = shot::delete_shot_range_split(
        state(&app),
        id,
        first,
        last,
        "Line A".to_string(),
        "Line B".to_string(),
        Some("#123456".to_string()),
    );
    assert_success(&result);
    let new_id = result.line_id.expect("new line id");
    assert_eq!(get_line(state(&app), id).unwrap().color, color);
    assert_eq!(get_line(state(&app), new_id).unwrap().color, "#123456");

    assert!(state(&app).undo().success);
    let result = shot::delete_shot_range_split(
        state(&app),
        id,
        first,
        last,
        "Line A".to_string(),
        "Line B".to_string(),
        None,
    );
    assert_success(&result);
    let new_id = result.line_id.expect("new line id");
    assert_eq!(get_line(state(&app), new_id).unwrap().color, color);
}

#[test]
fn test_delete_last_shot_and_line_removes_line() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let line_state = get_line(state(&app), id).unwrap();
    let shot_id = line_state.shots[0].id;

    let result = shot::delete_last_shot_and_line(state(&app), id, shot_id);
    assert_success(&result);
    assert!(get_line(state(&app), id).is_none());
}

#[test]
fn test_set_shot_kind_fails_missing() {
    let app = app_with_state();
    create_project(&app);
    let result = shot::set_shot_kind(state(&app), 0, 999, ShotKind::Jump);
    assert_failure_contains(&result, "That line no longer exists.");
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = shot::set_shot_kind(state(&app), id, 999, ShotKind::Jump);
    assert_failure_contains(&result, "That shot no longer exists.");
}

#[test]
fn test_set_shot_kind_sets_jump() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = shot::set_shot_kind(state(&app), id, 0, ShotKind::Jump);
    assert_success(&result);
    let line = get_line(state(&app), id).unwrap();
    assert_eq!(line.shots[0].kind, ShotKind::Jump);
}

#[test]
fn test_set_shot_kind_sets_reference() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = shot::set_shot_kind(state(&app), id, 0, ShotKind::Reference);
    assert_success(&result);
    let line = get_line(state(&app), id).unwrap();
    assert_eq!(line.shots[0].kind, ShotKind::Reference);
}

#[test]
fn test_set_shot_kind_back_to_normal() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    let _ = shot::set_shot_kind(state(&app), id, 0, ShotKind::Jump);
    let result = shot::set_shot_kind(state(&app), id, 0, ShotKind::Normal);
    assert_success(&result);
    let line = get_line(state(&app), id).unwrap();
    assert_eq!(line.shots[0].kind, ShotKind::Normal);
}

#[test]
fn test_set_shot_kind_undo_restores_previous_kind() {
    // The old boolean toggle inverted itself; a 3-way kind must carry the
    // captured previous value (#27 q12). Jump -> Reference must undo to Jump,
    // NOT to Normal.
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(1.0)]);
    assert_success(&shot::set_shot_kind(state(&app), id, 0, ShotKind::Jump));
    assert_success(&shot::set_shot_kind(
        state(&app),
        id,
        0,
        ShotKind::Reference,
    ));

    assert_success(&history::undo_impl(state(&app).inner()));

    let line = get_line(state(&app), id).unwrap();
    assert_eq!(
        line.shots[0].kind,
        ShotKind::Jump,
        "undo must restore the captured previous kind, not toggle to Normal"
    );
}

// === Station commands ===

#[test]
fn test_merge_stations_fails_without_project() {
    let app = app_with_state();
    let result = station::merge_stations(
        state(&app),
        StationRef::new(0, 0),
        StationRef::new(1, 0),
        None,
        None,
    );
    assert_failure_contains(&result, "No project open");
}

#[test]
fn test_merge_stations_fails_same_line() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = station::merge_stations(
        state(&app),
        StationRef::new(0, 0),
        StationRef::new(0, 1),
        None,
        None,
    );
    assert_failure_contains(&result, "same line");
}

#[test]
fn test_merge_stations_success_between_lines() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = station::merge_stations(
        state(&app),
        StationRef::new(0, 1),
        StationRef::new(1, 0),
        None,
        None,
    );
    assert_success(&result);
    // A merge is one shared station: both slots carry its id.
    let project = state(&app).get_project_state().unwrap();
    assert_eq!(
        project.station_at(StationRef::new(0, 1)),
        project.station_at(StationRef::new(1, 0))
    );
    let wire = get_project_state(&app).unwrap();
    assert_eq!(wire.project.station_merges.len(), 1);
}

#[test]
fn test_unmerge_stations_noop_success() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = station::unmerge_stations(state(&app), StationRef::new(0, 0), None, None);
    assert_success(&result);
}

#[test]
fn test_unmerge_stations_removes_merge() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    assert_success(&station::merge_stations(
        state(&app),
        StationRef::new(0, 1),
        StationRef::new(1, 0),
        None,
        None,
    ));
    let result = station::unmerge_stations(state(&app), StationRef::new(0, 1), None, None);
    assert_success(&result);
    // The slot's line is detached: the two slots no longer share a station.
    let project = state(&app).get_project_state().unwrap();
    assert_ne!(
        project.station_at(StationRef::new(0, 1)),
        project.station_at(StationRef::new(1, 0))
    );
    let wire = get_project_state(&app).unwrap();
    assert!(wire.project.station_merges.is_empty());
}

/// Review finding UX-4 and I-1: the Detach dialog's preview says what the
/// line gets, and the detach gives exactly that: the merged line its own
/// station back. Detaching the other line (the junction's own) keeps the
/// junction on it and gives the merged line its station back all the same.
#[test]
fn test_preview_detach_line_names_what_the_detach_gives() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let before = state(&app).get_project_state().unwrap();
    let (a1, b0) = (StationRef::new(0, 1), StationRef::new(1, 0));
    let own = |p: &Project, slot| {
        let id = p.station_at(slot).unwrap();
        (id, p.stations[&id].name.clone())
    };
    let (a1_own, b0_own) = (own(&before, a1), own(&before, b0));
    assert_success(&station::merge_stations(state(&app), a1, b0, None, None));
    let previews = [
        station::preview_detach_line(state(&app), a1, 0, None).unwrap(),
        station::preview_detach_line(state(&app), a1, 1, None).unwrap(),
    ];
    let restored: Vec<_> = previews.iter().filter(|p| p.restored && !p.kept).collect();
    assert_eq!(
        restored.len(),
        1,
        "only the retired station's line gets it back itself: {previews:?}"
    );
    let (line, slot, was) = if previews[0].kept {
        (1, b0, &b0_own)
    } else {
        (0, a1, &a1_own)
    };
    assert_eq!((restored[0].station_id, &restored[0].name), (was.0, &was.1));
    let keeping: Vec<_> = previews.iter().filter(|p| p.kept).collect();
    assert_eq!(
        keeping.len(),
        1,
        "the junction's own line keeps it: {previews:?}"
    );
    assert_eq!((keeping[0].station_id, &keeping[0].name), (was.0, &was.1));
    let other = if line == 0 { b0 } else { a1 };
    assert_success(&station::unmerge_station_pair(
        state(&app),
        other,
        slot,
        None,
        None,
    ));
    let after = state(&app).get_project_state().unwrap();
    assert_eq!(
        own(&after, slot),
        was.clone(),
        "the line has its own station back"
    );
    assert!(station::preview_detach_line(state(&app), slot, line, None).is_err());
}

#[test]
fn test_set_zero_datum_success() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let gps = GpsCoordinates {
        latitude: 1.0,
        longitude: 2.0,
        depth_reference: 3.0,
    };
    let result = station::set_zero_datum(state(&app), StationRef::new(0, 0), gps, None, None);
    assert_success(&result);
}

#[test]
fn test_set_zero_datum_fails_invalid_station() {
    let app = app_with_state();
    create_project(&app);
    let gps = GpsCoordinates {
        latitude: 1.0,
        longitude: 2.0,
        depth_reference: 3.0,
    };
    let result = station::set_zero_datum(state(&app), StationRef::new(0, 99), gps, None, None);
    assert_failure_contains(&result, "does not exist");
}

#[test]
fn test_remove_zero_datum_fails_when_not_zero() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = station::remove_zero_datum(state(&app), StationRef::new(0, 0));
    assert_failure_contains(&result, "not a zero datum");
}

#[test]
fn test_remove_zero_datum_success() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let gps = GpsCoordinates {
        latitude: 1.0,
        longitude: 2.0,
        depth_reference: 3.0,
    };
    let _ = station::set_zero_datum(state(&app), StationRef::new(0, 0), gps, None, None);
    let result = station::remove_zero_datum(state(&app), StationRef::new(0, 0));
    assert_success(&result);
}

#[test]
fn test_move_station_fails_without_project() {
    let app = app_with_state();
    let result = station::move_station(
        state(&app),
        StationRef::new(0, 0),
        Coordinates::new(1.0, 1.0, 0.0),
    );
    assert_failure_contains(&result, "No project open");
}

#[test]
fn test_move_station_fails_invalid_line() {
    let app = app_with_state();
    create_project(&app);
    let result = station::move_station(
        state(&app),
        StationRef::new(99, 0),
        Coordinates::new(1.0, 1.0, 0.0),
    );
    assert_failure_contains(&result, "Line not found");
}

#[test]
fn test_move_station_fails_invalid_index() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = station::move_station(
        state(&app),
        StationRef::new(0, 5),
        Coordinates::new(1.0, 1.0, 0.0),
    );
    assert_failure_contains(&result, "Invalid station index");
}

#[test]
fn test_move_station_success() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let result = station::move_station(
        state(&app),
        StationRef::new(0, 0),
        Coordinates::new(1.0, 1.0, 0.0),
    );
    assert_success(&result);
}

// === Import commands ===

#[test]
fn test_import_dmp_missing_file_err() {
    let missing = PathBuf::from("/tmp/does-not-exist.dmp");
    let result = import::import_dmp(missing);
    assert!(result.is_err());
}

#[test]
fn test_calculate_file_hash_empty() {
    let file = NamedTempFile::new().unwrap();
    let hash = import::calculate_file_hash(file.path().to_path_buf()).unwrap();
    assert_eq!(
        hash,
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
}

#[test]
fn test_calculate_file_hash_known_abc() {
    let file = NamedTempFile::new().unwrap();
    fs::write(file.path(), b"abc").unwrap();
    let hash = import::calculate_file_hash(file.path().to_path_buf()).unwrap();
    assert_eq!(
        hash,
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

#[test]
fn test_calculate_file_hash_known_linebreak() {
    let file = NamedTempFile::new().unwrap();
    fs::write(file.path(), b"line1\n").unwrap();
    let hash = import::calculate_file_hash(file.path().to_path_buf()).unwrap();
    assert_eq!(
        hash,
        "cd205f1f8b8ab1bf7da554fd3460b5d377c587eb7fa4f394c3f403af3a787a1b"
    );
}

#[test]
fn test_check_duplicate_import_false_no_project() {
    let app = app_with_state();
    let result = import::check_duplicate_import(state(&app), "hash1".to_string()).unwrap();
    assert!(!result);
}

#[test]
fn test_track_imported_file_fails_no_project() {
    let app = app_with_state();
    let result = import::track_imported_file(state(&app), "hash1".to_string());
    assert_failure_contains(&result, "No project open");
}

#[test]
fn test_track_imported_file_then_check_true() {
    let app = app_with_state();
    create_project(&app);
    let _ = import::track_imported_file(state(&app), "hash1".to_string());
    let result = import::check_duplicate_import(state(&app), "hash1".to_string()).unwrap();
    assert!(result);
}

#[test]
fn test_track_imported_file_idempotent() {
    let app = app_with_state();
    create_project(&app);
    let _ = import::track_imported_file(state(&app), "hash1".to_string());
    let _ = import::track_imported_file(state(&app), "hash1".to_string());
    let project_state = get_project_state(&app).unwrap();
    assert_eq!(project_state.project.imported_file_hashes.len(), 1);
}

#[test]
fn test_check_duplicate_import_false_before_track() {
    let app = app_with_state();
    create_project(&app);
    let result = import::check_duplicate_import(state(&app), "hash2".to_string()).unwrap();
    assert!(!result);
}

// === Export commands ===

#[test]
fn test_export_csv_fails_no_project() {
    let app = app_with_state();
    let result = export::export_csv(state(&app), PathBuf::from("/tmp/out.csv"));
    assert!(result.is_err());
}

#[test]
fn test_export_json_fails_no_project() {
    let app = app_with_state();
    let result = export::export_json(state(&app), PathBuf::from("/tmp/out.json"));
    assert!(result.is_err());
}

#[test]
fn test_export_image_fails_no_project() {
    let app = app_with_state();
    let options = crate::export::ExportImageOptions::default();
    let result =
        export::export_image_impl(state(&app).inner(), PathBuf::from("/tmp/out.png"), options);
    assert!(result.is_err());
}

#[test]
fn test_export_value_histogram_needs_a_project_and_bins_its_stations() {
    use crate::export::color_scale::ExportValueKind;
    let app = app_with_state();
    assert!(export::export_value_histogram_impl(
        state(&app).inner(),
        ExportValueKind::Depth,
        16,
        None
    )
    .is_err());
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0), shot_data(2.0)]);
    let depth =
        export::export_value_histogram_impl(state(&app).inner(), ExportValueKind::Depth, 16, None)
            .expect("depth histogram");
    assert_eq!(depth.counts.len(), 16);
    assert_eq!(depth.counts.iter().sum::<u32>(), 3, "one count per station");
    let distance = export::export_value_histogram_impl(
        state(&app).inner(),
        ExportValueKind::Distance,
        4,
        None,
    )
    .expect("distance histogram");
    assert_eq!(distance.counts.len(), 4);
    assert_eq!(distance.min, 0.0);
}

#[test]
fn test_export_csv_fails_when_directory_missing() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let missing_dir = dir.path().join("missing");
    let path = missing_dir.join("out.csv");
    let result = export::export_csv(state(&app), path.clone());
    assert!(result.is_err());
    assert!(!path.exists());
}

#[test]
fn test_export_json_fails_when_directory_missing() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let missing_dir = dir.path().join("missing");
    let path = missing_dir.join("out.json");
    let result = export::export_json(state(&app), path.clone());
    assert!(result.is_err());
    assert!(!path.exists());
}

#[test]
fn test_export_image_fails_when_directory_missing() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let missing_dir = dir.path().join("missing");
    let path = missing_dir.join("out.svg");
    let mut options = crate::export::ExportImageOptions::default();
    options.format = crate::export::ImageFormat::Svg;
    let result = export::export_image_impl(state(&app).inner(), path.clone(), options);
    assert!(result.is_err());
    assert!(!path.exists());
}

#[test]
fn test_export_image_refuses_to_overwrite_open_project_file() {
    // Exporting an image over the open project's own `.stalx` would corrupt the
    // live database (image export does a raw file write). The guard must reject
    // that path before any write, leaving the project file intact.
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let saved_path = save_project_to_temp(&app, &dir);

    let mut options = crate::export::ExportImageOptions::default();
    options.format = crate::export::ImageFormat::Svg;
    let result = export::export_image_impl(state(&app).inner(), saved_path.clone(), options);
    assert!(
        result.is_err(),
        "must refuse to export an image over the open project file"
    );
    assert!(
        result.unwrap_err().contains("open project"),
        "error must explain the clobber guard"
    );
    // The project database on disk is untouched (still present, not an SVG).
    assert!(saved_path.exists());
}

#[test]
fn test_export_image_refuses_to_overwrite_the_plnx_sibling() {
    // `<project>.plnx` holds EVERY saved dive plan for the open project. The
    // text exports and the dive-profile export have always refused it via
    // `is_project_owned_file`; the image export used the narrower
    // `is_open_project_file`, so a PNG/SVG/PDF aimed at that path was written
    // and took the whole plan store with it. The path is not reachable through
    // the save dialog (the frontend forces the extension), but the IPC boundary
    // takes an arbitrary path from the webview - which is the boundary the
    // guard exists for, and which the export fuzzer drives.
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let saved_path = save_project_to_temp(&app, &dir);
    let plnx = saved_path.with_extension("plnx");
    // A project with no saved plan has no sibling to protect, so the guard has
    // nothing to canonicalize - the refusal only applies to a `.plnx` that is
    // really there, exactly as for the `.stalx`.
    fs::write(&plnx, b"dive plans").unwrap();

    let mut options = crate::export::ExportImageOptions::default();
    options.format = crate::export::ImageFormat::Svg;
    let result = export::export_image_impl(state(&app).inner(), plnx.clone(), options);
    assert!(
        result.is_err(),
        "an image export must refuse the open project's .plnx sibling"
    );
    assert!(
        result.unwrap_err().contains("open project"),
        "error must explain the clobber guard"
    );
    assert_eq!(
        fs::read(&plnx).unwrap(),
        b"dive plans",
        "the plan store must be byte-for-byte untouched"
    );
}

#[test]
fn test_text_exports_refuse_to_overwrite_the_plnx_sibling() {
    // The control for the test above: the text exports were already correct, so
    // a regression that narrowed THEIR guard would otherwise go unnoticed.
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let saved_path = save_project_to_temp(&app, &dir);
    let plnx = saved_path.with_extension("plnx");
    fs::write(&plnx, b"dive plans").unwrap();

    for res in [
        export::export_csv(state(&app), plnx.clone()),
        export::export_json(state(&app), plnx.clone()),
        export::export_tml(state(&app), plnx.clone()).map(|_| ()),
    ] {
        assert!(res.is_err(), "text export must refuse the .plnx sibling");
        assert!(
            res.unwrap_err().contains("open project"),
            "error must explain the clobber guard"
        );
    }
    assert_eq!(fs::read(&plnx).unwrap(), b"dive plans");
}

#[test]
fn test_text_exports_refuse_to_overwrite_open_project_file() {
    // CSV/JSON/TML exports do raw file writes too; exporting over the open
    // project's own `.stalx` would corrupt the live database. The guard must
    // reject before any write, leaving the DB bytes byte-for-byte intact.
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let saved_path = save_project_to_temp(&app, &dir);
    let before = fs::read(&saved_path).unwrap();

    for res in [
        export::export_csv(state(&app), saved_path.clone()),
        export::export_json(state(&app), saved_path.clone()),
        export::export_tml(state(&app), saved_path.clone()).map(|_| ()),
    ] {
        assert!(
            res.is_err(),
            "text export must refuse the open project path"
        );
        assert!(
            res.unwrap_err().contains("open project"),
            "error must explain the clobber guard"
        );
    }
    // Byte-for-byte identical: no export path touched the DB.
    assert_eq!(fs::read(&saved_path).unwrap(), before);
}

#[test]
fn test_export_image_rejects_zero_dpi() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("out.png");
    let mut options = crate::export::ExportImageOptions::default();
    options.format = crate::export::ImageFormat::Png;
    options.dpi = 0;
    let result = export::export_image_impl(state(&app).inner(), path.clone(), options);
    assert!(result.is_err());
    assert!(!path.exists());
}

#[test]
fn test_export_json_overwrites_existing_file() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("out.json");
    fs::write(&path, "sentinel").unwrap();
    export::export_json(state(&app), path.clone()).unwrap();
    let contents = fs::read_to_string(&path).unwrap();
    assert!(contents.contains("\"project\""));
    assert!(!contents.contains("sentinel"));
}

#[test]
fn test_export_csv_success_creates_file() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("out.csv");
    export::export_csv(state(&app), path.clone()).unwrap();
    assert!(path.exists());
}

#[test]
fn test_export_json_success_creates_file() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("out.json");
    export::export_json(state(&app), path.clone()).unwrap();
    assert!(path.exists());
}

#[test]
fn test_export_image_success_creates_file() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(1.0)]);
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("out.svg");
    let mut options = crate::export::ExportImageOptions::default();
    options.format = crate::export::ImageFormat::Svg;
    export::export_image_impl(state(&app).inner(), path.clone(), options).unwrap();
    assert!(path.exists());
}

#[test]
fn test_export_roundtrip_includes_reference_and_comment() {
    let app = app_with_state();
    create_project(&app);
    let shot = ShotData {
        azimuth_in: 12.0,
        azimuth_out: 15.0,
        length: 8.25,
        depth_in: 1.0,
        depth_out: 2.0,
        left: Some(0.3),
        right: Some(0.4),
        up: Some(0.5),
        down: Some(0.6),
        comment: Some("note,with comma".to_string()),
        ..Default::default()
    };
    let line_id = create_line_with_shots(&app, vec![shot]);
    assert_success(&shot::set_shot_kind(
        state(&app),
        line_id,
        0,
        ShotKind::Jump,
    ));

    let dir = TempDir::new().unwrap();
    let csv_path = dir.path().join("export.csv");
    let json_path = dir.path().join("export.json");

    export::export_csv(state(&app), csv_path.clone()).unwrap();
    export::export_json(state(&app), json_path.clone()).unwrap();

    let csv_contents = fs::read_to_string(&csv_path).unwrap();
    assert!(csv_contents.starts_with("line,from,to,from_id,to_id,"));
    assert!(csv_contents.contains("\"note,with comma\""));
    // #27 replaced the boolean `is_reference` column with the 3-way `kind`,
    // so the export now names the kind instead of emitting "true".
    assert!(csv_contents.contains(",kind,comment"));
    assert!(csv_contents.contains("Jump"));

    let json_contents = fs::read_to_string(&json_path).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json_contents).unwrap();
    let shot_json = &parsed["lines"][0]["shots"][0];
    assert_eq!(shot_json["kind"], "Jump");
    assert_eq!(shot_json["comment"], "note,with comma");
    assert!(shot_json["lrud"].is_array());
}

// === Cache commands ===

#[test]
fn test_get_cache_stats_empty_when_disabled() {
    let app = app_with_state();
    let cache = state(&app).tile_cache();
    let mut guard = cache.lock().unwrap();
    *guard = None;
    drop(guard);
    let stats = cache::get_cache_stats(state(&app)).unwrap();
    assert_eq!(stats.total_tiles, 0);
    assert_eq!(stats.total_bytes, 0);
    assert!(stats.providers.is_empty());
}

#[test]
fn test_get_cache_stats_counts_provider() {
    let app = app_with_state();
    let cache = state(&app).tile_cache();
    {
        let mut guard = cache.lock().unwrap();
        *guard = Some(crate::cache::TileCache::in_memory(1, 30).unwrap());
        let c = guard.as_mut().unwrap();
        c.put_granted("esri", 1, 2, 3, b"data", "image/png")
            .unwrap();
    }
    let stats = cache::get_cache_stats(state(&app)).unwrap();
    assert_eq!(stats.total_tiles, 1);
    assert_eq!(stats.providers.get("esri").unwrap().tiles, 1);
}

#[test]
fn test_clear_tile_cache_noop_when_disabled() {
    let app = app_with_state();
    let cache = state(&app).tile_cache();
    let mut guard = cache.lock().unwrap();
    *guard = None;
    drop(guard);
    let result = cache::clear_tile_cache(state(&app), None);
    assert!(result.is_ok());
}

#[test]
fn test_clear_tile_cache_all_clears() {
    let app = app_with_state();
    let cache = state(&app).tile_cache();
    {
        let mut guard = cache.lock().unwrap();
        *guard = Some(crate::cache::TileCache::in_memory(1, 30).unwrap());
        let c = guard.as_mut().unwrap();
        c.put_granted("esri", 1, 2, 3, b"data", "image/png")
            .unwrap();
    }
    cache::clear_tile_cache(state(&app), None).unwrap();
    let stats = cache::get_cache_stats(state(&app)).unwrap();
    assert_eq!(stats.total_tiles, 0);
}

#[test]
fn test_clear_tile_cache_provider_only_clears() {
    let app = app_with_state();
    let cache = state(&app).tile_cache();
    {
        let mut guard = cache.lock().unwrap();
        *guard = Some(crate::cache::TileCache::in_memory(1, 30).unwrap());
        let c = guard.as_mut().unwrap();
        c.put_granted("esri", 1, 2, 3, b"data", "image/png")
            .unwrap();
        c.put_granted("other", 1, 2, 3, b"data", "image/png")
            .unwrap();
    }
    cache::clear_tile_cache(state(&app), Some("esri".to_string())).unwrap();
    let stats = cache::get_cache_stats(state(&app)).unwrap();
    assert_eq!(stats.total_tiles, 1);
    assert!(stats.providers.contains_key("other"));
}

// A fresh tile with a server cache grant is returned before any tilemap or
// imagery request. This also exercises the command's default cache config.
#[test]
fn test_fetch_tile_cache_hit_returns_data() {
    let app = app_with_state();
    let cache = state(&app).tile_cache();
    {
        let mut guard = cache.lock().unwrap();
        *guard = Some(crate::cache::TileCache::in_memory(1, 30).unwrap());
        let c = guard.as_mut().unwrap();
        c.put_granted("mapbox", 1, 2, 3, b"data", "image/png")
            .unwrap();
    }
    // Through the impl, not the command: the command takes a concrete
    // `AppHandle` for the telemetry collector, and these run on `MockRuntime`.
    // `None` skips only the tracking call.
    let bytes = tauri::async_runtime::block_on(cache::fetch_tile_impl(
        None,
        state(&app).inner(),
        "mapbox".to_string(),
        1,
        2,
        3,
    ))
    .unwrap();
    assert_eq!(bytes, b"data");
}

/// A provider from `map.custom_providers` serves through the same command, so
/// a provider added in Settings works on Android (which uses this path) too.
#[test]
fn test_fetch_tile_serves_a_custom_provider_from_config() {
    let app = app_with_state();
    let entry = crate::config::CustomTileProviderConfig {
        preset: None,
        cache_enabled: true,
        cache_ttl_days: None,
        id: "custom-a".to_string(),
        name: "Imagery".to_string(),
        url_template: "https://imagery.example.invalid/{z}/{x}/{y}".to_string(),
        api_key: String::new(),
        attribution: String::new(),
        tile_size: 256,
        min_zoom: 0,
        max_zoom: 19,
        attribution_notice: None,
        attribution_url: None,
        service_info_url: None,
        tilemap_url_template: None,
    };
    let namespace = entry.tile_namespace();
    state(&app)
        .modify_config(|config| {
            config.map.custom_providers = vec![entry];
            Ok(())
        })
        .unwrap();
    let cache = state(&app).tile_cache();
    {
        let mut guard = cache.lock().unwrap();
        *guard = Some(crate::cache::TileCache::in_memory(1, 30).unwrap());
        let tiles = guard.as_mut().unwrap();
        tiles
            .put_granted(&namespace, 1, 2, 3, b"custom", "image/png")
            .unwrap();
        // A tile stored under a different revision of the same id (the
        // provider before an edit re-pointed it) is never served.
        tiles
            .put_granted("custom-a@00000000", 1, 2, 4, b"old", "image/png")
            .unwrap();
    }
    let fetch = |x: u32| {
        tauri::async_runtime::block_on(cache::fetch_tile_impl(
            None,
            state(&app).inner(),
            "custom-a".to_string(),
            1,
            2,
            x,
        ))
    };
    assert_eq!(fetch(3).unwrap(), b"custom");
    assert!(fetch(4).is_err(), "the old revision's tile is not served");
}

/// Saving a re-pointed provider frees its old revision's tiles; a rename keeps
/// them (the namespace did not move), and another provider's are untouched.
#[test]
fn test_saving_a_repointed_provider_drops_its_old_tiles_and_a_rename_keeps_them() {
    let app = app_with_state();
    let entry = |id: &str, url: &str| crate::config::CustomTileProviderConfig {
        preset: None,
        cache_enabled: true,
        cache_ttl_days: None,
        id: id.to_string(),
        name: "Imagery".to_string(),
        url_template: url.to_string(),
        api_key: String::new(),
        attribution: String::new(),
        tile_size: 256,
        min_zoom: 0,
        max_zoom: 19,
        attribution_notice: None,
        attribution_url: None,
        service_info_url: None,
        tilemap_url_template: None,
    };
    let a = entry("custom-a", "https://a.example.invalid/{z}/{x}/{y}");
    let b = entry("custom-b", "https://b.example.invalid/{z}/{x}/{y}");
    let (a_ns, b_ns) = (a.tile_namespace(), b.tile_namespace());
    let (a_seed, b_seed) = (a.clone(), b.clone());
    state(&app)
        .modify_config(|config| {
            config.map.custom_providers = vec![a_seed, b_seed];
            Ok(())
        })
        .unwrap();
    let cache = state(&app).tile_cache();
    {
        let mut guard = cache.lock().unwrap();
        *guard = Some(crate::cache::TileCache::in_memory(1, 30).unwrap());
        let tiles = guard.as_mut().unwrap();
        tiles
            .put_granted(&a_ns, 1, 0, 0, b"a", "image/png")
            .unwrap();
        tiles
            .put_granted(&b_ns, 1, 0, 0, b"b", "image/png")
            .unwrap();
    }
    let has = |namespace: &str| {
        cache
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .has_fresh_tile(namespace, 1, 0, 0)
    };

    let mut renamed = a.clone();
    renamed.name = "Renamed".to_string();
    let b_kept = b.clone();
    state(&app)
        .modify_config(|config| {
            config.map.custom_providers = vec![renamed, b_kept];
            Ok(())
        })
        .unwrap();
    assert!(has(&a_ns), "a rename keeps the cached imagery");

    let mut repointed = a;
    repointed.url_template = "https://a2.example.invalid/{z}/{x}/{y}".to_string();
    state(&app)
        .modify_config(|config| {
            config.map.custom_providers = vec![repointed, b];
            Ok(())
        })
        .unwrap();
    assert!(!has(&a_ns), "the old revision's tiles are gone");
    assert!(has(&b_ns), "another provider's tiles stay");
}

fn uncached_test_entry(cache_enabled: bool) -> crate::config::CustomTileProviderConfig {
    crate::config::CustomTileProviderConfig {
        preset: None,
        cache_enabled,
        cache_ttl_days: None,
        id: "custom-a".to_string(),
        name: "Imagery".to_string(),
        url_template: "https://imagery.example.invalid/{z}/{x}/{y}".to_string(),
        api_key: String::new(),
        attribution: String::new(),
        tile_size: 256,
        min_zoom: 0,
        max_zoom: 19,
        attribution_notice: None,
        attribution_url: None,
        service_info_url: None,
        tilemap_url_template: None,
    }
}

/// Turning a provider's caching off and saving drops its tiles at once, and a
/// tile that arrives afterwards (a fetch that started before the save) is not
/// stored: the save applies the provider's new retention to the open cache.
#[test]
fn test_saving_caching_off_drops_a_providers_tiles_and_stores_no_more() {
    let app = app_with_state();
    let on = uncached_test_entry(true);
    let namespace = on.tile_namespace();
    state(&app)
        .modify_config(|config| {
            config.map.custom_providers = vec![on];
            Ok(())
        })
        .unwrap();
    let cache = state(&app).tile_cache();
    {
        let mut guard = cache.lock().unwrap();
        *guard = Some(crate::cache::TileCache::in_memory(1, 30).unwrap());
        guard
            .as_mut()
            .unwrap()
            .put_granted(&namespace, 1, 0, 0, b"a", "image/png")
            .unwrap();
    }
    let held = || {
        cache
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .get_stats()
            .tile_count
    };
    assert_eq!(held(), 1);

    state(&app)
        .modify_config(|config| {
            config.map.custom_providers = vec![uncached_test_entry(false)];
            Ok(())
        })
        .unwrap();
    assert_eq!(held(), 0, "its tiles go on save");
    cache
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .put_granted(&namespace, 1, 0, 1, b"late", "image/png")
        .unwrap();
    assert_eq!(held(), 0, "and a late tile is not stored");
}

/// With a provider's caching off, a tile request never answers from the
/// cache, even when it holds one (stored before the setting changed).
#[test]
fn test_fetch_tile_skips_the_cache_for_a_provider_with_caching_off() {
    let app = app_with_state();
    let off = uncached_test_entry(false);
    let namespace = off.tile_namespace();
    state(&app)
        .modify_config(|config| {
            config.map.custom_providers = vec![off];
            Ok(())
        })
        .unwrap();
    {
        // A cache opened without the retention, so it holds the tile.
        let cache = state(&app).tile_cache();
        let mut guard = cache.lock().unwrap();
        *guard = Some(crate::cache::TileCache::in_memory(1, 30).unwrap());
        guard
            .as_mut()
            .unwrap()
            .put_granted(&namespace, 1, 2, 3, b"stored", "image/png")
            .unwrap();
    }
    let result = tauri::async_runtime::block_on(cache::fetch_tile_impl(
        None,
        state(&app).inner(),
        "custom-a".to_string(),
        1,
        2,
        3,
    ));
    assert!(
        result.is_err(),
        "the stored tile is not served; the (unreachable) network is asked"
    );
}

#[test]
fn test_fetch_tile_unknown_provider_errors() {
    let app = app_with_state();
    let result = tauri::async_runtime::block_on(cache::fetch_tile_impl(
        None,
        state(&app).inner(),
        "unknown".to_string(),
        1,
        2,
        3,
    ));
    assert!(result.is_err());
}

// === Validation commands ===

#[test]
fn test_get_project_warnings_empty_when_no_project() {
    let app = app_with_state();
    let warnings = get_project_warnings(&app);
    assert!(warnings.is_empty());
}

#[test]
fn test_get_project_warnings_detects_zero_length() {
    let app = app_with_state();
    let project = project_with_line(vec![shot_data(0.0)]);
    set_project_for_tests(&app, project);
    let warnings = get_project_warnings(&app);
    assert!(warnings.iter().any(|w| w.code == "ZERO_LENGTH"));
}

#[test]
fn test_get_project_warnings_detects_negative_length() {
    let app = app_with_state();
    let project = project_with_line(vec![shot_data(-1.0)]);
    set_project_for_tests(&app, project);
    let warnings = get_project_warnings(&app);
    assert!(warnings.iter().any(|w| w.code == "NEGATIVE_LENGTH"));
}

#[test]
fn test_get_project_warnings_detects_short_shot() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(0.05)]);
    let warnings = get_project_warnings(&app);
    assert!(warnings.iter().any(|w| w.code == "SHORT_SHOT"));
}

#[test]
fn test_get_project_warnings_detects_long_shot() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data(100.0)]);
    let warnings = get_project_warnings(&app);
    assert!(warnings.iter().any(|w| w.code == "LONG_SHOT"));
}

#[test]
fn test_get_project_warnings_orders_error_before_warning() {
    let app = app_with_state();
    let project = project_with_line(vec![shot_data(0.0), shot_data(0.05)]);
    set_project_for_tests(&app, project);
    let warnings = get_project_warnings(&app);
    assert!(!warnings.is_empty());
    assert_eq!(warnings[0].severity, crate::core::WarningSeverity::Error);
}

#[test]
fn test_get_project_warnings_includes_shot_index() {
    let app = app_with_state();
    let project = project_with_line(vec![shot_data(0.0), shot_data(0.0)]);
    set_project_for_tests(&app, project);
    let warnings = get_project_warnings(&app);
    assert!(warnings.iter().any(|w| w.shot_index == 0));
    assert!(warnings.iter().any(|w| w.shot_index == 1));
}

#[test]
fn test_get_project_warnings_multiple_lines_sorted_by_line_id() {
    let app = app_with_state();
    let mut project = Project::new("Test Cave", None);
    add_free_line(&mut project, LineMeta::default(), vec![shot_data(0.0)], 0.0);
    add_free_line(
        &mut project,
        LineMeta::default(),
        vec![shot_data(0.0)],
        10.0,
    );
    set_project_for_tests(&app, project);
    let warnings = get_project_warnings(&app);
    assert!(warnings.len() >= 2);
    assert!(warnings[0].line_id <= warnings[1].line_id);
}

#[test]
fn test_get_project_warnings_detects_large_depth_change() {
    let app = app_with_state();
    create_project(&app);
    create_line_with_shots(&app, vec![shot_data_with_depth(5.0, 0.0, 20.0)]);
    let warnings = get_project_warnings(&app);
    assert!(warnings.iter().any(|w| w.code == "LARGE_DEPTH_CHANGE"));
}

#[test]
fn test_resolve_warning_fails_without_db() {
    let app = app_with_state();
    let result = validation::resolve_warning(state(&app), 0, 0, "SHORT_SHOT".to_string(), None);
    assert!(result.is_err());
}

#[test]
fn test_unresolve_warning_fails_without_db() {
    let app = app_with_state();
    let result = validation::unresolve_warning(state(&app), 0, 0, "SHORT_SHOT".to_string());
    assert!(result.is_err());
}

#[test]
fn test_resolve_warning_marks_resolved_in_list() {
    let project = project_with_line(vec![shot_data(0.1)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let warnings = get_project_warnings(&app);
    let warning = warnings
        .iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("short shot warning");
    assert!(!warning.is_resolved);

    validation::resolve_warning(
        state(&app),
        warning.line_id,
        warning.shot_id,
        warning.code.clone(),
        Some("ack".to_string()),
    )
    .unwrap();

    let warnings_after = get_project_warnings(&app);
    let warning_after = warnings_after
        .iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("short shot warning");
    assert!(warning_after.is_resolved);

    // Issue #57 (Item 8): a fresh ignore is always UUID-keyed (never a legacy
    // position-only row). The persisted row must carry the shot's UUID.
    let persisted = state(&app).inner().load_resolved_warnings().unwrap();
    let row = persisted
        .iter()
        .find(|r| r.warning_code == "SHORT_SHOT")
        .expect("persisted resolved row");
    assert!(
        row.shot_uuid.is_some(),
        "a fresh ignore must store a shot UUID"
    );
}

#[test]
fn test_resolve_warning_refuses_when_shot_missing() {
    // Issue #57 (Item 8): with a project open, resolving a warning for a shot
    // that does not exist must be refused (no stable identity to bind), and no
    // position-keyed row may be written.
    let project = project_with_line(vec![shot_data(0.1)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let warning = get_project_warnings(&app)
        .into_iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("short shot warning");

    // A shot_id that does not exist in the line.
    let result = validation::resolve_warning(
        state(&app),
        warning.line_id,
        warning.shot_id + 9999,
        "SHORT_SHOT".to_string(),
        None,
    );
    assert!(result.is_err(), "resolving a vanished shot must be refused");
    assert!(
        state(&app)
            .inner()
            .load_resolved_warnings()
            .unwrap()
            .is_empty(),
        "no position-keyed row may be persisted for a missing shot"
    );
}

#[test]
fn test_unresolve_warning_clears_resolved_flag() {
    let project = project_with_line(vec![shot_data(0.1)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let warning = get_project_warnings(&app)
        .into_iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("short shot warning");

    validation::resolve_warning(
        state(&app),
        warning.line_id,
        warning.shot_id,
        warning.code.clone(),
        None,
    )
    .unwrap();

    validation::unresolve_warning(state(&app), warning.line_id, warning.shot_id, warning.code)
        .unwrap();

    let warnings_after = get_project_warnings(&app);
    let warning_after = warnings_after
        .iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("short shot warning");
    assert!(!warning_after.is_resolved);
}

#[test]
fn test_resolved_warning_follows_shot_uuid_after_id_change() {
    // Issue #57: an ignore is keyed by the shot's stable UUID, so it stays
    // bound to the same shot even after a structural edit renumbers shot_id
    // (e.g. inserting a shot earlier in the line).
    let project = project_with_line(vec![shot_data(0.1)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let warning = get_project_warnings(&app)
        .into_iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("short shot warning");
    let original_shot_id = warning.shot_id;
    let uuid = warning.shot_uuid.clone().expect("loaded shot has a uuid");

    validation::resolve_warning(
        state(&app),
        warning.line_id,
        warning.shot_id,
        warning.code,
        None,
    )
    .unwrap();
    assert!(get_project_warnings(&app)
        .iter()
        .any(|w| w.code == "SHORT_SHOT" && w.is_resolved));

    // Drift the unstable shot_id (mimicking an insert/reload) but keep the UUID.
    let mut renumbered = state(&app).inner().get_project_state().unwrap();
    renumbered.lines_mut()[0].shots[0].id = original_shot_id + 1000;
    state(&app).inner().set_project_for_tests(renumbered);

    let after = get_project_warnings(&app);
    let w = after
        .iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("short shot warning");
    assert_eq!(w.shot_uuid.as_deref(), Some(uuid.as_str()));
    assert_ne!(w.shot_id, original_shot_id, "precondition: shot_id changed");
    assert!(
        w.is_resolved,
        "ignore must follow the shot UUID across an id change"
    );
}

#[test]
fn test_resolved_warning_legacy_position_fallback_matches_uuid_shot() {
    // Issue #57: a pre-v8 (or pre-v6) suppression row carries no shot_uuid and is
    // keyed by (line_id, shot_id) position. After load the shot has a freshly
    // minted in-memory UUID, but the legacy row must still suppress it - without
    // the position fallback a pre-v6 file's ignores would be silently lost.
    let project = project_with_line(vec![shot_data(0.1)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let warning = get_project_warnings(&app)
        .into_iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("short shot warning");
    assert!(
        warning.shot_uuid.is_some(),
        "loaded shot already carries a uuid"
    );
    assert!(!warning.is_resolved);

    // Insert a LEGACY suppression row with NO shot_uuid, keyed by position only.
    state(&app)
        .inner()
        .save_resolved_warning(&crate::persistence::ResolvedWarning {
            line_id: warning.line_id,
            shot_id: warning.shot_id,
            warning_code: warning.code,
            resolved_at: chrono::Utc::now(),
            resolved_comment: None,
            shot_uuid: None,
        })
        .unwrap();

    let after = get_project_warnings(&app);
    let w = after
        .iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("short shot warning");
    assert!(
        w.is_resolved,
        "a legacy position-keyed row must still suppress the now-UUID-bearing shot"
    );
}

#[test]
fn test_is_resolved_for_matches_uuid_and_legacy_position_branches() {
    // Issue #57 (Item 12) equivalence guard for the borrow-keyed is_resolved_for
    // refactor in compute_project_warnings: a UUID-keyed row suppresses via the
    // UUID branch, and a legacy NULL-uuid row suppresses via the position-fallback
    // branch. Both branches must light up `is_resolved` and only for their shot.
    let project = project_with_line(vec![shot_data(0.1), shot_data(0.1)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let warnings = get_project_warnings(&app);
    let mut zero: Vec<_> = warnings
        .into_iter()
        .filter(|w| w.code == "SHORT_SHOT")
        .collect();
    assert_eq!(zero.len(), 2, "expected a short-shot warning per shot");
    zero.sort_by_key(|w| w.shot_id);
    let shot_uuid_hit = zero[0].clone();
    let shot_pos_hit = zero[1].clone();
    let uuid = shot_uuid_hit
        .shot_uuid
        .clone()
        .expect("loaded shot has a uuid");

    // UUID branch: a row carrying the shot's UUID.
    state(&app)
        .inner()
        .save_resolved_warning(&crate::persistence::ResolvedWarning {
            line_id: shot_uuid_hit.line_id,
            shot_id: shot_uuid_hit.shot_id,
            warning_code: "SHORT_SHOT".to_string(),
            resolved_at: chrono::Utc::now(),
            resolved_comment: None,
            shot_uuid: Some(uuid),
        })
        .unwrap();
    // Position-fallback branch: a legacy NULL-uuid row keyed by (line, shot).
    state(&app)
        .inner()
        .save_resolved_warning(&crate::persistence::ResolvedWarning {
            line_id: shot_pos_hit.line_id,
            shot_id: shot_pos_hit.shot_id,
            warning_code: "SHORT_SHOT".to_string(),
            resolved_at: chrono::Utc::now(),
            resolved_comment: None,
            shot_uuid: None,
        })
        .unwrap();

    let after = get_project_warnings(&app);
    let a = after
        .iter()
        .find(|w| w.code == "SHORT_SHOT" && w.shot_id == shot_uuid_hit.shot_id)
        .expect("uuid-keyed warning");
    let b = after
        .iter()
        .find(|w| w.code == "SHORT_SHOT" && w.shot_id == shot_pos_hit.shot_id)
        .expect("position-keyed warning");
    assert!(
        a.is_resolved,
        "UUID-keyed row must suppress via the UUID branch"
    );
    assert!(
        b.is_resolved,
        "NULL-uuid row must suppress via the position-fallback branch"
    );
}

#[test]
fn test_resolved_warning_survives_save() {
    // Issue #57 regression: resolved (ignored) warnings live in their own table,
    // not the Project model, so the save pipeline (temp file + atomic rename)
    // used to drop them. A save must carry them over so an ignore persists.
    let project = project_with_line(vec![shot_data(0.1)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let warning = get_project_warnings(&app)
        .into_iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("short shot warning");
    validation::resolve_warning(
        state(&app),
        warning.line_id,
        warning.shot_id,
        warning.code,
        None,
    )
    .unwrap();

    // Save rebuilds the .stalx and reopens the DB at the new file.
    let dir = tempfile::tempdir().unwrap();
    let _saved = save_project_to_temp(&app, &dir);

    let after = get_project_warnings(&app);
    let w = after
        .iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("short shot warning");
    assert!(
        w.is_resolved,
        "resolved/ignored warning must survive a save"
    );
}

#[test]
fn test_save_keeps_other_ignores_when_a_line_was_deleted() {
    // Regression (#57 review): a resolved_warnings row for a deleted line is
    // orphaned in the DB (delete_line is in-memory and never prunes the
    // table). The save carry-over must skip it instead of letting one FK-violating
    // row abort the whole transaction and silently drop every other ignore.
    let mut project = Project::new("Test Cave", None);
    for (x, (name, color)) in [("A", "#4ecdc4"), ("B", "#ff6b6b")].into_iter().enumerate() {
        let line_meta = LineMeta {
            color: color.to_string(),
            ..meta(name)
        };
        // short-shot → SHORT_SHOT warning
        add_free_line(
            &mut project,
            line_meta,
            vec![shot_data(0.1)],
            x as f64 * 10.0,
        );
    }
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    // Ignore the SHORT_SHOT warning in each line.
    let zero: Vec<_> = get_project_warnings(&app)
        .into_iter()
        .filter(|w| w.code == "SHORT_SHOT")
        .collect();
    assert_eq!(zero.len(), 2, "expected a short-shot warning per line");
    for w in &zero {
        validation::resolve_warning(state(&app), w.line_id, w.shot_id, w.code.clone(), None)
            .unwrap();
    }
    let surviving_line = zero[1].line_id;

    // Delete the first line - its resolved_warnings row is now orphaned.
    assert_success(&line::delete_line(state(&app), zero[0].line_id));

    // Save, then confirm the surviving line's ignore is still resolved.
    let dir = tempfile::tempdir().unwrap();
    let _ = save_project_to_temp(&app, &dir);

    let after = get_project_warnings(&app);
    let surviving = after
        .iter()
        .find(|w| w.line_id == surviving_line && w.code == "SHORT_SHOT")
        .expect("surviving line's short-shot warning");
    assert!(
        surviving.is_resolved,
        "an ignore in a surviving line must not be lost because another line was deleted"
    );
}

#[test]
fn test_save_preserves_by_uuid_ignore_when_a_renumber_lands_another_shot_on_its_position() {
    // Issue #57 (Item 2, same-position collision): shot A's by-UUID ignore is
    // stored at A's old position. A renumber later moves A to a new position and
    // lands a DIFFERENT shot B on A's old position; B then gets ignored at that
    // stale position+code. On save, the carry-over re-derives each by-UUID row's
    // (line_id, shot_id) from the live shot's CURRENT position, so A's ignore
    // and B's ignore never collide on UNIQUE(line_id, shot_id, warning_code)
    // and both survive. Without the remap, INSERT OR REPLACE would overwrite A.
    let project = project_with_line(vec![shot_data(0.1), shot_data(0.1)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    // The two loaded shots, each with a stable UUID.
    let loaded = state(&app).inner().get_project_state().unwrap();
    let shot_a = loaded.lines()[0].shots[0].clone();
    let shot_b = loaded.lines()[0].shots[1].clone();
    let line_id = loaded.lines()[0].id;
    let uuid_a = shot_a.uuid.clone();
    let uuid_b = shot_b.uuid.clone();
    assert_ne!(shot_a.id, shot_b.id);

    // Seed the stale state directly: A's by-UUID ignore lives at A's ORIGINAL
    // position (shot_a.id), and B's by-UUID ignore lives at B's position.
    for (uuid, shot_id) in [(&uuid_a, shot_a.id), (&uuid_b, shot_b.id)] {
        state(&app)
            .inner()
            .save_resolved_warning(&crate::persistence::ResolvedWarning {
                line_id,
                shot_id,
                warning_code: "SHORT_SHOT".to_string(),
                resolved_at: chrono::Utc::now(),
                resolved_comment: None,
                shot_uuid: Some(uuid.clone()),
            })
            .unwrap();
    }

    // Renumber: swap the shot order so A now sits at B's old position and B at
    // A's old position. The carry-over derives live positions from sequence
    // order, so A's stored shot_id (== shot_a.id, now occupied by B) is stale.
    let mut renumbered = loaded;
    renumbered.lines_mut()[0].shots.swap(0, 1);
    state(&app).inner().set_project_for_tests(renumbered);

    // Save: rebuilds the .stalx and re-applies the carried-over ignores.
    let dir = tempfile::tempdir().unwrap();
    let _ = save_project_to_temp(&app, &dir);

    // Both by-UUID ignores must survive - neither was REPLACE-deleted.
    let after = state(&app).inner().load_resolved_warnings().unwrap();
    let surviving: std::collections::HashSet<_> = after
        .iter()
        .filter_map(|r| r.shot_uuid.as_deref())
        .collect();
    assert!(
        surviving.contains(uuid_a.as_str()),
        "shot A's by-UUID ignore must survive the renumber-onto-its-position"
    );
    assert!(
        surviving.contains(uuid_b.as_str()),
        "shot B's by-UUID ignore must survive"
    );
}

#[test]
fn test_save_drops_deleted_shots_ignore_without_clobbering_the_survivor() {
    // Issue #57 (review regression): when a shot is deleted, its by-UUID
    // resolved_warnings row is orphaned (delete_shot is in-memory only and never
    // prunes the table). The surviving successor shifts down into the deleted
    // shot's old position, so on save it re-derives to that same (line_id,
    // shot_id). If the dead row were carried over at its stale id, the two would
    // collide on UNIQUE(line_id, shot_id, warning_code) and INSERT OR REPLACE
    // would - depending on insert order - drop the SURVIVOR's still-valid ignore.
    // The survivor's ignore always persists, and dead rows don't accumulate. On
    // the station graph a row is keyed by uuid, and the deleted shot's is not
    // dead while the saved undo history can bring the shot back
    // (F-command-parity-2): it is kept, and undoing the delete after a reopen
    // finds it. A row whose shot nothing can bring back is still pruned.
    let project = project_with_line(vec![shot_data(0.1), shot_data(0.1)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    // Ignore BOTH shots' SHORT_SHOT warnings (stored by UUID at positions 0 & 1).
    let zero: Vec<_> = get_project_warnings(&app)
        .into_iter()
        .filter(|w| w.code == "SHORT_SHOT")
        .collect();
    assert_eq!(zero.len(), 2, "expected a short-shot warning per shot");
    for w in &zero {
        validation::resolve_warning(state(&app), w.line_id, w.shot_id, w.code.clone(), None)
            .unwrap();
    }

    let loaded = state(&app).inner().get_project_state().unwrap();
    let line_id = loaded.lines()[0].id;
    let shot_a_id = loaded.lines()[0].shots[0].id;
    let deleted_uuid = loaded.lines()[0].shots[0].uuid.clone();
    let survivor_uuid = loaded.lines()[0].shots[1].uuid.clone();
    // A dead row: its shot is in neither the survey nor the history.
    state(&app)
        .inner()
        .save_resolved_warning(&crate::persistence::ResolvedWarning {
            line_id,
            shot_id: shot_a_id,
            warning_code: "SHORT_SHOT".to_string(),
            resolved_at: chrono::Utc::now(),
            resolved_comment: None,
            shot_uuid: Some("no-such-shot".to_string()),
        })
        .unwrap();

    // Delete the first shot. The successor shifts into its index/position, so the
    // orphaned by-UUID row for the deleted shot now shares the survivor's new
    // position. (No datums → not frozen → delete succeeds.)
    assert_success(&shot::delete_shot(state(&app), line_id, shot_a_id));

    let dir = tempfile::tempdir().unwrap();
    let saved = save_project_to_temp(&app, &dir);

    // The survivor's ignore must persist...
    let after = get_project_warnings(&app);
    let survivor = after
        .iter()
        .find(|w| w.code == "SHORT_SHOT")
        .expect("survivor's short-shot warning");
    assert!(
        survivor.is_resolved,
        "the surviving shot's ignore must not be clobbered by the deleted shot's dead row"
    );
    // ...the dead row must have been pruned from the file, so dead rows don't
    // accumulate across saves, while the deleted shot's row stays: the undo
    // history the file holds can bring that shot back. The ignores ride the
    // `.stalx` itself now (plan 6.5).
    let mut rows: Vec<String> = decode_v2(&saved)
        .extras
        .ignored_warnings
        .into_iter()
        .map(|w| w.shot)
        .collect();
    rows.sort();
    let mut expected = vec![deleted_uuid, survivor_uuid];
    expected.sort();
    assert_eq!(
        rows, expected,
        "the survivor's row and the restorable deleted shot's, never the dead one"
    );
    // A reopen reads them back; the survivor's still matches, and undoing the
    // delete brings the deleted shot back still ignored.
    let reopened = app_with_state();
    assert_success(&open_project(state(&reopened), saved));
    let after = get_project_warnings(&reopened);
    assert!(after
        .iter()
        .any(|w| w.code == "SHORT_SHOT" && w.is_resolved));
    assert_eq!(
        state(&reopened)
            .inner()
            .load_resolved_warnings()
            .unwrap()
            .len(),
        2
    );
    assert_success(&history::undo(state(&reopened)));
    let after = get_project_warnings(&reopened);
    let short: Vec<_> = after.iter().filter(|w| w.code == "SHORT_SHOT").collect();
    assert_eq!(short.len(), 2);
    assert!(short.iter().all(|w| w.is_resolved));
}

#[test]
fn test_project_validation_drives_warnings_and_persists() {
    // Per-project validation (#57): warnings use the project's own thresholds,
    // and those thresholds survive a save into the .stalx.
    let project = project_with_line(vec![shot_data(1.0)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    // A 1.0 m shot is not short under the default 0.3 m minimum.
    assert!(get_project_warnings(&app)
        .iter()
        .all(|w| w.code != "SHORT_SHOT"));

    // Raise the project's minimum length to 2.0 m via the settings command.
    let validation_cfg = crate::config::ValidationConfig {
        warn_shot_length_min: 2.0,
        ..crate::config::ValidationConfig::default()
    };
    assert_success(&project::update_project_settings(
        state(&app),
        "Renamed Cave".to_string(),
        validation_cfg,
    ));

    // Now it's flagged - warnings use the PROJECT's thresholds, not the global.
    assert!(get_project_warnings(&app)
        .iter()
        .any(|w| w.code == "SHORT_SHOT"));

    // Save, then reopen the .stalx fresh: the thresholds (and name) persisted.
    let dir = tempfile::tempdir().unwrap();
    let saved = save_project_to_temp(&app, &dir);
    let reopened = read_v2(&saved);
    assert_eq!(reopened.settings.validation.warn_shot_length_min, 2.0);
    assert_eq!(reopened.name, "Renamed Cave");
}

#[test]
fn test_update_project_settings_is_undoable() {
    // The settings change must be its own undo entry (#57 review). Otherwise
    // undoing an unrelated edit made earlier would silently revert the
    // name/validation back to whatever the edit's snapshot captured.
    let project = project_with_line(vec![shot_data(1.0)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let validation_cfg = crate::config::ValidationConfig {
        warn_shot_length_min: 2.0,
        ..crate::config::ValidationConfig::default()
    };
    assert_success(&project::update_project_settings(
        state(&app),
        "Renamed Cave".to_string(),
        validation_cfg,
    ));
    assert!(
        history::can_undo(state(&app)),
        "settings change must be undoable"
    );
    let applied = state(&app).get_project_state().unwrap();
    assert_eq!(applied.name, "Renamed Cave");
    assert_eq!(applied.settings.validation.warn_shot_length_min, 2.0);

    // Undo reverts the settings change instead of leaving it stranded.
    assert_success(&history::undo(state(&app)));
    let reverted = state(&app).get_project_state().unwrap();
    assert_eq!(reverted.name, "Test Cave");
    assert_eq!(reverted.settings.validation.warn_shot_length_min, 0.3);
}

#[test]
fn test_resolve_warning_refuses_error_severity_codes() {
    // Issue #57 (Item 10/14): errors are not ignorable - one predicate
    // (warning_is_ignorable) governs every code. Resolving an error-severity
    // warning must persist nothing and leave it unresolved; warnings stay ignorable.
    use crate::models::{warning_is_ignorable, DATUM_GPS_GAP};
    assert!(!warning_is_ignorable("ZERO_LENGTH"));
    assert!(!warning_is_ignorable("NEGATIVE_LRUD"));
    assert!(!warning_is_ignorable("INVALID_PITCH"));
    assert!(!warning_is_ignorable("LENGTH_BELOW_DEPTH_CHANGE"));
    assert!(warning_is_ignorable(DATUM_GPS_GAP));
    assert!(warning_is_ignorable("SHORT_SHOT"));
    assert!(warning_is_ignorable("AZIMUTH_DEVIATION"));
    assert!(warning_is_ignorable("INCLINATION_DEPTH_MISMATCH"));

    let project = project_with_line(vec![shot_data(0.0)]); // ZERO_LENGTH (error)
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let warning = get_project_warnings(&app)
        .into_iter()
        .find(|w| w.code == "ZERO_LENGTH")
        .expect("zero length warning");
    validation::resolve_warning(
        state(&app),
        warning.line_id,
        warning.shot_id,
        warning.code,
        None,
    )
    .unwrap();
    assert!(
        state(&app)
            .inner()
            .load_resolved_warnings()
            .unwrap()
            .is_empty(),
        "an error-severity warning must never be persisted as ignored"
    );
    let after = get_project_warnings(&app);
    assert!(
        !after
            .iter()
            .find(|w| w.code == "ZERO_LENGTH")
            .unwrap()
            .is_resolved,
        "an error stays unresolved even after a resolve attempt"
    );
}

#[test]
fn test_datum_gps_gap_warning_is_ignorable() {
    // #741: a GPS fix whose GPS disagrees with the survey by more than
    // 15 m + 2% raises `datum_gps_gap`, an advisory warning the surveyor may
    // ignore (the gap can be real). Ignoring persists, keyed like any other.
    use crate::models::{local_to_gps, DATUM_GPS_GAP};

    let origin = GpsCoordinates::new(20.5, -87.25, 0.0).unwrap();
    let north = ShotData {
        azimuth_in: 0.0,
        azimuth_out: 0.0,
        length: 100.0,
        ..Default::default()
    };
    let mut project = Project::new("TwoEntrances", None);
    let a = project
        .add_line(LineMeta::default(), StartAt::New, vec![north; 5])
        .unwrap();
    push_datum_at(&mut project, a, 0, origin);
    let (lat, lon) = local_to_gps(40.0, 500.0, &origin).unwrap();
    push_datum_at(
        &mut project,
        a,
        5,
        GpsCoordinates::new(lat, lon, 0.0).unwrap(),
    );

    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let gap = get_project_warnings(&app)
        .into_iter()
        .find(|w| w.code == DATUM_GPS_GAP)
        .expect("a 40 m gap over 500 m of survey (threshold 25 m) must warn");
    assert_eq!(gap.datum_station_index, Some(5));
    assert!(!gap.is_resolved);

    validation::resolve_warning(state(&app), gap.line_id, gap.shot_id, gap.code, None).unwrap();
    let after = get_project_warnings(&app);
    assert!(
        after
            .iter()
            .find(|w| w.code == DATUM_GPS_GAP)
            .expect("still computed")
            .is_resolved,
        "an ignored datum gap stays ignored"
    );
}

/// The issue #737 survey (a two-line loop closed B:3-A:2) plus a closure
/// across the one shot A:1-A:2, planted as a file written before the
/// creation-time refusal can carry it. Returns `(project, a, closure id)`.
fn project_with_closure_across_one_shot() -> (Project, u32, u64) {
    let azimuth = |az: f64, length: f64| ShotData {
        azimuth_in: az,
        azimuth_out: az,
        length,
        ..Default::default()
    };
    let mut project = Project::new("AcrossOneShot", None);
    let a = add_free_line(
        &mut project,
        LineMeta::default(),
        vec![azimuth(90.0, 10.0), azimuth(90.0, 10.0)],
        0.0,
    );
    // B starts on A's start (what the merge of A:0 and B:0 made).
    let a0 = station_of(&project, a, 0);
    let b = project
        .add_line(
            LineMeta::default(),
            StartAt::Station(a0),
            vec![
                azimuth(0.0, 10.0),
                azimuth(90.0, 20.5),
                azimuth(180.0, 10.0),
            ],
        )
        .unwrap();
    let (a1, a2, b3) = (
        station_of(&project, a, 1),
        station_of(&project, a, 2),
        station_of(&project, b, 3),
    );
    project.push_closure(b3, Some(b), a2, Some(a), survey::ClosureStrategy::Batch);
    let id = project.push_closure(a1, Some(a), a2, Some(a), survey::ClosureStrategy::Batch);
    assert!(project.validate().is_empty(), "{:?}", project.validate());
    (project, a, id)
}

/// Two free lines, each held by a datum on its start, and a Batch closure
/// between the two datum stations: the Computed View cannot solve it
/// (the closure ties two zero datums). Returns `(x, y)`.
fn add_two_datum_closure(project: &mut Project) -> (LineId, LineId) {
    let x = project
        .add_line(LineMeta::default(), StartAt::New, vec![shot_data(10.0)])
        .unwrap();
    let y = project
        .add_line(LineMeta::default(), StartAt::New, vec![shot_data(10.0)])
        .unwrap();
    push_datum_at(project, x, 0, GpsCoordinates::new(0.0, 0.0, 0.0).unwrap());
    push_datum_at(
        project,
        y,
        0,
        GpsCoordinates::new(0.0001, 0.0001, 0.0).unwrap(),
    );
    let (x0, y0) = (station_of(project, x, 0), station_of(project, y, 0));
    project.push_closure(x0, Some(x), y0, Some(y), survey::ClosureStrategy::Batch);
    assert!(project.validate().is_empty(), "{:?}", project.validate());
    (x, y)
}

#[test]
fn test_closure_across_one_shot_warning_is_never_suppressible() {
    // #737: the warning is an error, so neither the Ignore command nor a stray
    // resolved row (legacy, bulk) can hide it. It clears only when the closure
    // goes.
    let (project, a, id) = project_with_closure_across_one_shot();
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let warning = get_project_warnings(&app)
        .into_iter()
        .find(|w| w.code == crate::models::CLOSURE_ACROSS_ONE_SHOT)
        .expect("a closure across one shot must raise a warning");
    assert_eq!(warning.closure_id, Some(id));
    assert_eq!((warning.line_id, warning.shot_index), (a, 1));
    assert!(!warning.is_resolved);

    // The Ignore command quietly declines to persist anything for an error.
    validation::resolve_warning_impl(
        state(&app).inner(),
        warning.line_id,
        warning.shot_id,
        warning.code.clone(),
        None,
    )
    .unwrap();
    // A forced row keyed exactly like the warning is not honoured either.
    state(&app)
        .inner()
        .save_resolved_warning(&crate::persistence::ResolvedWarning {
            line_id: warning.line_id,
            shot_id: warning.shot_id,
            warning_code: warning.code.clone(),
            resolved_at: chrono::Utc::now(),
            resolved_comment: None,
            shot_uuid: warning.shot_uuid,
        })
        .unwrap();
    let after = get_project_warnings(&app);
    let still = after
        .iter()
        .find(|w| w.code == crate::models::CLOSURE_ACROSS_ONE_SHOT)
        .expect("the warning is still there");
    assert!(!still.is_resolved, "never suppressed by a resolved row");

    // The wire carries the id as a camelCase number.
    let wire = serde_json::to_value(still).unwrap();
    assert_eq!(wire["closureId"], serde_json::json!(id));

    // Removing the closure is the fix.
    let removed = state(&app).inner().execute(Command::RemoveLoopClosure {
        closure_id: id,
        renames: None,
    });
    assert!(removed.success, "{:?}", removed.error);
    assert!(get_project_warnings(&app)
        .iter()
        .all(|w| w.code != crate::models::CLOSURE_ACROSS_ONE_SHOT));
}

#[test]
fn test_closure_adjustment_failure_warning_is_advisory_and_ignorable() {
    // #737: a failed solve is reported only while the cached solve matches the
    // current version, so it is ADVISORY - it must not gate an upload depending
    // on which view was last open - and an Ignore on its shot is honoured.
    let mut project = Project::new("FailedSolve", None);
    add_two_datum_closure(&mut project);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);
    let failed = |app: &tauri::App<MockRuntime>| {
        get_project_warnings(app)
            .into_iter()
            .find(|w| w.code == crate::models::CLOSURE_ADJUSTMENT_FAILED)
    };

    // Raw Data View, nothing solved yet: no entry.
    assert!(failed(&app).is_none());
    state(&app).inner().get_adjusted_stations().unwrap();
    let warning = failed(&app).expect("the solve failed, so it is reported");
    assert_eq!(warning.severity, crate::models::WarningSeverity::Warning);
    assert!(!warning.is_resolved);

    // Ignore persists and is honoured.
    validation::resolve_warning_impl(
        state(&app).inner(),
        warning.line_id,
        warning.shot_id,
        warning.code,
        None,
    )
    .unwrap();
    let ignored = failed(&app).expect("still listed, as resolved");
    assert!(
        ignored.is_resolved,
        "an advisory warning honours its ignore"
    );
}

#[test]
fn test_get_adjustment_report_command() {
    // #737: the new IPC reports the skipped closure and the failed component;
    // get_adjusted_stations itself still answers a bare station list.
    let (mut project, a, id) = project_with_closure_across_one_shot();
    let (x, _y) = add_two_datum_closure(&mut project);
    let app = app_with_state();
    state(&app).inner().set_project_for_tests(project);

    let report =
        tauri::async_runtime::block_on(project::get_adjustment_report(app.handle().clone()));
    assert_eq!(report.skipped_closures.len(), 1);
    assert_eq!(report.skipped_closures[0].closure_id, id);
    assert_eq!(report.skipped_closures[0].shot_line_id, a);
    assert_eq!(report.skipped_closures[0].shot_index, 1);
    // The report reads the Computed View of this revision, solving it when no
    // solve is memoised (plan Deviation C10); 0.6.0 listed a failure only once
    // the adjusted view had solved. The frontend asks for the report right
    // after get_adjusted_stations, so what it shows is the same.
    assert_eq!(report.failures.len(), 1, "{report:?}");
    assert!(report.failures[0].line_ids.contains(&x));
    assert!(report.failures[0]
        .reason
        .starts_with("loop closures tie two zero datums"));

    // What the get_adjusted_stations command runs.
    let stations = state(&app).inner().get_adjusted_stations().unwrap();
    assert!(!stations.is_empty());

    let again =
        tauri::async_runtime::block_on(project::get_adjustment_report(app.handle().clone()));
    assert_eq!(again, report, "the memoised solve reports the same");
    let wire = serde_json::to_value(&report).unwrap();
    assert_eq!(
        wire["skipped_closures"][0]["closure_id"],
        serde_json::json!(id)
    );

    // No project open: an empty report, not an error.
    let empty = app_with_state();
    let report =
        tauri::async_runtime::block_on(project::get_adjustment_report(empty.handle().clone()));
    assert_eq!(report, crate::models::AdjustmentReport::default());
}

#[test]
fn test_get_surface_estimate_command() {
    let ask = |app: &tauri::App<MockRuntime>, station| {
        tauri::async_runtime::block_on(project::get_surface_estimate(app.handle().clone(), station))
            .unwrap()
    };
    let (mut project, _, _) = project_with_closure_across_one_shot();
    let (x, _y) = add_two_datum_closure(&mut project);
    let app = app_with_state();
    state(&app).inner().set_project_for_tests(project);

    // The two datums a closure ties together fail their solve.
    let failed = ask(&app, StationRef::new(x, 0)).unwrap();
    assert_eq!(
        serde_json::to_value(failed).unwrap(),
        serde_json::json!({ "kind": "not_solved" })
    );
    assert!(ask(&app, StationRef::new(9999, 0)).is_none());
    assert!(ask(&app_with_state(), StationRef::new(0, 0)).is_none());
}

#[test]
fn test_get_project_warnings_detects_invalid_azimuth() {
    let app = app_with_state();
    create_project(&app);
    let mut shot = shot_data(1.0);
    shot.azimuth_in = -1.0;
    create_line_with_shots(&app, vec![shot]);
    let warnings = get_project_warnings(&app);
    assert!(warnings.iter().any(|w| w.code == "INVALID_AZIMUTH"));
}

#[test]
fn test_get_project_warnings_detects_negative_lrud() {
    let app = app_with_state();
    create_project(&app);
    let mut shot = shot_data(1.0);
    shot.left = Some(-1.0);
    create_line_with_shots(&app, vec![shot]);
    let warnings = get_project_warnings(&app);
    assert!(warnings.iter().any(|w| w.code == "NEGATIVE_LRUD"));
}

#[test]
fn test_get_project_warnings_detects_azimuth_deviation() {
    let app = app_with_state();
    create_project(&app);
    let mut shot = shot_data(5.0);
    shot.azimuth_in = 0.0;
    shot.azimuth_out = 45.0; // 45° difference exceeds 10° threshold
    create_line_with_shots(&app, vec![shot]);
    let warnings = get_project_warnings(&app);
    assert!(warnings.iter().any(|w| w.code == "AZIMUTH_DEVIATION"));
}

// === Misc command coverage ===

#[test]
fn test_create_line_with_date_roundtrip() {
    let app = app_with_state();
    create_project(&app);
    let date = NaiveDate::from_ymd_opt(2025, 1, 1).unwrap();
    let result = line::create_line(
        state(&app),
        Some("Dated".to_string()),
        None,
        Some(date),
        "#4ecdc4".to_string(),
        Some(SurveyDirection::Out),
        vec![shot_data(1.0)],
        None,
        None,
    );
    assert_success(&result);
    let line = get_line(state(&app), result.line_id.unwrap()).unwrap();
    assert_eq!(first_survey_date(&line), Some(date));
    assert_eq!(line.direction, SurveyDirection::Out);
}

#[test]
fn test_create_line_and_merge_fails_without_project() {
    let app = app_with_state();
    let result = line::create_line_and_merge(
        state(&app),
        Some("Imported".to_string()),
        None,
        None,
        "#4ecdc4".to_string(),
        Some(SurveyDirection::In),
        vec![shot_data(1.0)],
        0,
        StationRef::new(0, 0),
        ClosureStrategy::Batch,
        None,
    );
    assert_failure_contains(&result, "No project open");
}

#[test]
fn test_create_line_and_merge_success() {
    let app = app_with_state();
    create_project(&app);
    let existing_line_id = create_line_with_shots(&app, vec![shot_data(1.0)]);

    let result = line::create_line_and_merge(
        state(&app),
        Some("Imported".to_string()),
        None,
        None,
        "#4ecdc4".to_string(),
        Some(SurveyDirection::In),
        vec![shot_data(2.0)],
        0,
        StationRef::new(existing_line_id, 0),
        ClosureStrategy::Batch,
        None,
    );

    assert_success(&result);
    let new_line_id = result.line_id.expect("new line id");
    let project_state = get_project_state(&app).expect("project state");
    assert_eq!(project_state.project.lines.len(), 2);
    assert_eq!(project_state.project.station_merges.len(), 1);

    let merge = &project_state.project.station_merges[0];
    let merged_lines = [merge.station_a.line_id, merge.station_b.line_id];
    assert!(merged_lines.contains(&existing_line_id));
    assert!(merged_lines.contains(&new_line_id));
}

#[test]
fn test_merge_projects_requires_sources() {
    let app = app_with_state();
    let output_dir = TempDir::new().unwrap();
    let output_path = output_dir.path().join("merged.stalx");

    let result = project::merge_projects_impl(
        state(&app).inner(),
        Vec::new(),
        output_path,
        "Merged".to_string(),
        false,
    );

    assert_failure_contains(&result, "No source projects provided");
}

#[test]
fn test_merge_projects_requires_two_sources() {
    let app = app_with_state();
    let project = project_with_line(vec![shot_data(1.0)]);
    let db = TestDb::with_project(&project).unwrap();
    let output_dir = TempDir::new().unwrap();
    let output_path = output_dir.path().join("merged.stalx");

    let result = project::merge_projects_impl(
        state(&app).inner(),
        vec![db.path().to_path_buf()],
        output_path,
        "Merged".to_string(),
        false,
    );

    assert_failure_contains(&result, "At least two projects are required");
}

#[test]
fn test_merge_projects_fails_when_output_exists() {
    let app = app_with_state();
    let project = project_with_line(vec![shot_data(1.0)]);
    let db_a = TestDb::with_project(&project).unwrap();
    let db_b = TestDb::with_project(&project).unwrap();
    let output_dir = TempDir::new().unwrap();
    let output_path = output_dir.path().join("merged.stalx");
    fs::write(&output_path, b"exists").unwrap();

    let result = project::merge_projects_impl(
        state(&app).inner(),
        vec![db_a.path().to_path_buf(), db_b.path().to_path_buf()],
        output_path,
        "Merged".to_string(),
        false,
    );

    assert_failure_contains(&result, "Output file already exists");
}

#[test]
fn test_merge_projects_success_creates_output() {
    let app = app_with_state();
    let project_a = project_with_line(vec![shot_data(1.0)]);
    let project_b = project_with_line(vec![shot_data(2.0)]);
    let db_a = TestDb::with_project(&project_a).unwrap();
    let db_b = TestDb::with_project(&project_b).unwrap();
    let output_dir = TempDir::new().unwrap();
    let output_path = output_dir.path().join("merged.stalx");

    let result = project::merge_projects_impl(
        state(&app).inner(),
        vec![db_a.path().to_path_buf(), db_b.path().to_path_buf()],
        output_path.clone(),
        "Merged".to_string(),
        false,
    );

    assert_success(&result);
    assert!(output_path.exists());
}

#[test]
fn test_update_config_persists_and_reload_restores() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let mut cfg = config::get_config(state(&app));
            let original_auto_save = cfg.general.auto_save;
            cfg.general.auto_save = !original_auto_save;
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");

            let updated = config::get_config(state(&app));
            assert_eq!(updated.general.auto_save, !original_auto_save);

            let (reloaded, auth_changed) = state(&app).reload_config().expect("reload config");
            assert!(
                !auth_changed,
                "ordinary preference reload preserves the session"
            );
            assert_eq!(reloaded.general.auto_save, !original_auto_save);
        });
    });
}

#[test]
fn test_reload_config_syncs_undo_history_limit() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            let mut cfg = config::get_config(state(&app));
            cfg.general.undo_history_limit = 42;
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");

            let (reloaded, auth_changed) = state(&app).reload_config().expect("reload config");
            assert!(
                !auth_changed,
                "ordinary preference reload preserves the session"
            );
            assert_eq!(reloaded.general.undo_history_limit, 42);

            // Verify the in-memory config also reflects the reloaded limit
            let current = config::get_config(state(&app));
            assert_eq!(current.general.undo_history_limit, 42);
        });
    });
}

#[test]
fn test_update_config_enforces_undo_history_limit_without_reload() {
    with_config_lock(|| {
        let app = app_with_state();
        with_restored_config(&app, || {
            create_project(&app);
            let line_id = create_line_with_shots(&app, vec![shot_data(5.0)]);
            for i in 1..=12 {
                let res = state(&app).execute(Command::SetStationName {
                    station_ref: StationRef {
                        line_id,
                        station_index: 1,
                    },
                    name: format!("S{i}"),
                });
                assert!(res.success, "rename failed: {:?}", res.error);
            }
            assert!(state(&app).get_undo_stack().len() >= 12);

            let mut cfg = config::get_config(state(&app));
            cfg.general.undo_history_limit = 10;
            cfg.general.undo_persist_limit = 10;
            config::update_config_impl(state(&app).inner(), cfg).expect("update config");

            assert_eq!(
                state(&app).get_undo_stack().len(),
                10,
                "update_config must trim the active undo stack without needing reload_config"
            );
        });
    });
}

// === get_segment_geometry ===

#[test]
fn test_get_segment_geometry_no_project_errors() {
    let app = app_with_state();
    let result = line::get_segment_geometry_impl(state(&app).inner(), 0);
    assert!(result.is_err());
    assert!(result.unwrap_err().contains("No project open"));
}

#[test]
fn test_get_segment_geometry_invalid_line_errors() {
    let app = app_with_state();
    create_project(&app);
    let result = line::get_segment_geometry_impl(state(&app).inner(), 999);
    assert!(result.is_err());
    assert!(result.unwrap_err().contains("That line no longer exists."));
}

#[test]
fn test_get_segment_geometry_single_line() {
    let app = app_with_state();
    create_project(&app);
    let id = create_line_with_shots(&app, vec![shot_data(5.0), shot_data(3.0)]);

    let geom = line::get_segment_geometry_impl(state(&app).inner(), id).unwrap();
    assert_eq!(geom.lines.len(), 1);
    assert_eq!(geom.lines[0].line_id, id);
    // 2 shots → 2 shot lines (station 0→1, station 1→2)
    assert_eq!(geom.lines[0].shot_lines.len(), 2);
    // First station is the anchor, so first shot line starts at (0, 0)
    let first_line = &geom.lines[0].shot_lines[0];
    assert!(
        (first_line[0][0]).abs() < 1e-6,
        "First station X should be 0 (anchor)"
    );
    assert!(
        (first_line[0][1]).abs() < 1e-6,
        "First station Y should be 0 (anchor)"
    );
}

#[test]
fn test_get_segment_geometry_connected_lines() {
    let app = app_with_state();
    create_project(&app);
    let id_a = create_line_with_shots(&app, vec![shot_data(5.0)]);
    let id_b = create_line_with_shots(&app, vec![shot_data(3.0)]);

    // Merge line A station 1 with line B station 0
    assert_success(&station::merge_stations(
        state(&app),
        StationRef::new(id_a, 1),
        StationRef::new(id_b, 0),
        None,
        None,
    ));

    // Query segment from line A
    let geom = line::get_segment_geometry_impl(state(&app).inner(), id_a).unwrap();
    assert_eq!(
        geom.lines.len(),
        2,
        "Both connected lines should be in the segment"
    );

    // Both lines should have shot lines
    let line_ids: Vec<u32> = geom.lines.iter().map(|s| s.line_id).collect();
    assert!(line_ids.contains(&id_a));
    assert!(line_ids.contains(&id_b));

    // Line A should have 1 shot line, line B should have 1 shot line
    for s in &geom.lines {
        assert_eq!(s.shot_lines.len(), 1, "Each line has 1 shot → 1 shot line");
    }

    // Coordinates should be relative to line A station 0 (the anchor)
    let sec_a = geom.lines.iter().find(|s| s.line_id == id_a).unwrap();
    assert!(
        (sec_a.shot_lines[0][0][0]).abs() < 1e-6,
        "Line A starts at anchor origin"
    );
    assert!(
        (sec_a.shot_lines[0][0][1]).abs() < 1e-6,
        "Line A starts at anchor origin"
    );
}

#[test]
fn test_get_segment_geometry_unconnected_line_excluded() {
    let app = app_with_state();
    create_project(&app);
    let id_a = create_line_with_shots(&app, vec![shot_data(5.0)]);
    let _id_b = create_line_with_shots(&app, vec![shot_data(3.0)]);

    // No merge - lines are disconnected
    let geom = line::get_segment_geometry_impl(state(&app).inner(), id_a).unwrap();
    assert_eq!(
        geom.lines.len(),
        1,
        "Only the queried line should be returned"
    );
    assert_eq!(geom.lines[0].line_id, id_a);
}

#[test]
fn test_get_segment_geometry_queried_from_either_end() {
    let app = app_with_state();
    create_project(&app);
    let id_a = create_line_with_shots(&app, vec![shot_data(5.0)]);
    let id_b = create_line_with_shots(&app, vec![shot_data(3.0)]);

    assert_success(&station::merge_stations(
        state(&app),
        StationRef::new(id_a, 1),
        StationRef::new(id_b, 0),
        None,
        None,
    ));

    // Query from line B - should still include both lines
    let geom = line::get_segment_geometry_impl(state(&app).inner(), id_b).unwrap();
    assert_eq!(geom.lines.len(), 2);

    // Coordinates should now be relative to line B station 0
    let sec_b = geom.lines.iter().find(|s| s.line_id == id_b).unwrap();
    assert!(
        (sec_b.shot_lines[0][0][0]).abs() < 1e-6,
        "Line B starts at anchor origin"
    );
    assert!(
        (sec_b.shot_lines[0][0][1]).abs() < 1e-6,
        "Line B starts at anchor origin"
    );
}

// === Raw data commands ===

#[test]
fn test_get_raw_table_names_lists_project_tables() {
    let project = project_with_line(vec![shot_data(5.0)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    // A version 2 file's members (`docs/file-format.md`), each a table.
    let names = raw_data::get_raw_table_names_impl(state(&app).inner()).unwrap();
    for expected in ["file", "project", "stations", "lines", "shots"] {
        assert!(
            names.iter().any(|n| n == expected),
            "missing table {expected}"
        );
    }
    assert!(!names.iter().any(|n| n.starts_with("sqlite_")));
}

#[test]
fn test_get_raw_table_row_shape_and_total() {
    let project = project_with_line(vec![shot_data(5.0), shot_data(3.0), shot_data(2.0)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let data =
        raw_data::get_raw_table_impl(state(&app).inner(), "shots".to_string(), 100, 0).unwrap();
    assert!(!data.columns.is_empty());
    assert_eq!(data.total_rows, 3);
    assert_eq!(data.rows.len(), 3);
    for row in &data.rows {
        assert_eq!(row.len(), data.columns.len());
    }
}

#[test]
fn test_get_raw_table_offset_paging() {
    let project = project_with_line(vec![shot_data(5.0), shot_data(3.0), shot_data(2.0)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    let first =
        raw_data::get_raw_table_impl(state(&app).inner(), "shots".to_string(), 2, 0).unwrap();
    let second =
        raw_data::get_raw_table_impl(state(&app).inner(), "shots".to_string(), 2, 2).unwrap();
    assert_eq!(first.rows.len(), 2);
    assert_eq!(second.rows.len(), 1);
    assert_eq!(first.total_rows, 3);
    assert_eq!(second.total_rows, 3);
    assert!(!second.rows.contains(&first.rows[0]));
    assert!(!second.rows.contains(&first.rows[1]));
}

#[test]
fn test_get_raw_table_rejects_injection_names() {
    let project = project_with_line(vec![shot_data(5.0)]);
    let (app_state, _db) = crate::test_helpers::app_state_with_project_db(project).unwrap();
    let app = app_with_custom_state(app_state);

    for name in ["shots; DROP TABLE shots", "sqlite_master"] {
        let err = raw_data::get_raw_table_impl(state(&app).inner(), name.to_string(), 100, 0)
            .unwrap_err();
        assert!(
            err.contains("No such table"),
            "expected rejection for {name:?}, got: {err}"
        );
    }
}

#[test]
fn test_raw_data_commands_fail_without_db() {
    let app = app_with_state();

    let err = raw_data::get_raw_table_names_impl(state(&app).inner()).unwrap_err();
    assert!(err.contains("save the project"), "got: {err}");

    let err =
        raw_data::get_raw_table_impl(state(&app).inner(), "shots".to_string(), 100, 0).unwrap_err();
    assert!(err.contains("save the project"), "got: {err}");
}

// ========================================================================
// `AppState::config_write_lock` tests (#357 item 14: `modify_config` now
// holds one lock across the whole read-modify-write for the partial-update
// commands, closing the gap between a separate `get_config()` and
// `update_config()`).
// ========================================================================

#[test]
fn test_concurrent_partial_config_updates_do_not_lose_writes() {
    // Guard F: the lost-update race. `update_panel_sizes_impl` and
    // `update_data_table_view_impl` write DIFFERENT `[panels]` fields but used
    // to run get-then-update as two separate critical sections; a write from
    // one landing in the gap of the other's read-modify-write was silently
    // reverted by the other's stale snapshot. With the shared
    // `config_write_lock`, every read-modify-write is fully serialized, so
    // the LAST write either thread makes to its OWN field is deterministically
    // never lost - repeated over many trials so a reintroduced race is caught
    // with overwhelming probability rather than by luck.
    // Each iteration below is a REAL config.toml save (temp-file + rename), and
    // this test runs alongside thousands of others in the full suite; under
    // that load a `rename` can occasionally return a transient OS error
    // unrelated to the lock this test exists to cover (observed in practice,
    // sandboxed and unsandboxed alike). Retrying a few times on error keeps
    // the test honest about what it is proving - the FINAL VALUES after every
    // write eventually lands, not "zero I/O errors ever occur under load".
    fn retrying(mut op: impl FnMut() -> Result<(), String>) {
        for attempt in 0..5 {
            match op() {
                Ok(()) => return,
                Err(e) if attempt < 4 => {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                    eprintln!("retrying a transient config save failure: {e}");
                }
                Err(e) => {
                    Err::<(), String>(e).expect("config save kept failing after retries");
                }
            }
        }
    }

    with_config_lock(|| {
        // Kept modest (not e.g. 500x20): each iteration is a REAL config.toml
        // save, and this test already runs alongside thousands of others in
        // the full suite - a large volume here risks tripping over transient
        // OS-level file limits under that load rather than the race being
        // tested. `TRIALS` repeats the whole race rather than growing `ITERS`,
        // since it is the surface area at the TAIL of each thread's run (the
        // last write racing the other thread's last write) that catches a
        // reintroduced lost update, not raw iteration count.
        const ITERS: u32 = 25;
        const TRIALS: u32 = 12;
        // The race is between two SPAWNED threads writing one config file, and
        // config resolution is per-thread - without the handoff each worker
        // would save into a temp dir of its own and no write could ever be lost
        // to the other's, so this whole test would pass VACUOUSLY. Each worker
        // therefore asserts, once, that it really is on this file.
        let config = crate::test_helpers::ConfigHandoff::capture();
        let raced_file = crate::config::Config::config_path().expect("config path");
        // Trial-DISTINCT values, and that is the whole reason the trials count.
        // Every trial builds a fresh `AppState`, which re-loads the config the
        // previous trial left in the shared isolated directory - so with a value
        // series that does not move between trials, trial N > 1 opens already
        // holding the exact numbers it asserts at the end. Every trial but the
        // first then passes without a single write landing, and the lost-update
        // window each trial opens with is blind by construction because the stale
        // value IS the expected one. Seeding from the trial index makes the
        // starting state wrong for the assertion until this trial's own writes
        // land. Both series stay inside their normalizer's clamp
        // (`sections_panel_width` 150..400, column widths 40..2000), so what comes
        // back is what went in.
        for trial in 0..TRIALS {
            let shared = std::sync::Arc::new(AppState::new().expect("app state"));

            let a = std::sync::Arc::clone(&shared);
            let config_a = config.clone();
            let file_a = raced_file.clone();
            let handle_a = std::thread::spawn(move || {
                let _config = config_a.adopt();
                assert_eq!(
                    crate::config::Config::config_path().expect("config path"),
                    file_a,
                    "worker A must write the file worker B writes, or no update can be lost"
                );
                for i in 0..ITERS {
                    let width = 150 + trial * 10 + (i % 10);
                    retrying(|| {
                        config::update_panel_sizes_impl(a.as_ref(), Some(width), None, None, None)
                    });
                }
            });
            let b = std::sync::Arc::clone(&shared);
            let config_b = config.clone();
            let file_b = raced_file.clone();
            let handle_b = std::thread::spawn(move || {
                let _config = config_b.adopt();
                assert_eq!(
                    crate::config::Config::config_path().expect("config path"),
                    file_b,
                    "worker B must write the file worker A writes, or no update can be lost"
                );
                for i in 0..ITERS {
                    let widths =
                        BTreeMap::from([("length".to_string(), 100 + trial * 10 + (i % 10))]);
                    retrying(|| {
                        config::update_data_table_view_impl(
                            b.as_ref(),
                            None,
                            None,
                            None,
                            None,
                            None,
                            None,
                            Some(widths.clone()),
                            None,
                        )
                    });
                }
            });
            handle_a.join().expect("thread A panicked");
            handle_b.join().expect("thread B panicked");

            let last_width_a = 150 + trial * 10 + ((ITERS - 1) % 10);
            let last_width_b = 100 + trial * 10 + ((ITERS - 1) % 10);
            let cfg = shared.get_config();
            assert_eq!(
                cfg.panels.sections_panel_width, last_width_a,
                "thread A's last write to sections_panel_width was lost to a concurrent partial update"
            );
            assert_eq!(
                cfg.panels.data_table_shot_column_widths.get("length"),
                Some(&last_width_b),
                "thread B's last write to data_table_shot_column_widths was lost to a concurrent partial update"
            );
        }
    });
}

#[test]
fn test_update_data_table_view_rejects_the_whole_payload_on_invalid_mode() {
    // Guard G: `modify_config` returning `Err` from the mutate closure must
    // write NOTHING - not just leave the invalid field unchanged. Set a valid
    // field (column_order) in the SAME call as an invalid azimuth_mode and
    // confirm neither one lands.
    with_config_lock(|| {
        let app = app_with_state();
        let before = config::get_config(state(&app))
            .panels
            .data_table_shot_column_order;
        assert!(before.is_empty(), "test assumes the default is empty");

        let err = config::update_data_table_view_impl(
            state(&app).inner(),
            Some(vec!["length".to_string()]),
            None,
            Some("sideways".to_string()),
            None,
            None,
            None,
            None,
            None,
        );
        assert!(err.is_err(), "an invalid azimuth mode must be rejected");

        let after = config::get_config(state(&app));
        assert!(
            after.panels.data_table_shot_column_order.is_empty(),
            "a valid field set in the SAME rejected call must not land either: {:?}",
            after.panels.data_table_shot_column_order
        );
        assert_eq!(
            after.panels.data_table_azimuth_mode, "avg",
            "the rejected mode itself must be left at its previous value"
        );
    });
}
