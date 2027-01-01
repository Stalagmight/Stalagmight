//! Dive plans on the station graph (plan 10.3): the `.plnx` CRUD and its ownership
//! check, pins across every survey edit that renumbers, moves or retires a station,
//! 0.6.0's anchor forms (pre-#24 keys, pair anchors read with the record parity a
//! migrated project carries), the upgrade of a migrated project's `.plnx`, the
//! segment reconciliation, and the IPC anchor pair.
//!
//! Every survey here is synthetic: free lines whose shots turn as they go, so a pin
//! landing one station off shows in its position.

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests build from known-valid literals; a failed unwrap should fail the test"
)]

use chrono::{TimeZone, Utc};
use tempfile::TempDir;

use super::{
    classify_ownership, inherited_segment, merge_segments_for_surviving_waypoints, probe_ownership,
    to_anchor, AppState, Ownership, PersistedDivePlanSnapshot, PersistedMarkedPoint, PlanAnchor,
    PlnxContext, Resolver, StoredAnchor, MAX_MARKED_LABEL_CHARS, MAX_MARKED_POINTS,
    MAX_PLAN_ANCHOR_BATCH, MAX_SEGMENTS, MAX_WAYPOINTS,
};
use crate::config::GasConfig;
use crate::core::Command;
use crate::models::survey::{
    changeset, LineMeta, Project, RangeDeleteMode, ShotPlace, SplitOptions, StartAt,
};
use crate::models::{
    CombineLinesOptions, CombinePick, CylRole, Cylinder, DivePlanSnapshot, Diver, GasReachField,
    LineEnd, LineId, MarkedPoint, PlanSegment, ShotData, ShotId, ShotKind, ShotUpdates, SplitAt,
    StationAnchor, StationId, StationKey, StationRef, TankMaterial,
};
use crate::persistence::migrate::LegacyParity;
use crate::persistence::plnx::PlnxStore;

// ----- fixtures -------------------------------------------------------------

/// A shot heading `azimuth`, `length` long.
fn shot(azimuth: f64, length: f64) -> ShotData {
    ShotData {
        azimuth_in: azimuth,
        azimuth_out: azimuth,
        length,
        ..ShotData::default()
    }
}

/// `n` ten-metre shots that turn as they go.
fn turning(n: u32) -> Vec<ShotData> {
    (0..n)
        .map(|i| shot(10.0 + 37.0 * f64::from(i), 10.0))
        .collect()
}

/// Add a free line (its own piece, its start placed at the origin).
fn free_line(p: &mut Project, shots: Vec<ShotData>) -> LineId {
    let line = p
        .add_line(LineMeta::default(), StartAt::New, shots)
        .unwrap();
    let start = p.line(line).unwrap().start;
    p.set_placement(start, 0.0, 0.0).unwrap();
    line
}

/// A one-line project with `n` shots (stations `0..=n`).
fn one_line(n: u32) -> (Project, LineId) {
    let mut p = Project::new("Test", None);
    let line = free_line(&mut p, turning(n));
    assert!(p.validate().is_empty(), "{:?}", p.validate());
    (p, line)
}

fn slot(line: LineId, index: u32) -> StationRef {
    StationRef::new(line, index)
}

fn shot_id(p: &Project, line: LineId, index: usize) -> ShotId {
    p.line(line).unwrap().shots[index].id
}

fn shot_uuid(p: &Project, line: LineId, index: usize) -> String {
    p.line(line).unwrap().shots[index].uuid.clone()
}

fn station_at(p: &Project, at: StationRef) -> StationId {
    p.station_at(at).unwrap()
}

/// The anchor this build writes for a live slot.
fn anchor(p: &Project, at: StationRef) -> StoredAnchor {
    to_anchor(p, Some(at)).expect("a live slot anchors")
}

fn pair(a: &StoredAnchor) -> &PlanAnchor {
    match a {
        StoredAnchor::Pair(p) => Some(p),
        StoredAnchor::Legacy(_) => None,
    }
    .expect("a pair anchor")
}

/// `a` as 0.6.0 wrote it: the same neighbours, no station id.
fn without_station(a: &StoredAnchor) -> StoredAnchor {
    StoredAnchor::Pair(PlanAnchor {
        station: None,
        ..pair(a).clone()
    })
}

/// A pre-#24 key.
fn key(line: LineId, anchor: StationAnchor) -> StoredAnchor {
    StoredAnchor::Legacy(StationKey::new(line, anchor))
}

/// Place `a` on `p` outside a migrated session.
fn place(p: &Project, a: &StoredAnchor) -> Option<StationRef> {
    Resolver::new(p, None).place(a)
}

/// The raw (measured) horizontal position of a slot.
fn xy(p: &Project, at: StationRef) -> [f64; 2] {
    let [x, y, _] = p.raw_positions().slot(p, at).expect("a live slot");
    [x, y]
}

fn near(a: [f64; 2], b: [f64; 2]) -> bool {
    (a[0] - b[0]).hypot(a[1] - b[1]) < 1e-6
}

/// Every slot of `line` with its anchor and its position.
fn pins_of(p: &Project, line: LineId) -> Vec<(StoredAnchor, [f64; 2])> {
    let n = u32::try_from(p.line(line).unwrap().shots.len()).unwrap();
    (0..=n)
        .map(|i| (anchor(p, slot(line, i)), xy(p, slot(line, i))))
        .collect()
}

/// Every pin places on `p`, on the position it was dropped on.
fn assert_pins_land(p: &Project, pins: &[(StoredAnchor, [f64; 2])], what: &str) {
    for (i, (pin, at)) in pins.iter().enumerate() {
        let placed = place(p, pin);
        assert!(placed.is_some(), "{what}: pin {i} is stale");
        let placed = placed.unwrap();
        assert!(
            near(xy(p, placed), *at),
            "{what}: pin {i} moved to {placed:?}"
        );
    }
}

/// How many of `pins` place on `p`; each that does is on its position (never on a
/// neighbouring station).
fn count_landing(p: &Project, pins: &[(StoredAnchor, [f64; 2])], what: &str) -> usize {
    let mut landed = 0;
    for (i, (pin, at)) in pins.iter().enumerate() {
        let Some(placed) = place(p, pin) else {
            continue;
        };
        assert!(
            near(xy(p, placed), *at),
            "{what}: pin {i} moved to {placed:?}"
        );
        landed += 1;
    }
    landed
}

/// An `AppState` holding `project` (a new, unsaved one).
fn state_with(project: Project) -> AppState {
    let state = AppState::new().unwrap();
    state.set_project_for_tests(project);
    state
}

/// [`state_with`], with the project's `.stalx` path in `dir` (nothing is written there; the
/// `.plnx` sits beside it).
fn saved_state(dir: &TempDir, mut project: Project) -> AppState {
    project.file_path = Some(dir.path().join("cave.stalx"));
    state_with(project)
}

fn project_of(state: &AppState) -> Project {
    state.get_project_state().unwrap()
}

fn default_diver() -> Diver {
    Diver {
        rmv_l_per_min: 20.0,
        label: None,
    }
}

fn empty_snapshot() -> DivePlanSnapshot {
    serde_json::from_str("{}").unwrap()
}

/// A snapshot carrying every kind of route point, for the #298 persistence tests.
fn snapshot_with_route_points(line: LineId) -> DivePlanSnapshot {
    DivePlanSnapshot {
        origin: Some(slot(line, 0)),
        endpoint: Some(slot(line, 3)),
        waypoints: vec![slot(line, 2)],
        diver: default_diver(),
        cylinders: Vec::new(),
        gas_config: GasConfig::default(),
        stage_drop_overrides: Vec::new(),
        marked_points: vec![MarkedPoint {
            station: slot(line, 2),
            label: Some("photo".to_string()),
        }],
        segments: Vec::new(),
    }
}

fn persisted_with_waypoints(waypoints: Vec<StoredAnchor>) -> PersistedDivePlanSnapshot {
    PersistedDivePlanSnapshot {
        origin: None,
        endpoint: None,
        waypoints,
        diver: default_diver(),
        cylinders: Vec::new(),
        gas_config: GasConfig::default(),
        stage_drop_overrides: Vec::new(),
        marked_points: Vec::new(),
        segments: Vec::new(),
    }
}

fn split_options() -> SplitOptions {
    SplitOptions {
        name_a: "A".to_string(),
        name_b: "B".to_string(),
        color_a: "#111111".to_string(),
        color_b: "#222222".to_string(),
    }
}

fn combine_options() -> CombineLinesOptions {
    CombineLinesOptions {
        name: "K".to_string(),
        color: "#123456".to_string(),
        swap_lr: false,
        comment_pick: CombinePick::Kept,
        name_pick: CombinePick::Kept,
        join: None,
    }
}

// ----- ownership and the CRUD guards -----------------------------------------

fn ctx(path: std::path::PathBuf, created_at: &str) -> PlnxContext {
    PlnxContext {
        path,
        owner: super::PlanOwner {
            project_id: None,
            created_at: created_at.to_string(),
        },
        session_id: None,
        project_name: "P".to_string(),
        is_legacy: false,
    }
}

#[test]
fn classify_ownership_reads_fresh_owned_foreign() {
    let unused = || std::path::PathBuf::from("unused.plnx");
    assert!(classify_ownership(None, false, &ctx(unused(), "A")) == Ownership::Fresh);
    assert!(classify_ownership(None, true, &ctx(unused(), "A")) == Ownership::Foreign);
    assert!(
        classify_ownership(Some(ctx(unused(), "A").owner), false, &ctx(unused(), "A"))
            == Ownership::Owned
    );
    assert!(
        classify_ownership(Some(ctx(unused(), "A").owner), false, &ctx(unused(), "B"))
            == Ownership::Foreign
    );
}

#[test]
fn probe_ownership_matches_classify_ownership_against_a_real_file() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("owned.plnx");

    // No file yet => Fresh.
    assert!(probe_ownership(&ctx(path.clone(), "A")).unwrap() == Ownership::Fresh);

    // Stamp it as "A"'s file (via the normal open+ensure_identity path).
    {
        let store = PlnxStore::open(&path).unwrap();
        store.ensure_identity("A", "P").unwrap();
    }
    assert!(probe_ownership(&ctx(path.clone(), "A")).unwrap() == Ownership::Owned);
    assert!(probe_ownership(&ctx(path, "B")).unwrap() == Ownership::Foreign);
}

#[test]
fn plan_resolution_refuses_another_session_even_at_the_same_path() {
    let dir = TempDir::new().unwrap();
    let (project, _) = one_line(3);
    let state = saved_state(&dir, project);
    let ctx = state.plnx_context().unwrap();
    state.with_file(|file| file.session_id = super::super::open_file::next_file_session_id());
    assert!(state
        .persist_in_session(ctx.session_id, &empty_snapshot())
        .is_err());
    assert!(state
        .resolve_in_session(ctx.session_id, persisted_with_waypoints(vec![]))
        .is_err());
}

#[test]
fn plan_commands_use_the_project_id_even_when_creation_times_coincide() {
    let dir = TempDir::new().unwrap();
    let (project, _) = one_line(3);
    let state = saved_state(&dir, project.clone());
    let saved = state
        .save_dive_plan(None, "Owned".into(), empty_snapshot())
        .unwrap();
    let mut other = project.clone();
    other.id = Some(uuid::Uuid::new_v4().to_string());
    let foreign = saved_state(&dir, other);
    assert!(foreign.list_dive_plans().unwrap().is_empty());
    assert!(foreign.load_dive_plan(saved.id).is_err());
    assert!(foreign.delete_dive_plan(saved.id).is_err());
    let mut same = project;
    same.created_at += chrono::Duration::days(1);
    let owner = saved_state(&dir, same);
    let path = dir.path().join("cave.plnx");
    let before = std::fs::read(&path).unwrap();
    assert_eq!(owner.list_dive_plans().unwrap().len(), 1);
    assert_eq!(owner.load_dive_plan(saved.id).unwrap().meta.name, "Owned");
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn plan_and_recovery_messages_sanitize_file_names() {
    let path = std::path::Path::new("bad\n\u{202e}plans.plnx");
    let error = anyhow::Error::new(super::RefusedSchemaObject {
        what: "a view",
        name: "v".to_string(),
    });
    let text = super::plans_not_opened(path, "Could not open dive plans", &error);
    assert!(text.contains("\"badplans.plnx\""));
    assert!(!text.contains(['\n', '\u{202e}']));
    assert_eq!(super::super::project_restore::name(path), "badplans.plnx");
}

/// A plan file whose schema could run its own SQL stops every plan command with
/// one message: what is wrong, that the survey is fine, and the way out. The
/// file is left as it is, the survey stays open and saves, and once the user
/// moves the file away plans can be saved again.
/// Injection: open the store with a bare `Connection::open` and the endless view
/// hangs the list, the trigger rewrites the saved plan.
#[test]
fn a_hostile_plan_file_is_refused_with_a_way_out() {
    for (sql, holds) in [
        (
            "CREATE UNIQUE INDEX only_one ON dive_plans(schema_version);",
            "an unexpected index named \"only_one\"",
        ),
        (
            "CREATE TRIGGER t AFTER INSERT ON dive_plans
             BEGIN UPDATE dive_plans SET snapshot_json = '{}'; END;",
            "a trigger named \"t\"",
        ),
        (
            "DROP TABLE dive_plans;
             CREATE VIEW dive_plans AS WITH RECURSIVE c(x) AS
               (SELECT 1 UNION ALL SELECT x + 1 FROM c)
               SELECT max(x) AS id, 'n' AS name, 'a' AS created_at, 'b' AS updated_at,
                      1 AS schema_version, '{}' AS snapshot_json FROM c;",
            "a view named \"dive_plans\"",
        ),
        (
            "DROP TABLE dive_plans;
             CREATE TABLE dive_plans (id INTEGER PRIMARY KEY, name TEXT, created_at TEXT,
               updated_at TEXT, schema_version INTEGER UNIQUE ON CONFLICT REPLACE,
               snapshot_json TEXT);",
            "an altered table named \"dive_plans\"",
        ),
    ] {
        let dir = TempDir::new().unwrap();
        let (project, _line) = one_line(3);
        let state = saved_state(&dir, project);
        state
            .save_dive_plan(None, "Mine".to_string(), empty_snapshot())
            .unwrap();
        let path = dir.path().join("cave.plnx");
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch(sql)
            .unwrap();
        let before = std::fs::read(&path).unwrap();

        let expected = format!(
            "The dive plans file \"cave.plnx\" was not opened: it contains {holds}. Stalagmight \
             never creates these, so another program changed the file. Your survey is not \
             affected. To save dive plans for this project, move that file to another folder."
        );
        assert_eq!(state.list_dive_plans().unwrap_err(), expected);
        assert_eq!(state.load_dive_plan(1).map(|_| ()).unwrap_err(), expected);
        let save =
            |state: &AppState| state.save_dive_plan(None, "New".to_string(), empty_snapshot());
        assert_eq!(save(&state).map(|_| ()).unwrap_err(), expected);
        assert_eq!(state.delete_dive_plan(1).unwrap_err(), expected);
        state.with_file(|f| f.legacy_parity = Some(LegacyParity::default()));
        assert_eq!(state.upgrade_dive_plan_anchors().unwrap_err(), expected);
        assert_eq!(std::fs::read(&path).unwrap(), before, "{holds}: written");
        assert!(state.get_project_state().is_some(), "the survey stays open");

        std::fs::rename(&path, dir.path().join("moved.plnx")).unwrap();
        assert!(state.list_dive_plans().unwrap().is_empty());
        save(&state).unwrap();
        assert_eq!(state.list_dive_plans().unwrap().len(), 1);
    }
}

/// Regression guard for the Copilot #256 finding: every command called `PlnxStore::open()`
/// (which unconditionally runs `init_schema` + `set_user_version`) BEFORE checking
/// ownership, so a `Foreign` `.plnx` got its schema/pragma silently touched before being
/// rejected. The file's bytes must be bit-for-bit unchanged after every command rejects it.
#[test]
fn foreign_plnx_is_never_opened_by_the_dive_plan_commands() {
    let dir = TempDir::new().unwrap();
    let plnx_path = dir.path().join("cave.plnx");

    // A .plnx belonging to a DIFFERENT project ("Owner"), with a plan in it.
    {
        let store = PlnxStore::open(&plnx_path).unwrap();
        store
            .ensure_identity("2020-01-01T00:00:00Z", "Owner")
            .unwrap();
        store
            .insert("Owner's plan", "2020-01-01T00:00:00Z", 1, "{}")
            .unwrap();
    }
    let bytes_before = std::fs::read(&plnx_path).unwrap();

    // `Project::new` stamps a fresh created_at (now), which differs from the stamp above.
    let (project, _line) = one_line(3);
    let state = saved_state(&dir, project);

    assert!(
        state.list_dive_plans().unwrap().is_empty(),
        "a Foreign file's plans must never be listed"
    );
    let load_err = state.load_dive_plan(1).unwrap_err();
    assert!(load_err.contains("different project"), "got: {load_err}");
    let save_err = state
        .save_dive_plan(None, "New".to_string(), empty_snapshot())
        .unwrap_err();
    assert!(save_err.contains("different project"), "got: {save_err}");
    let delete_err = state.delete_dive_plan(1).unwrap_err();
    assert!(
        delete_err.contains("different project"),
        "got: {delete_err}"
    );
    // Nor does the upgrade, even on a migrated session.
    state.with_file(|f| f.legacy_parity = Some(LegacyParity::default()));
    assert_eq!(state.upgrade_dive_plan_anchors().unwrap(), 0);

    assert_eq!(
        bytes_before,
        std::fs::read(&plnx_path).unwrap(),
        "a Foreign .plnx must not be mutated by ANY dive-plan command"
    );
}

/// #275 B3: a deferred new project has a RESERVED file_path that was never written. Its
/// first implicit save may auto-rename the .stalx on collision, which would strand any
/// .plnx created beside the reserved name. So while the initial save is deferred, every
/// dive-plan command must refuse (same error as the no-path case) and write nothing.
#[test]
fn deferred_initial_save_blocks_dive_plan_persistence() {
    let dir = TempDir::new().unwrap();
    let plnx_path = dir.path().join("cave.plnx");
    let (project, _line) = one_line(3);
    let state = saved_state(&dir, project);
    state.set_initial_save_deferred_for_tests(true);

    let save_err = state
        .save_dive_plan(None, "New".to_string(), empty_snapshot())
        .unwrap_err();
    assert!(save_err.contains("Save the project"), "got: {save_err}");
    assert!(
        !plnx_path.exists(),
        "no .plnx may be written beside a reserved-but-unwritten .stalx"
    );
    assert!(state.list_dive_plans().unwrap().is_empty());
    let load_err = state.load_dive_plan(1).unwrap_err();
    assert!(load_err.contains("Save the project"), "got: {load_err}");
    let delete_err = state.delete_dive_plan(1).unwrap_err();
    assert!(delete_err.contains("Save the project"), "got: {delete_err}");

    state.set_initial_save_deferred_for_tests(false);
    let meta = state
        .save_dive_plan(None, "New".to_string(), empty_snapshot())
        .unwrap();
    assert_eq!(meta.name, "New");
    assert!(plnx_path.exists(), "post-save the sidecar lands normally");
}

/// The ownership stamp is `created_at.to_rfc3339()` compared as a string, so the instant
/// must survive the `.stalx` v2 round trip to the nanosecond: a project saved, closed and
/// reopened still owns its plans.
#[test]
fn a_reopened_project_still_owns_its_plans_to_the_nanosecond() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("nano.stalx");
    let created = Utc.timestamp_opt(1_700_000_000, 123_456_789).unwrap();
    let mut project = Project::new_at("Nano", None, created);
    let line = free_line(&mut project, turning(3));
    let state = state_with(project);
    let saved = state.execute(Command::SaveProject {
        path: Some(path.clone()),
    });
    assert!(saved.success, "{:?}", saved.error);
    let meta = state
        .save_dive_plan(None, "Plan".to_string(), snapshot_with_route_points(line))
        .unwrap();

    let reopened = AppState::new().unwrap();
    let r = reopened.execute(Command::OpenProject { path });
    assert!(r.success, "{:?}", r.error);
    assert_eq!(project_of(&reopened).created_at, created);
    let listed = reopened.list_dive_plans().unwrap();
    assert_eq!(listed.len(), 1, "the reopened project must own its .plnx");
    let plan = reopened.load_dive_plan(meta.id).unwrap();
    assert_eq!(plan.stale_ref_count, 0);
    assert_eq!(plan.snapshot.origin, Some(slot(line, 0)));
    assert_eq!(plan.snapshot.endpoint, Some(slot(line, 3)));
}

// ----- the anchor itself ----------------------------------------------------

#[test]
fn an_anchor_records_its_station_and_the_shots_it_sits_between() {
    let (project, line) = one_line(3);
    let mid = anchor(&project, slot(line, 2));
    let mid = pair(&mid);
    assert_eq!(
        mid.a.as_deref(),
        Some(shot_uuid(&project, line, 1).as_str())
    );
    assert_eq!(
        mid.b.as_deref(),
        Some(shot_uuid(&project, line, 2).as_str())
    );
    assert_eq!(mid.station, Some(station_at(&project, slot(line, 2))));
    assert!(mid.terminal_shot_length_bits.is_none());
    // The ends have one neighbour, one free side and the neighbour's length.
    let start = anchor(&project, slot(line, 0));
    let start = pair(&start);
    assert!(start.a.is_none() && start.b.is_some());
    assert!(start.terminal_shot_length_bits.is_some());
    let end = anchor(&project, slot(line, 3));
    let end = pair(&end);
    assert!(end.a.is_some() && end.b.is_none());
    // A station-graph project keeps no record parity.
    assert!(!end.parity && end.parity_b.is_none());
    // A ref past the line's end, or into a missing line, cannot be anchored.
    assert!(to_anchor(&project, Some(slot(line, 4))).is_none());
    assert!(to_anchor(&project, Some(slot(line + 99, 1))).is_none());
    assert!(to_anchor(&project, None).is_none());
}

#[test]
fn round_trip_is_identity_when_the_survey_is_unchanged() {
    let (project, line) = one_line(3);
    for i in 0..=3 {
        assert_eq!(
            place(&project, &anchor(&project, slot(line, i))),
            Some(slot(line, i))
        );
        assert_eq!(
            place(&project, &without_station(&anchor(&project, slot(line, i)))),
            Some(slot(line, i)),
            "the 0.6.0 form reads the same on an unedited survey"
        );
    }
}

/// A `.plnx` written before #24 stores `{section_id, anchor}` and must keep working; a
/// pair-form row must NOT be mistaken for one (its fields all default, so the untagged
/// order decides), and the station id must survive serde.
#[test]
fn a_pair_anchor_round_trips_through_json_and_a_legacy_key_stays_legacy() {
    let (project, line) = one_line(3);
    for i in 0..=3 {
        let a = anchor(&project, slot(line, i));
        let back: StoredAnchor = serde_json::from_str(&serde_json::to_string(&a).unwrap()).unwrap();
        assert_eq!(back, a);
        assert!(matches!(back, StoredAnchor::Pair(_)));
        assert!(pair(&back).station.is_some());
    }
    // A 0.6.0 pair writes no `station` key at all, so a 0.6.0 row writes back unchanged.
    let old = without_station(&anchor(&project, slot(line, 1)));
    assert!(!serde_json::to_string(&old).unwrap().contains("station"));
    let legacy: StoredAnchor =
        crate::models::disk_names::from_disk_str(r#"{"section_id": 7, "anchor": "SectionStart"}"#)
            .unwrap();
    assert!(matches!(legacy, StoredAnchor::Legacy(_)));
}

/// A plan snapshot in the sidecar's pre-rename vocabulary, holding all three anchor
/// forms, reads and writes back to the same JSON (C3 left the `.plnx` half of the
/// pre-rename disk test here).
#[test]
fn a_pre_rename_plan_blob_reads_and_writes_back_unchanged() {
    let raw = serde_json::json!({
        "origin": { "section_id": 3, "anchor": "SectionStart" },
        "endpoint": { "section_id": 3, "anchor": { "AfterShot": "u-2" } },
        "waypoints": [
            { "section_id": 3, "a": "u-0", "b": "u-1", "after_a": true, "parity": true,
              "parity_b": false, "terminal_shot_length_bits": null }
        ],
        "diver": { "rmv_l_per_min": 18.0, "label": "lead" },
        "cylinders": [],
        "gas_config": serde_json::to_value(GasConfig::default()).unwrap(),
        "stage_drop_overrides": [null],
        "marked_points": [
            { "station": { "section_id": 3, "a": "u-1", "b": null, "after_a": true,
                           "parity": false, "terminal_shot_length_bits": 4_621_819_117_588_971_520_u64 },
              "label": "photo" }
        ],
        "segments": [{ "speed_m_per_min": 10.0, "on_scooter": true }, { "speed_m_per_min": null, "on_scooter": false }]
    });
    let plan: PersistedDivePlanSnapshot =
        crate::models::disk_names::from_disk_str(&raw.to_string()).unwrap();
    assert!(matches!(plan.origin, Some(StoredAnchor::Legacy(_))));
    assert!(matches!(plan.waypoints[0], StoredAnchor::Pair(_)));
    let written = crate::models::disk_names::to_disk_string(&plan).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&written).unwrap(),
        raw
    );
}

// ----- pins across survey edits ---------------------------------------------

/// THE point of the pair form (#24): a reverse renumbers every station in the line, and
/// every stored reference must come back naming the SAME physical station.
#[test]
fn every_anchor_survives_a_reverse() {
    let (mut project, line) = one_line(3);
    let anchors: Vec<_> = (0..=3).map(|i| anchor(&project, slot(line, i))).collect();
    project.reverse_line(line, false).unwrap();
    for (i, a) in (0u32..).zip(&anchors) {
        assert_eq!(
            place(&project, a),
            Some(slot(line, 3 - i)),
            "anchor for station {i} must name the same physical station after the reverse"
        );
    }
}

/// A terminal anchor has one neighbour, so the side is what places it; across a reverse
/// IN BOTH DIRECTIONS its station id is what keeps it right.
#[test]
fn terminal_anchors_survive_a_reverse_both_ways() {
    let (mut project, line) = one_line(3);
    let start = anchor(&project, slot(line, 0));
    let end = anchor(&project, slot(line, 3));

    project.reverse_line(line, false).unwrap();
    assert_eq!(
        place(&project, &start),
        Some(slot(line, 3)),
        "the entrance is now the far end"
    );
    assert_eq!(place(&project, &end), Some(slot(line, 0)));

    project.reverse_line(line, false).unwrap();
    assert_eq!(place(&project, &start), Some(slot(line, 0)));
    assert_eq!(place(&project, &end), Some(slot(line, 3)));
}

/// A single-shot line's two ends touch the same one shot; the station ids tell them apart
/// across a reverse.
#[test]
fn a_single_shot_lines_ends_survive_a_reverse() {
    let (mut project, line) = one_line(1);
    let start = anchor(&project, slot(line, 0));
    let end = anchor(&project, slot(line, 1));
    assert_eq!(place(&project, &start), Some(slot(line, 0)));
    assert_eq!(place(&project, &end), Some(slot(line, 1)));
    project.reverse_line(line, false).unwrap();
    assert_eq!(place(&project, &start), Some(slot(line, 1)));
    assert_eq!(place(&project, &end), Some(slot(line, 0)));
}

/// What the station id buys over 0.6.0's form on a station-graph project: with no record
/// parity to read, a one-neighbour pin in 0.6.0's form reads its side literally, which a
/// reverse makes wrong.
#[test]
fn without_its_station_id_a_terminal_pin_reads_its_side_literally() {
    let (mut project, line) = one_line(3);
    let start = without_station(&anchor(&project, slot(line, 0)));
    let mid = without_station(&anchor(&project, slot(line, 2)));
    project.reverse_line(line, false).unwrap();
    assert_eq!(
        place(&project, &start),
        Some(slot(line, 2)),
        "the saved side of the shot, read against its direction now"
    );
    assert_eq!(
        place(&project, &mid),
        Some(slot(line, 1)),
        "a pin with both neighbours needs no parity"
    );
}

/// Extending a passage is routine, and must not disturb a saved route.
#[test]
fn anchors_survive_a_shot_appended_to_the_end() {
    let (mut project, line) = one_line(3);
    let end = anchor(&project, slot(line, 3));
    let mid = anchor(&project, slot(line, 2));
    project.append_shot(line, shot(90.0, 4.0)).unwrap();
    assert_eq!(place(&project, &end), Some(slot(line, 3)));
    assert_eq!(place(&project, &mid), Some(slot(line, 2)));
    assert_eq!(place(&project, &without_station(&end)), Some(slot(line, 3)));
}

/// Prepending pushes every later station up by one, and the anchored station goes with it.
#[test]
fn a_terminal_anchor_survives_a_prepend() {
    let (mut project, line) = one_line(2);
    let start = anchor(&project, slot(line, 0));
    project.prepend_shot(line, shot(200.0, 4.0)).unwrap();
    assert_eq!(
        place(&project, &start),
        Some(slot(line, 1)),
        "the old entrance is now station 1; a new one sits in front of it"
    );
    // 0.6.0's form too: the length guard does not fire on an extension.
    assert_eq!(
        place(&project, &without_station(&start)),
        Some(slot(line, 1))
    );
}

/// An insert before a shot mid-line pushes the stations after it down the numbering.
#[test]
fn an_anchored_pin_follows_its_station_across_an_insert() {
    let (mut project, line) = one_line(3);
    let pinned = slot(line, 2);
    let a = anchor(&project, pinned);
    let before = shot_id(&project, line, 1);
    project
        .create_shot(line, shot(300.0, 3.0), ShotPlace::Before(before))
        .unwrap();
    assert_eq!(place(&project, &a), Some(slot(line, 3)));
    assert_eq!(place(&project, &without_station(&a)), Some(slot(line, 3)));
}

/// Deleting the head and then appending puts the anchored shot back at position 0 with a
/// follower - the SAME observable state a reverse produces, but needing the opposite
/// answer.
#[test]
fn a_terminal_anchor_survives_delete_then_append() {
    let (mut project, line) = one_line(2);
    let end = anchor(&project, slot(line, 2));
    let head = shot_id(&project, line, 0);
    project.delete_shot(line, head).unwrap();
    project.append_shot(line, shot(90.0, 4.0)).unwrap();
    assert_eq!(place(&project, &end), Some(slot(line, 1)));
    assert_eq!(
        place(&project, &without_station(&end)),
        Some(slot(line, 1)),
        "no reverse happened, so the saved side is read literally"
    );
}

/// Insert Station splits a shot, so an interior anchor's two neighbours stop being
/// adjacent; it must still name the same station.
#[test]
fn an_interior_anchor_survives_a_split_between_its_neighbours() {
    let (mut project, line) = one_line(3);
    let mid = anchor(&project, slot(line, 2));
    let split = shot_id(&project, line, 1);
    project
        .split_shot_at_distance(line, split, 0.5, None)
        .unwrap();
    assert_eq!(project.line(line).unwrap().shots.len(), 4);
    assert_eq!(place(&project, &mid), Some(slot(line, 3)));
    assert_eq!(place(&project, &without_station(&mid)), Some(slot(line, 3)));
}

/// Splitting the shot a terminal anchor names: 0.6.0's form cannot name the station any
/// more (the old uuid stays on the far half) and must FAIL SAFE, reporting stale rather
/// than guessing the split point. The station-graph anchor names the station itself, which
/// is still there, so it places exactly.
#[test]
fn splitting_the_anchored_end_shot_keeps_the_station_or_reports_stale() {
    let (mut project, line) = one_line(2);
    let start = anchor(&project, slot(line, 0));
    let first = shot_id(&project, line, 0);
    project
        .split_shot_at_distance(line, first, 0.5, None)
        .unwrap();
    assert_eq!(place(&project, &start), Some(slot(line, 0)));
    let mut stale = 0;
    assert_eq!(
        Resolver::new(&project, None).place_counting(&without_station(&start), &mut stale),
        None,
        "0.6.0's form cannot name the station after the split, so it must not guess"
    );
    assert_eq!(stale, 1, "and the caller is told, so the UI can warn");
}

/// A shot-less line is one station and no shots - what a GPX waypoint imports as.
#[test]
fn a_shot_less_line_anchors_its_only_station() {
    let mut project = Project::new("Test", None);
    let line = free_line(&mut project, Vec::new());
    let a = anchor(&project, slot(line, 0));
    assert!(pair(&a).a.is_none() && pair(&a).b.is_none());
    assert_eq!(place(&project, &a), Some(slot(line, 0)));
    assert_eq!(place(&project, &without_station(&a)), Some(slot(line, 0)));
}

#[test]
fn a_plan_on_a_shot_less_line_round_trips() {
    let mut project = Project::new("Test", None);
    let line = free_line(&mut project, Vec::new());
    let state = state_with(project);
    let only = slot(line, 0);
    let snapshot = DivePlanSnapshot {
        origin: Some(only),
        endpoint: Some(only),
        waypoints: vec![only],
        diver: default_diver(),
        cylinders: Vec::new(),
        gas_config: GasConfig::default(),
        stage_drop_overrides: Vec::new(),
        marked_points: vec![MarkedPoint {
            station: only,
            label: Some("wp".to_string()),
        }],
        segments: Vec::new(),
    };
    let persisted = state
        .to_persisted(&snapshot)
        .expect("a way point on a shot-less line must not be refused");
    let (back, _anchors, stale) = state.resolve_persisted(persisted).unwrap();
    assert_eq!(stale, 0);
    assert_eq!(back.origin, Some(only));
    assert_eq!(back.endpoint, Some(only));
    assert_eq!(back.waypoints, vec![only]);
    assert_eq!(back.marked_points[0].station, only);
}

/// THE headline regression (#2): a saved ref follows its station across a survey edit,
/// not silently rebinding to whatever is now at the old index.
#[test]
fn a_pin_tracks_its_station_across_an_upstream_shot_deletion() {
    let (mut project, line) = one_line(3);
    let pinned = anchor(&project, slot(line, 2));
    let first = shot_id(&project, line, 0);
    project.delete_shot(line, first).unwrap();
    assert_eq!(place(&project, &pinned), Some(slot(line, 1)));
    assert_eq!(
        place(&project, &without_station(&pinned)),
        Some(slot(line, 1))
    );
}

/// When the pinned station itself is deleted (the shot into it went, and the line now
/// bypasses it), the neighbours place the pin as 0.6.0 did: it survives losing either one,
/// landing on the station the surviving shot now starts at.
#[test]
fn a_pin_whose_station_is_deleted_falls_back_to_its_neighbours() {
    let (mut project, line) = one_line(3);
    let pinned = anchor(&project, slot(line, 2));
    let into = shot_id(&project, line, 1);
    project.delete_shot(line, into).unwrap();
    assert!(!project
        .stations
        .contains_key(&pair(&pinned).station.unwrap()));
    assert_eq!(place(&project, &pinned), Some(slot(line, 1)));
}

/// Losing BOTH neighbours (and the station) leaves nothing to name it by: `None`.
#[test]
fn a_pin_whose_both_neighbouring_shots_are_deleted_no_longer_places() {
    let (mut project, line) = one_line(3);
    let state = state_with(project.clone());
    let pinned = state.plan_anchors_for_refs(vec![slot(line, 2)]).unwrap()[0]
        .clone()
        .expect("station 2 anchors");
    let after = shot_id(&project, line, 2);
    let into = shot_id(&project, line, 1);
    project.delete_shot(line, after).unwrap();
    project.delete_shot(line, into).unwrap();
    let state = state_with(project);
    assert_eq!(
        state.plan_refs_for_anchors(vec![pinned]).unwrap(),
        vec![None]
    );
}

#[test]
fn a_dangling_anchor_after_a_line_delete_is_nulled_and_counted() {
    let (mut project, line) = one_line(3);
    let pinned = anchor(&project, slot(line, 2));
    let other = free_line(&mut project, turning(1));
    project.delete_line(line).unwrap();
    assert!(project.line(other).is_some());
    let mut stale = 0;
    let r = Resolver::new(&project, None);
    assert_eq!(r.place_counting(&pinned, &mut stale), None);
    assert_eq!(stale, 1);
    assert_eq!(r.place_optional(None, &mut stale), None);
    assert_eq!(stale, 1, "an absent reference is not a stale one");
}

/// Split Line Here moves the shots past the cut into a new line, so an anchor recorded
/// against the old line id follows its shots there. The split station is a junction of
/// both halves now, and is shown on the first half (the anchor's line).
#[test]
fn anchors_past_a_line_split_resolve_in_the_second_half() {
    let (mut project, line) = one_line(5);
    let anchors: Vec<_> = (0..=5).map(|i| anchor(&project, slot(line, i))).collect();
    let second = project
        .split_line(
            line,
            SplitAt::Station { station_index: 2 },
            &split_options(),
        )
        .unwrap()
        .value;
    for (i, a) in (0u32..).zip(&anchors) {
        let expected = if i <= 2 {
            slot(line, i)
        } else {
            slot(second, i - 2)
        };
        assert_eq!(place(&project, a), Some(expected), "anchor for station {i}");
        assert_eq!(
            place(&project, &without_station(a)),
            Some(expected),
            "0.6.0 form, station {i}"
        );
    }
}

/// The frontend anchors its positional refs before an edit and places them again after it.
/// Across a Split Line Here, its undo and its redo (the changeset steps the core runs),
/// every station of the cut line lands on the same physical station each time.
#[test]
fn anchors_survive_a_split_its_undo_and_its_redo() {
    for reversed in [false, true] {
        let (mut project, line) = one_line(5);
        if reversed {
            project.reverse_line(line, false).unwrap();
        }
        let pins = pins_of(&project, line);
        let before = project.clone();
        project
            .split_line(
                line,
                SplitAt::Station { station_index: 2 },
                &split_options(),
            )
            .unwrap();
        let changes = changeset::capture(&before, &project);
        assert_pins_land(&project, &pins, &format!("split, reversed {reversed}"));
        changeset::undo(&mut project, &changes).unwrap();
        assert_pins_land(&project, &pins, &format!("undo, reversed {reversed}"));
        changeset::redo(&mut project, &changes).unwrap();
        assert_pins_land(&project, &pins, &format!("redo, reversed {reversed}"));
    }
}

/// A 5-shot line, reversed when asked, with every station's pin and position.
fn delete_split_fixture(reversed: bool) -> (Project, LineId, Vec<(StoredAnchor, [f64; 2])>) {
    let mut project = Project::new("Pins", None);
    let line = free_line(
        &mut project,
        vec![
            shot(90.0, 10.0),
            shot(80.0, 5.0),
            shot(0.0, 4.0),
            shot(300.0, 6.0),
            shot(270.0, 3.0),
        ],
    );
    if reversed {
        project.reverse_line(line, false).unwrap();
    }
    let pins = pins_of(&project, line);
    (project, line, pins)
}

/// Delete-and-split builds the second half fresh; every pin lands on its station or is
/// stale (its station went with the deleted shots), never on a neighbouring one.
#[test]
fn pins_survive_a_delete_and_split_of_a_reversed_line() {
    for reversed in [false, true] {
        let (mut project, line, pins) = delete_split_fixture(reversed);
        let doomed = shot_id(&project, line, 2);
        project
            .delete_shot_range(
                line,
                doomed,
                doomed,
                &RangeDeleteMode::Split {
                    name_a: "A".to_string(),
                    name_b: "B".to_string(),
                },
            )
            .unwrap();
        let what = format!("delete-split reversed {reversed}");
        // Every station survives a single-shot delete-and-split.
        assert_eq!(count_landing(&project, &pins, &what), 6, "{what}");
    }
}

#[test]
fn pins_survive_a_range_delete_and_split_of_a_reversed_line() {
    for reversed in [false, true] {
        let (mut project, line, pins) = delete_split_fixture(reversed);
        let first = shot_id(&project, line, 1);
        let last = shot_id(&project, line, 2);
        project
            .delete_shot_range(
                line,
                first,
                last,
                &RangeDeleteMode::Split {
                    name_a: "A".to_string(),
                    name_b: "B".to_string(),
                },
            )
            .unwrap();
        let what = format!("range delete-split reversed {reversed}");
        // Station 2, between the two deleted shots, goes with them.
        assert_eq!(count_landing(&project, &pins, &what), 5, "{what}");
    }
}

// ----- merges, junctions, combine -------------------------------------------

/// A merge retires one of the two stations into the other (an alias): a pin on the
/// retired one follows it to the survivor, also where only its id can place it.
#[test]
fn a_pin_on_a_merged_away_station_follows_the_survivor() {
    let mut project = Project::new("Merge", None);
    let main = free_line(&mut project, turning(3));
    let side = free_line(&mut project, vec![shot(200.0, 4.0), shot(240.0, 5.0)]);
    let side_start = station_at(&project, slot(side, 0));
    let main_end = station_at(&project, slot(main, 3));
    let pinned = anchor(&project, slot(side, 0));
    let merged = project
        .merge_keeping_stationary(side_start, main_end)
        .unwrap()
        .value;
    assert_eq!(
        merged.archived, side_start,
        "the side piece moved onto the main line"
    );
    assert!(!project.stations.contains_key(&side_start));
    assert_eq!(place(&project, &pinned), Some(slot(side, 0)));

    // Reverse the side line: the pin has one neighbour, so only the id (through the
    // alias) knows which end of it the pin is.
    project.reverse_line(side, false).unwrap();
    assert_eq!(place(&project, &pinned), Some(slot(side, 2)));
    assert_eq!(station_at(&project, slot(side, 2)), main_end);
    assert_ne!(
        place(&project, &without_station(&pinned)),
        Some(slot(side, 2))
    );
}

/// A main line with a branch starting at its station 2 (one junction station).
fn junction_fixture() -> (Project, LineId, LineId, StationId) {
    let mut project = Project::new("Junction", None);
    let main = free_line(&mut project, turning(4));
    let junction = station_at(&project, slot(main, 2));
    let branch = project
        .add_line(
            LineMeta::default(),
            StartAt::Station(junction),
            vec![shot(160.0, 6.0), shot(120.0, 5.0)],
        )
        .unwrap();
    assert!(project.validate().is_empty(), "{:?}", project.validate());
    (project, main, branch, junction)
}

/// Detaching a line from a junction gives that line's slot a new, co-located station. The
/// pin's shots are on the detached line and no longer touch the junction, so they place it
/// on the detached line's new station, as 0.6.0 did.
#[test]
fn a_pin_on_a_junction_stays_on_its_line_when_the_line_is_detached() {
    let (mut project, _main, branch, junction) = junction_fixture();
    let pinned = anchor(&project, slot(branch, 0));
    let at = xy(&project, slot(branch, 0));
    project.detach_line_auto(junction, branch, None).unwrap();
    assert_ne!(station_at(&project, slot(branch, 0)), junction);
    let placed = place(&project, &pinned).unwrap();
    assert_eq!(placed, slot(branch, 0));
    assert!(near(xy(&project, placed), at));
}

/// Deleting the shot into a junction takes the line off the junction (the other lines keep
/// it). The pin's surviving shot no longer touches the junction, so it places by its
/// neighbours, on the station that shot starts at now, as 0.6.0 did.
#[test]
fn a_pin_on_a_junction_follows_its_line_when_the_line_leaves_it() {
    let (mut project, main, _branch, junction) = junction_fixture();
    let pinned = anchor(&project, slot(main, 2));
    let into = shot_id(&project, main, 1);
    project.delete_shot(main, into).unwrap();
    assert!(project.stations.contains_key(&junction));
    assert!(project
        .line_stations(main)
        .unwrap()
        .iter()
        .all(|s| *s != junction));
    assert_eq!(place(&project, &pinned), Some(slot(main, 1)));
}

/// A Station ID is unique in one project's lineage only: a copy edited elsewhere mints the
/// same next id for another station. An id the anchor's own shots do not touch or hold is
/// not trusted: the pin places by its neighbours, and an anchor whose shots this project
/// never had does not place at all.
#[test]
fn a_station_id_its_shots_do_not_vouch_for_is_not_trusted() {
    let (mut project, main, branch, _junction) = junction_fixture();
    let elsewhere = station_at(&project, slot(branch, 2));
    let forged = |a: &StoredAnchor| {
        StoredAnchor::Pair(PlanAnchor {
            station: Some(elsewhere),
            ..pair(a).clone()
        })
    };
    let end = forged(&anchor(&project, slot(main, 4)));
    let mid = forged(&anchor(&project, slot(main, 1)));
    assert_eq!(place(&project, &end), Some(slot(main, 4)));
    assert_eq!(place(&project, &mid), Some(slot(main, 1)));

    // An anchor made on another project, whose line and station ids exist here too.
    let (other, other_line) = one_line(4);
    let foreign = anchor(&other, slot(other_line, 2));
    assert!(project.line(pair(&foreign).line_id).is_some());
    assert!(project
        .stations
        .contains_key(&pair(&foreign).station.unwrap()));
    assert_eq!(place(&project, &foreign), None);

    // A shot-less line's pin is vouched for by its recorded line.
    let lone = free_line(&mut project, Vec::new());
    let lone_pin = anchor(&project, slot(lone, 0));
    assert_eq!(place(&project, &lone_pin), Some(slot(lone, 0)));
    assert_eq!(place(&project, &forged(&lone_pin)), None);
    let legacy = StoredAnchor::Pair(PlanAnchor {
        station: None,
        ..pair(&lone_pin).clone()
    });
    assert_eq!(place(&project, &legacy), Some(slot(lone, 0)));
}

/// Two lines K (2 shots) and O (3 shots) joined so that `kept_end` of K meets `other_end`
/// of O, each reversed first when asked.
fn combine_fixture(
    kept_end: LineEnd,
    other_end: LineEnd,
    reverse_k: bool,
    reverse_o: bool,
) -> (Project, LineId, LineId) {
    let mut project = Project::new("Pins", None);
    let k = free_line(&mut project, vec![shot(90.0, 10.0), shot(80.0, 5.0)]);
    let o = free_line(
        &mut project,
        vec![shot(0.0, 4.0), shot(300.0, 6.0), shot(270.0, 3.0)],
    );
    if reverse_k {
        project.reverse_line(k, false).unwrap();
    }
    if reverse_o {
        project.reverse_line(o, false).unwrap();
    }
    let end = |p: &Project, line, end| match end {
        LineEnd::Start => p.line(line).unwrap().start,
        LineEnd::End => p.line(line).unwrap().stations().last().unwrap(),
    };
    let (join_k, join_o) = (end(&project, k, kept_end), end(&project, o, other_end));
    project.merge_keeping_stationary(join_o, join_k).unwrap();
    (project, k, o)
}

/// [`combine_fixture`] with a third line B (two shots) starting at the join: a junction,
/// where B stays attached to the joined station.
fn combine_fixture_with_branch(
    kept_end: LineEnd,
    other_end: LineEnd,
    reverse_k: bool,
    reverse_o: bool,
) -> (Project, LineId, LineId, LineId) {
    let (mut project, k, o) = combine_fixture(kept_end, other_end, reverse_k, reverse_o);
    let join = match kept_end {
        LineEnd::Start => project.line(k).unwrap().start,
        LineEnd::End => project.line(k).unwrap().stations().last().unwrap(),
    };
    let b = project
        .add_line(
            LineMeta::default(),
            StartAt::Station(join),
            vec![shot(200.0, 3.0), shot(160.0, 3.0)],
        )
        .unwrap();
    (project, k, o, b)
}

/// Every pairing and every combination of the two lines' orientations.
fn every_combine_shape() -> Vec<(LineEnd, LineEnd, bool, bool)> {
    let mut out = Vec::new();
    for kept_end in [LineEnd::Start, LineEnd::End] {
        for other_end in [LineEnd::Start, LineEnd::End] {
            for (reverse_k, reverse_o) in
                [(false, false), (true, false), (false, true), (true, true)]
            {
                out.push((kept_end, other_end, reverse_k, reverse_o));
            }
        }
    }
    out
}

/// Combine Lines moves the other line's shots into the kept one, reversing them when the
/// two meet end to end or start to start. Every pin, on either line and at every station
/// including the two line ends, lands on the same physical station, for every pairing and
/// orientation; and pins captured AFTER the combine land again after its undo and redo.
#[test]
fn pins_on_both_lines_survive_a_combine_its_undo_and_its_redo() {
    for (kept_end, other_end, reverse_k, reverse_o) in every_combine_shape() {
        let what = format!("{kept_end:?}-{other_end:?} reversed {reverse_k}/{reverse_o}");
        let (mut project, k, o) = combine_fixture(kept_end, other_end, reverse_k, reverse_o);
        let mut pins = pins_of(&project, k);
        pins.extend(pins_of(&project, o));
        let before = project.clone();

        project.combine_lines(k, o, &combine_options()).unwrap();
        assert!(project.line(o).is_none());
        assert_pins_land(&project, &pins, &format!("combine: {what}"));

        let after = pins_of(&project, k);
        assert_eq!(after.len(), 6);
        let changes = changeset::capture(&before, &project);
        changeset::undo(&mut project, &changes).unwrap();
        assert_pins_land(&project, &after, &format!("undo: {what}"));
        assert_pins_land(&project, &pins, &format!("undo, old pins: {what}"));
        changeset::redo(&mut project, &changes).unwrap();
        assert_pins_land(&project, &after, &format!("redo: {what}"));
    }
}

/// The same at a junction: a third line B at the join stays attached as a branch, and
/// every pin on K, O and B lands on its station across the combine, and pins captured
/// after it across the undo and the redo.
#[test]
fn pins_survive_a_combine_at_a_junction_and_its_undo() {
    for (kept_end, other_end, reverse_k, reverse_o) in every_combine_shape() {
        let what = format!("{kept_end:?}-{other_end:?} reversed {reverse_k}/{reverse_o}");
        let (mut project, k, o, b) =
            combine_fixture_with_branch(kept_end, other_end, reverse_k, reverse_o);
        let before = project.clone();
        let mut pins = pins_of(&project, k);
        pins.extend(pins_of(&project, o));
        pins.extend(pins_of(&project, b));

        project.combine_lines(k, o, &combine_options()).unwrap();
        assert_pins_land(&project, &pins, &format!("combine: {what}"));

        let mut after = pins_of(&project, k);
        after.extend(pins_of(&project, b));
        let changes = changeset::capture(&before, &project);
        changeset::undo(&mut project, &changes).unwrap();
        assert_pins_land(&project, &after, &format!("undo: {what}"));
        changeset::redo(&mut project, &changes).unwrap();
        assert_pins_land(&project, &after, &format!("redo: {what}"));
    }
}

// ----- 0.6.0's pre-#24 keys ---------------------------------------------------

/// `LineStart(line)` is the line's start and `AfterShot(uuid)` that shot's `to`, which is
/// what 0.6.0 resolved them to positionally (station 0, the station after the shot) after
/// every edit, a reverse included: these keys never were reverse-safe.
#[test]
fn a_legacy_key_resolves_to_the_station_0_6_0_resolved_it_to() {
    let (mut project, line) = one_line(3);
    let start = key(line, StationAnchor::LineStart);
    let after_1 = key(line, StationAnchor::AfterShot(shot_uuid(&project, line, 1)));
    let index_3 = key(line, StationAnchor::Index(3));
    assert_eq!(place(&project, &start), Some(slot(line, 0)));
    assert_eq!(place(&project, &after_1), Some(slot(line, 2)));
    assert_eq!(place(&project, &index_3), Some(slot(line, 3)));
    assert_eq!(place(&project, &key(line, StationAnchor::Index(4))), None);

    // An insert before the shot: the station after it moves down the numbering with it.
    let before = shot_id(&project, line, 0);
    project
        .create_shot(line, shot(300.0, 3.0), ShotPlace::Before(before))
        .unwrap();
    assert_eq!(place(&project, &after_1), Some(slot(line, 3)));
    // A prepend: the line's start is the new station.
    project.prepend_shot(line, shot(250.0, 2.0)).unwrap();
    assert_eq!(place(&project, &start), Some(slot(line, 0)));
    assert_eq!(place(&project, &after_1), Some(slot(line, 4)));
    let before_reverse = project.clone();
    // A reverse: still the station after the shot (shot 1 is now index 1 of five), in
    // the other direction: the old station 1, not the old station 2.
    project.reverse_line(line, false).unwrap();
    assert_eq!(place(&project, &after_1), Some(slot(line, 2)));
    assert_eq!(
        project.line(line).unwrap().shots[1].uuid,
        shot_uuid(&before_reverse, line, 3)
    );
    assert_eq!(
        station_at(&project, slot(line, 0)),
        project.line(line).unwrap().start
    );
    assert_eq!(place(&project, &start), Some(slot(line, 0)));
}

/// Shot uuids are project-unique, so an `AfterShot` key finds its shot in whichever line
/// holds it now (0.6.0 looked in the key's line only, and lost it).
#[test]
fn a_legacy_after_shot_key_follows_its_shot_across_a_split_and_a_combine() {
    let (mut project, line) = one_line(5);
    let after_3 = key(line, StationAnchor::AfterShot(shot_uuid(&project, line, 3)));
    let at = xy(&project, slot(line, 4));
    let second = project
        .split_line(
            line,
            SplitAt::Station { station_index: 2 },
            &split_options(),
        )
        .unwrap()
        .value;
    let placed = place(&project, &after_3).unwrap();
    assert_eq!(placed, slot(second, 2));
    assert!(near(xy(&project, placed), at));

    let (mut project, k, o) = combine_fixture(LineEnd::End, LineEnd::Start, false, false);
    let after_o0 = key(o, StationAnchor::AfterShot(shot_uuid(&project, o, 0)));
    let at_o = xy(&project, slot(o, 1));
    assert_eq!(place(&project, &after_o0), Some(slot(o, 1)));
    project.combine_lines(k, o, &combine_options()).unwrap();
    let placed = place(&project, &after_o0).unwrap();
    assert_eq!(placed, slot(k, 3));
    assert!(near(xy(&project, placed), at_o));
}

/// A `.plnx` written before #24 stores `{section_id, anchor}` and must keep working: the
/// whole plan, on upgrade.
#[test]
fn a_legacy_station_key_blob_still_resolves() {
    let (project, line) = one_line(3);
    let uuid = shot_uuid(&project, line, 1);
    // Exactly the shape the old writer produced, in the sidecar's on-disk vocabulary.
    let json = serde_json::json!({
        "origin": { "section_id": line, "anchor": "SectionStart" },
        "endpoint": { "section_id": line, "anchor": { "AfterShot": uuid } },
        "waypoints": [],
        "diver": { "rmv_l_per_min": 20.0, "label": null },
        "cylinders": [],
        "gas_config": serde_json::to_value(GasConfig::default()).unwrap(),
        "stage_drop_overrides": [],
        "marked_points": []
    })
    .to_string();
    let persisted: PersistedDivePlanSnapshot =
        crate::models::disk_names::from_disk_str(&json).unwrap();
    assert!(
        matches!(persisted.origin, Some(StoredAnchor::Legacy(_))),
        "a legacy row must be recognised as legacy, not silently read as an empty pair"
    );
    let state = state_with(project);
    let (snapshot, anchors, stale) = state.resolve_persisted(persisted).unwrap();
    assert_eq!(stale, 0, "an upgrade must not strand anyone's route");
    assert_eq!(snapshot.origin, Some(slot(line, 0)));
    assert_eq!(snapshot.endpoint, Some(slot(line, 2)));
    // The loaded plan hands out station-graph anchors for the same stations.
    let origin = anchors.origin.unwrap();
    assert!(pair(&origin).station.is_some());
    assert_eq!(
        state.plan_refs_for_anchors(vec![origin]).unwrap(),
        vec![Some(slot(line, 0))]
    );
}

#[test]
fn a_pre_298_plnx_blob_still_loads() {
    // The claim "no schema bump needed" rests on the ON-DISK struct's serde defaults.
    let json = serde_json::json!({
        "origin": null,
        "endpoint": null,
        "diver": { "rmv_l_per_min": 20.0, "label": null },
        "cylinders": [],
        "gas_config": serde_json::to_value(GasConfig::default()).unwrap(),
        "stage_drop_overrides": []
    })
    .to_string();
    let persisted: PersistedDivePlanSnapshot = serde_json::from_str(&json).unwrap();
    assert!(persisted.waypoints.is_empty());
    assert!(persisted.marked_points.is_empty());
    assert!(persisted.segments.is_empty());
}

// ----- the persisted snapshot -----------------------------------------------

#[test]
fn waypoints_and_marked_points_track_their_station_across_a_shot_deletion() {
    let (mut project, line) = one_line(3);
    let state = state_with(project.clone());
    let persisted = state
        .to_persisted(&snapshot_with_route_points(line))
        .unwrap();

    // Delete shot 0: its start (the plan's origin) goes, and the station that was at
    // index 2 is now at index 1.
    let first = shot_id(&project, line, 0);
    project.delete_shot(line, first).unwrap();
    state.set_project_for_tests(project);
    let (snapshot, _anchors, stale) = state.resolve_persisted(persisted).unwrap();

    assert_eq!(stale, 1, "the origin's station no longer exists");
    assert_eq!(snapshot.origin, None);
    assert_eq!(snapshot.endpoint, Some(slot(line, 2)));
    assert_eq!(snapshot.waypoints, vec![slot(line, 1)]);
    assert_eq!(snapshot.marked_points.len(), 1);
    assert_eq!(snapshot.marked_points[0].station, slot(line, 1));
    assert_eq!(snapshot.marked_points[0].label.as_deref(), Some("photo"));
}

#[test]
fn a_reverse_leaves_a_saved_plan_pointing_at_the_same_stations() {
    let (mut project, line) = one_line(3);
    let state = state_with(project.clone());
    let persisted = state
        .to_persisted(&snapshot_with_route_points(line))
        .unwrap();
    project.reverse_line(line, false).unwrap();
    state.set_project_for_tests(project);

    let (snapshot, _anchors, stale) = state.resolve_persisted(persisted).unwrap();
    assert_eq!(stale, 0);
    // Saved with origin 0, endpoint 3, way point 2 and a marked point at 2: those
    // physical stations are now numbered 3, 0, 1 and 1.
    assert_eq!(snapshot.origin, Some(slot(line, 3)));
    assert_eq!(snapshot.endpoint, Some(slot(line, 0)));
    assert_eq!(snapshot.waypoints, vec![slot(line, 1)]);
    assert_eq!(snapshot.marked_points[0].station, slot(line, 1));
}

/// End to end through the real `.plnx` and the command pipeline: the reverse and its undo.
#[test]
fn a_saved_plan_follows_its_stations_through_a_reverse_and_its_undo() {
    let dir = TempDir::new().unwrap();
    let (project, line) = one_line(3);
    let state = saved_state(&dir, project);
    let saved = state
        .save_dive_plan(None, "Plan".to_string(), snapshot_with_route_points(line))
        .unwrap();

    let result = state.execute(Command::ReverseLine {
        line_id: line,
        swap_left_right: false,
    });
    assert!(result.success, "{:?}", result.error);

    let plan = state.load_dive_plan(saved.id).unwrap();
    assert_eq!(plan.stale_ref_count, 0);
    assert_eq!(plan.snapshot.origin, Some(slot(line, 3)));
    assert_eq!(plan.snapshot.endpoint, Some(slot(line, 0)));
    assert_eq!(plan.snapshot.waypoints, vec![slot(line, 1)]);
    assert_eq!(plan.snapshot.marked_points[0].station, slot(line, 1));
    // The plan still names the same physical stations, so this is not a user edit and
    // must not surface as one in the plan list.
    assert_eq!(plan.meta.updated_at, saved.updated_at);

    let undone = state.undo();
    assert!(undone.success, "{:?}", undone.error);
    let plan = state.load_dive_plan(saved.id).unwrap();
    assert_eq!(plan.stale_ref_count, 0);
    assert_eq!(plan.snapshot.origin, Some(slot(line, 0)));
    assert_eq!(plan.snapshot.endpoint, Some(slot(line, 3)));
    assert_eq!(plan.snapshot.waypoints, vec![slot(line, 2)]);
}

/// The live pins through the IPC pair around a real reverse, its undo and its redo.
#[test]
fn the_plan_stores_anchors_survive_a_reverse_and_its_undo_and_redo() {
    let (project, line) = one_line(3);
    let state = state_with(project);
    let refs: Vec<_> = (0..=3).map(|i| slot(line, i)).collect();
    let anchors: Vec<_> = state
        .plan_anchors_for_refs(refs.clone())
        .unwrap()
        .into_iter()
        .map(Option::unwrap)
        .collect();
    let mirrored: Vec<_> = (0..=3).rev().map(|i| Some(slot(line, i))).collect();
    let original: Vec<_> = refs.into_iter().map(Some).collect();

    let r = state.execute(Command::ReverseLine {
        line_id: line,
        swap_left_right: false,
    });
    assert!(r.success, "{:?}", r.error);
    assert_eq!(
        state.plan_refs_for_anchors(anchors.clone()).unwrap(),
        mirrored
    );
    assert!(state.undo().success);
    assert_eq!(
        state.plan_refs_for_anchors(anchors.clone()).unwrap(),
        original
    );
    assert!(state.redo().success);
    assert_eq!(state.plan_refs_for_anchors(anchors).unwrap(), mirrored);
}

/// A batch that reverses ONE line twice leaves the numbering as it found it, and the saved
/// plan with it; `[A, B, A]` moves only B's stations (C3 left the `.plnx` halves here).
#[test]
fn batched_reverses_leave_a_saved_plan_on_its_stations() {
    let dir = TempDir::new().unwrap();
    let mut project = Project::new("Batch", None);
    let first = free_line(&mut project, turning(3));
    let second = free_line(&mut project, turning(2));
    let state = saved_state(&dir, project);
    let reverse_of = |line_id| Command::ReverseLine {
        line_id,
        swap_left_right: false,
    };

    let mut snapshot = empty_snapshot();
    snapshot.origin = Some(slot(first, 0));
    snapshot.endpoint = Some(slot(first, 3));
    snapshot.waypoints = vec![slot(first, 2)];
    snapshot.marked_points = vec![MarkedPoint {
        station: slot(first, 1),
        label: Some("photo".to_string()),
    }];
    let twice = state
        .save_dive_plan(None, "Twice".to_string(), snapshot)
        .unwrap();
    let r = state.execute(Command::Batch {
        commands: vec![reverse_of(first), reverse_of(first)],
        label: None,
    });
    assert!(r.success, "{:?}", r.error);
    let plan = state.load_dive_plan(twice.id).unwrap();
    assert_eq!(plan.stale_ref_count, 0);
    assert_eq!(plan.snapshot.origin, Some(slot(first, 0)));
    assert_eq!(plan.snapshot.endpoint, Some(slot(first, 3)));
    assert_eq!(plan.snapshot.waypoints, vec![slot(first, 2)]);
    assert_eq!(plan.snapshot.marked_points[0].station, slot(first, 1));

    let mut snapshot = empty_snapshot();
    snapshot.origin = Some(slot(first, 0));
    snapshot.endpoint = Some(slot(second, 0));
    snapshot.waypoints = vec![slot(first, 2)];
    let aba = state
        .save_dive_plan(None, "ABA".to_string(), snapshot)
        .unwrap();
    let r = state.execute(Command::Batch {
        commands: vec![reverse_of(first), reverse_of(second), reverse_of(first)],
        label: None,
    });
    assert!(r.success, "{:?}", r.error);
    let plan = state.load_dive_plan(aba.id).unwrap();
    assert_eq!(plan.stale_ref_count, 0);
    assert_eq!(
        plan.snapshot.origin,
        Some(slot(first, 0)),
        "reversed twice: unmoved"
    );
    assert_eq!(plan.snapshot.waypoints, vec![slot(first, 2)]);
    assert_eq!(
        plan.snapshot.endpoint,
        Some(slot(second, 2)),
        "the once-reversed line's station 0 is now its station 2"
    );
}

#[test]
fn dangling_waypoints_and_marked_points_are_dropped_and_counted() {
    // Unlike the single origin/endpoint slots there is nothing to null out, so a dangling
    // entry leaves the list entirely - the engine treats an unresolvable way point as a hard
    // stall - and still counts as stale so the UI can warn.
    let (mut project, line) = one_line(3);
    let state = state_with(project.clone());
    let persisted = state
        .to_persisted(&snapshot_with_route_points(line))
        .unwrap();
    free_line(&mut project, turning(1));
    project.delete_line(line).unwrap();
    state.set_project_for_tests(project);
    let (snapshot, anchors, stale) = state.resolve_persisted(persisted).unwrap();
    assert!(snapshot.waypoints.is_empty());
    assert!(snapshot.marked_points.is_empty());
    assert!(anchors.waypoints.is_empty() && anchors.marked_points.is_empty());
    // origin + endpoint + way point + marked point all dangled.
    assert_eq!(stale, 4);
}

#[test]
fn save_refuses_a_route_point_that_no_longer_anchors_rather_than_dropping_it() {
    // Silently dropping was data loss the user could not see: the frontend rebaselines its
    // dirty check on the snapshot it SENT. Refusing keeps file and panel in agreement.
    let dir = TempDir::new().unwrap();
    let (project, line) = one_line(3);
    let state = saved_state(&dir, project);

    let mut snapshot = snapshot_with_route_points(line);
    snapshot.waypoints = vec![slot(line + 99, 1)];
    let err = state
        .save_dive_plan(None, "Plan".to_string(), snapshot)
        .unwrap_err();
    assert!(err.contains("way point"), "got: {err}");

    let mut snapshot = snapshot_with_route_points(line);
    snapshot.waypoints = Vec::new();
    snapshot.marked_points = vec![MarkedPoint {
        station: slot(line, 9),
        label: None,
    }];
    let err = state
        .save_dive_plan(None, "Plan".to_string(), snapshot)
        .unwrap_err();
    assert!(err.contains("marked point"), "got: {err}");

    assert!(state
        .save_dive_plan(None, "Plan".to_string(), snapshot_with_route_points(line))
        .is_ok());
}

#[test]
fn the_save_path_caps_the_route_lists() {
    let dir = TempDir::new().unwrap();
    let (project, line) = one_line(3);
    let state = saved_state(&dir, project);
    let mut snapshot = snapshot_with_route_points(line);
    snapshot.waypoints = vec![slot(line, 1); MAX_WAYPOINTS + 1];
    let err = state
        .save_dive_plan(None, "Plan".to_string(), snapshot)
        .unwrap_err();
    assert!(err.contains("too many way points"), "got: {err}");
    let mut snapshot = snapshot_with_route_points(line);
    snapshot.marked_points = vec![
        MarkedPoint {
            station: slot(line, 1),
            label: None,
        };
        MAX_MARKED_POINTS + 1
    ];
    let err = state
        .save_dive_plan(None, "Plan".to_string(), snapshot)
        .unwrap_err();
    assert!(err.contains("too many marked points"), "got: {err}");
}

#[test]
fn over_long_lists_and_labels_are_capped_on_the_way_in() {
    // The caps exist for a hand-edited `.plnx`, which by definition never crosses the save
    // path - so the LOAD path has to enforce them too.
    let (project, line) = one_line(3);
    let pinned = anchor(&project, slot(line, 2));
    let state = state_with(project);
    let mut persisted = persisted_with_waypoints(vec![pinned.clone(); MAX_WAYPOINTS + 25]);
    persisted.marked_points = vec![
        PersistedMarkedPoint {
            station: pinned.clone(),
            label: Some("x".repeat(MAX_MARKED_LABEL_CHARS + 500)),
        };
        MAX_MARKED_POINTS + 25
    ];
    persisted.stage_drop_overrides = vec![Some(pinned); MAX_WAYPOINTS + 3];
    let (snapshot, anchors, _stale) = state.resolve_persisted(persisted).unwrap();
    assert_eq!(snapshot.waypoints.len(), MAX_WAYPOINTS);
    assert_eq!(anchors.waypoints.len(), MAX_WAYPOINTS);
    assert_eq!(snapshot.marked_points.len(), MAX_MARKED_POINTS);
    assert_eq!(snapshot.stage_drop_overrides.len(), MAX_WAYPOINTS);
    assert_eq!(
        snapshot.marked_points[0]
            .label
            .as_ref()
            .unwrap()
            .chars()
            .count(),
        MAX_MARKED_LABEL_CHARS
    );
}

#[test]
fn over_long_marked_point_label_is_rejected() {
    let dir = TempDir::new().unwrap();
    let (project, line) = one_line(3);
    let state = saved_state(&dir, project);
    let mut snapshot = snapshot_with_route_points(line);
    snapshot.marked_points[0].label = Some("x".repeat(MAX_MARKED_LABEL_CHARS + 1));
    let err = state
        .save_dive_plan(None, "Plan".to_string(), snapshot.clone())
        .unwrap_err();
    assert!(err.contains("label is too long"), "got: {err}");
    // Exactly at the cap is fine - the boundary is inclusive.
    snapshot.marked_points[0].label = Some("x".repeat(MAX_MARKED_LABEL_CHARS));
    assert!(state
        .save_dive_plan(None, "Plan".to_string(), snapshot)
        .is_ok());
}

#[test]
fn a_plan_name_is_required_and_bounded() {
    let dir = TempDir::new().unwrap();
    let (project, line) = one_line(3);
    let state = saved_state(&dir, project);
    let err = state
        .save_dive_plan(None, "  ".to_string(), snapshot_with_route_points(line))
        .unwrap_err();
    assert!(err.contains("Give the dive plan a name"), "got: {err}");
    let err = state
        .save_dive_plan(None, "n".repeat(201), snapshot_with_route_points(line))
        .unwrap_err();
    assert!(err.contains("too long"), "got: {err}");
    let saved = state
        .save_dive_plan(None, " Plan ".to_string(), snapshot_with_route_points(line))
        .unwrap();
    assert_eq!(saved.name, "Plan");
    let renamed = state
        .save_dive_plan(
            Some(saved.id),
            "Again".to_string(),
            snapshot_with_route_points(line),
        )
        .unwrap();
    assert_eq!(renamed.id, saved.id);
    assert_eq!(state.list_dive_plans().unwrap().len(), 1);
    state.delete_dive_plan(saved.id).unwrap();
    assert!(state.list_dive_plans().unwrap().is_empty());
    let err = state.delete_dive_plan(saved.id).unwrap_err();
    assert!(err.contains("no longer exists"), "got: {err}");
}

// ----- segments (#317) ------------------------------------------------------

#[test]
fn segments_round_trip_when_the_survey_is_unchanged() {
    let (project, line) = one_line(3);
    let state = state_with(project);
    let mut snapshot = snapshot_with_route_points(line);
    snapshot.segments = vec![
        PlanSegment {
            speed_m_per_min: Some(12.0),
            on_scooter: true,
        },
        PlanSegment {
            speed_m_per_min: Some(20.0),
            on_scooter: false,
        },
    ];
    let persisted = state.to_persisted(&snapshot).unwrap();
    let (resolved, _anchors, stale) = state.resolve_persisted(persisted).unwrap();
    assert_eq!(stale, 0);
    assert_eq!(resolved.segments, snapshot.segments);
}

/// Delete shots 2 and 3 of `line` (station 3 and both its neighbours go; stations 1 and 5
/// keep theirs).
fn strand_station_3(project: &mut Project, line: LineId) {
    let s2 = shot_id(project, line, 2);
    let s3 = shot_id(project, line, 3);
    project.delete_shot(line, s2).unwrap();
    project.delete_shot(line, s3).unwrap();
}

#[test]
fn dropping_a_waypoint_merges_its_two_adjacent_segments_to_the_slower_speed_and_ors_the_flag() {
    // THE #317 headline case. Dropping way point `j` collapses the spans on either side of
    // it into one, the direction that can only cost MORE: the slower speed, scootered if
    // EITHER half was. Only min(speed) + (a || b) lands on {8.0, true}.
    let (mut project, line) = one_line(6);
    let state = state_with(project.clone());
    let snapshot = DivePlanSnapshot {
        origin: Some(slot(line, 0)),
        endpoint: Some(slot(line, 6)),
        waypoints: vec![slot(line, 1), slot(line, 3), slot(line, 5)],
        diver: default_diver(),
        cylinders: Vec::new(),
        gas_config: GasConfig::default(),
        stage_drop_overrides: Vec::new(),
        marked_points: Vec::new(),
        segments: vec![
            PlanSegment {
                speed_m_per_min: Some(20.0),
                on_scooter: true,
            },
            PlanSegment {
                speed_m_per_min: Some(8.0),
                on_scooter: false,
            },
            PlanSegment {
                speed_m_per_min: Some(15.0),
                on_scooter: true,
            },
            PlanSegment {
                speed_m_per_min: Some(30.0),
                on_scooter: true,
            },
        ],
    };
    let persisted = state.to_persisted(&snapshot).unwrap();
    strand_station_3(&mut project, line);
    state.set_project_for_tests(project);
    let (resolved, _anchors, stale) = state.resolve_persisted(persisted).unwrap();

    assert_eq!(stale, 1, "only way point 1's anchor should dangle");
    assert_eq!(resolved.waypoints.len(), 2);
    assert_eq!(
        resolved.segments,
        vec![
            PlanSegment {
                speed_m_per_min: Some(20.0),
                on_scooter: true,
            },
            PlanSegment {
                speed_m_per_min: Some(8.0),
                on_scooter: true,
            },
            PlanSegment {
                speed_m_per_min: Some(30.0),
                on_scooter: true,
            },
        ]
    );
}

/// The flag on its own, with the speeds held equal: ANDing it was the reach-EXTENDING
/// direction (range is a cap).
#[test]
fn a_merged_span_is_scootered_when_either_half_was() {
    let merged = merge_segments_for_surviving_waypoints(
        vec![
            PlanSegment {
                speed_m_per_min: Some(55.0),
                on_scooter: true,
            },
            PlanSegment {
                speed_m_per_min: Some(55.0),
                on_scooter: false,
            },
        ],
        &[false],
        10.0,
    );
    assert_eq!(
        merged,
        vec![PlanSegment {
            speed_m_per_min: Some(55.0),
            on_scooter: true,
        }]
    );
}

/// The merge and the engine must agree on which stored speeds are REAL: a denormal from a
/// hand-edited `.plnx` must not win the "slowest span" prize.
#[test]
fn a_speed_the_engine_will_not_honour_never_wins_the_merge() {
    let merged = merge_segments_for_surviving_waypoints(
        vec![
            PlanSegment {
                speed_m_per_min: Some(1e-320),
                on_scooter: false,
            },
            PlanSegment {
                speed_m_per_min: Some(3.0),
                on_scooter: false,
            },
        ],
        &[false],
        10.0,
    );
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].speed_m_per_min, Some(3.0));
}

#[test]
fn an_over_long_segment_list_is_folded_into_the_closing_span_not_truncated() {
    let dir = TempDir::new().unwrap();
    let (project, line) = one_line(3);
    let state = saved_state(&dir, project);
    let mut long_list = vec![inherited_segment(), inherited_segment()];
    long_list.extend(std::iter::repeat_n(
        PlanSegment {
            speed_m_per_min: Some(5.0),
            on_scooter: false,
        },
        MAX_SEGMENTS + 24,
    ));
    long_list.push(PlanSegment {
        speed_m_per_min: Some(3.0),
        on_scooter: true,
    });
    let folded = PlanSegment {
        speed_m_per_min: Some(3.0),
        on_scooter: true,
    };

    // Save-side: one way point, so two spans.
    let mut snapshot = snapshot_with_route_points(line);
    snapshot.segments = long_list.clone();
    let persisted = state.to_persisted(&snapshot).unwrap();
    assert_eq!(persisted.segments.len(), 2);
    assert_eq!(persisted.segments[1], folded);

    // Load-side, which is where a doctored file actually enters.
    let mut doctored = persisted;
    doctored.segments = long_list;
    let (resolved, _anchors, _stale) = state.resolve_persisted(doctored).unwrap();
    assert_eq!(resolved.waypoints.len(), 1);
    assert_eq!(resolved.segments.len(), 2);
    assert_eq!(resolved.segments[1], folded);
}

#[test]
fn a_plan_saved_before_segments_existed_loads_one_segment_per_span() {
    let (project, line) = one_line(6);
    let a = |i| anchor(&project, slot(line, i));
    let mut persisted = persisted_with_waypoints(vec![a(1), a(3), a(5)]);
    persisted.origin = Some(a(0));
    persisted.endpoint = Some(a(6));
    let state = state_with(project);
    let (resolved, _anchors, stale) = state.resolve_persisted(persisted).unwrap();
    assert_eq!(stale, 0);
    assert_eq!(resolved.waypoints.len(), 3);
    assert_eq!(resolved.segments.len(), 4);
    assert!(resolved
        .segments
        .iter()
        .all(|s| s.speed_m_per_min.is_none() && !s.on_scooter));
}

#[test]
fn a_short_segment_list_is_padded_rather_than_left_misaligned() {
    let (project, line) = one_line(6);
    let a = |i| anchor(&project, slot(line, i));
    let mut persisted = persisted_with_waypoints(vec![a(1), a(3), a(5)]);
    persisted.segments = vec![PlanSegment {
        speed_m_per_min: Some(42.0),
        on_scooter: true,
    }];
    let state = state_with(project);
    let (resolved, _anchors, _stale) = state.resolve_persisted(persisted).unwrap();
    assert_eq!(resolved.segments.len(), 4);
    assert_eq!(resolved.segments[0].speed_m_per_min, Some(42.0));
    assert!(resolved.segments[0].on_scooter);
    assert!(resolved.segments[3].speed_m_per_min.is_none());
}

// ----- the gas engine behind a loaded plan ----------------------------------

/// A loaded plan is "set the gas inputs and recompute": its refs go straight into
/// `AppState::gas_reach_field` (the survey's gas engine, `compute_gas_reach_field`'s door),
/// which honours the plan's `include_reference_legs` switch: a station reached only across a
/// Reference tie is out of reach unless the plan opts in (#27).
#[test]
fn a_loaded_plan_computes_its_reach_field_and_honours_the_reference_leg_switch() {
    let dir = TempDir::new().unwrap();
    let mut project = Project::new("Gas", None);
    let mut shots = turning(3);
    shots[1].kind = ShotKind::Reference;
    let line = free_line(&mut project, shots);
    let state = saved_state(&dir, project);
    let mut snapshot = empty_snapshot();
    snapshot.origin = Some(slot(line, 0));
    snapshot.diver = Diver::new(20.0, None).unwrap();
    snapshot.cylinders = vec![Cylinder::new(
        1000.0,
        300.0,
        300.0,
        TankMaterial::Steel,
        CylRole::BackGas,
        None,
    )
    .unwrap()];
    let saved = state
        .save_dive_plan(None, "Gas".to_string(), snapshot)
        .unwrap();
    let plan = state.load_dive_plan(saved.id).unwrap();
    let s = &plan.snapshot;
    let field = |config: &GasConfig| {
        state
            .gas_reach_field(
                s.origin.as_ref(),
                s.endpoint.as_ref(),
                &s.waypoints,
                &s.segments,
                &s.diver,
                &s.cylinders,
                config,
                &s.stage_drop_overrides,
            )
            .expect("a project is open")
    };
    let reachable = |f: &GasReachField, i: u32| {
        f.station_refs
            .iter()
            .position(|r| *r == slot(line, i))
            .map(|k| f.reachable[k])
    };
    assert!(!s.gas_config.include_reference_legs);
    let excluded = field(&s.gas_config);
    assert_eq!(reachable(&excluded, 1), Some(true));
    assert_eq!(
        reachable(&excluded, 2),
        Some(false),
        "beyond a Reference tie"
    );
    let included = field(&GasConfig {
        include_reference_legs: true,
        ..s.gas_config.clone()
    });
    assert_eq!(reachable(&included, 2), Some(true));
    assert_eq!(reachable(&included, 3), Some(true));
}

// ----- the IPC pair (#310) --------------------------------------------------

#[test]
fn plan_anchor_round_trip_is_identity_on_an_untouched_project() {
    let (project, line) = one_line(3);
    let state = state_with(project);
    let refs: Vec<_> = (0..=3).map(|i| slot(line, i)).collect();
    let anchors = state.plan_anchors_for_refs(refs.clone()).unwrap();
    assert!(anchors.iter().all(Option::is_some));
    let back = state
        .plan_refs_for_anchors(anchors.into_iter().flatten().collect())
        .unwrap();
    assert_eq!(back, refs.into_iter().map(Some).collect::<Vec<_>>());
}

/// THE #310 guarantee at the command boundary: a pin the frontend holds follows its
/// station across a survey edit. The `assert_ne` pins that echoing the input would fail.
#[test]
fn an_anchored_pin_follows_its_station_across_an_upstream_shot_delete() {
    let (mut project, line) = one_line(3);
    let pinned = slot(line, 2);
    let state = state_with(project.clone());
    let anchor = state.plan_anchors_for_refs(vec![pinned]).unwrap()[0]
        .clone()
        .expect("station 2 anchors");
    let first = shot_id(&project, line, 0);
    project.delete_shot(line, first).unwrap();
    state.set_project_for_tests(project);
    let back = state.plan_refs_for_anchors(vec![anchor]).unwrap();
    assert_eq!(back, vec![Some(slot(line, 1))]);
    assert_ne!(back[0], Some(pinned));
}

#[test]
fn an_unanchorable_ref_is_none_without_failing_the_batch() {
    let (project, line) = one_line(3);
    let state = state_with(project);
    let anchors = state
        .plan_anchors_for_refs(vec![slot(line, 1), slot(line + 99, 0), slot(line, 9)])
        .unwrap();
    assert!(anchors[0].is_some());
    assert!(anchors[1].is_none(), "no such line");
    assert!(anchors[2].is_none(), "no such station in that line");
}

/// The anchors handed out with a loaded plan are index-aligned with the RESOLVED lists, and
/// place again exactly on the refs the snapshot carries.
#[test]
fn a_loaded_plan_carries_the_anchors_of_its_stations() {
    let dir = TempDir::new().unwrap();
    let (project, line) = one_line(6);
    let state = saved_state(&dir, project);
    let snapshot = DivePlanSnapshot {
        origin: Some(slot(line, 0)),
        endpoint: Some(slot(line, 6)),
        waypoints: vec![slot(line, 1), slot(line, 3)],
        diver: default_diver(),
        cylinders: Vec::new(),
        gas_config: GasConfig::default(),
        stage_drop_overrides: vec![None, Some(slot(line, 5))],
        marked_points: vec![MarkedPoint {
            station: slot(line, 4),
            label: None,
        }],
        segments: Vec::new(),
    };
    let saved = state
        .save_dive_plan(None, "Plan".to_string(), snapshot)
        .unwrap();
    let plan = state.load_dive_plan(saved.id).unwrap();
    assert_eq!(plan.stale_ref_count, 0);
    assert!(plan.anchors.origin.is_some() && plan.anchors.endpoint.is_some());
    assert_eq!(plan.anchors.waypoints.len(), plan.snapshot.waypoints.len());
    assert_eq!(
        plan.anchors.marked_points.len(),
        plan.snapshot.marked_points.len()
    );
    assert_eq!(
        plan.anchors.stage_drop_overrides.len(),
        plan.snapshot.stage_drop_overrides.len()
    );
    assert!(plan.anchors.stage_drop_overrides[0].is_none());
    assert!(plan.anchors.stage_drop_overrides[1].is_some());
    let waypoint_anchors: Vec<_> = plan.anchors.waypoints.iter().flatten().cloned().collect();
    assert_eq!(
        state.plan_refs_for_anchors(waypoint_anchors).unwrap(),
        plan.snapshot
            .waypoints
            .iter()
            .copied()
            .map(Some)
            .collect::<Vec<_>>()
    );
}

/// A dropped way point leaves BOTH lists together.
#[test]
fn a_dropped_waypoint_leaves_the_anchor_list_aligned() {
    let (mut project, line) = one_line(6);
    let a = |p: &Project, i| anchor(p, slot(line, i));
    let persisted = persisted_with_waypoints(vec![a(&project, 1), a(&project, 3), a(&project, 5)]);
    strand_station_3(&mut project, line);
    let state = state_with(project);
    let (resolved, anchors, stale) = state.resolve_persisted(persisted).unwrap();
    assert_eq!(stale, 1);
    assert_eq!(resolved.waypoints.len(), 2);
    assert_eq!(anchors.waypoints.len(), 2);
    let placed = state
        .plan_refs_for_anchors(anchors.waypoints.into_iter().flatten().collect())
        .unwrap();
    assert_eq!(
        placed,
        resolved
            .waypoints
            .iter()
            .copied()
            .map(Some)
            .collect::<Vec<_>>()
    );
}

/// What a `u64` becomes after a trip through JavaScript: a double, written back as the
/// shortest decimal that identifies it.
fn through_javascript(bits: u64) -> u64 {
    let as_double = bits as f64;
    format!("{as_double}").parse::<u64>().unwrap_or(bits)
}

/// `a` as the frontend hands it back: `terminal_shot_length_bits` mangled in its low bits.
fn mangled_by_javascript(a: &StoredAnchor) -> StoredAnchor {
    let mut value = serde_json::to_value(a).unwrap();
    let field = value
        .get_mut("terminal_shot_length_bits")
        .expect("a terminal anchor records its shot's length");
    let original = field.as_u64().expect("stored as an integer");
    let mangled = through_javascript(original);
    assert_ne!(mangled, original, "JavaScript grew a 64-bit integer?");
    *field = serde_json::Value::from(mangled);
    serde_json::from_value(value).unwrap()
}

/// An anchor handed to the frontend and straight back must still place after the line is
/// extended past it (the length is compared within a tolerance, never bit for bit); and the
/// guard still catches the split it exists for, on the 0.6.0 form that relies on it.
#[test]
fn an_anchor_survives_the_round_trip_through_javascript() {
    let (project, line) = one_line(2);
    let state = state_with(project.clone());
    let entrance = state.plan_anchors_for_refs(vec![slot(line, 0)]).unwrap()[0]
        .clone()
        .expect("the entrance anchors");
    let returned = mangled_by_javascript(&entrance);
    let returned_old = mangled_by_javascript(&without_station(&entrance));
    // The station id is a u32: JavaScript holds it exactly.
    assert_eq!(pair(&returned).station, pair(&entrance).station);

    let mut extended = project.clone();
    extended.prepend_shot(line, shot(200.0, 4.0)).unwrap();
    state.set_project_for_tests(extended);
    assert_eq!(
        state
            .plan_refs_for_anchors(vec![returned.clone(), returned_old.clone()])
            .unwrap(),
        vec![Some(slot(line, 1)), Some(slot(line, 1))],
        "a pin must not go stale merely because it was held by the frontend for a moment"
    );

    let mut split = project;
    let first = shot_id(&split, line, 0);
    split
        .split_shot_at_distance(line, first, 0.5, None)
        .unwrap();
    state.set_project_for_tests(split);
    assert_eq!(
        state
            .plan_refs_for_anchors(vec![returned, returned_old])
            .unwrap(),
        vec![Some(slot(line, 0)), None],
        "the station is still there; the 0.6.0 form cannot name it and must not guess"
    );
}

#[test]
fn plan_anchor_commands_refuse_when_no_project_is_open() {
    let state = AppState::new().unwrap();
    assert!(state.plan_anchors_for_refs(Vec::new()).is_err());
    assert!(state.plan_refs_for_anchors(Vec::new()).is_err());
}

/// Both anchor commands are bounded, like every other list a plan can hold; one past the
/// cap is refused outright rather than answered short.
#[test]
fn the_anchor_commands_refuse_an_over_long_batch() {
    let (project, line) = one_line(3);
    let pinned = anchor(&project, slot(line, 2));
    let state = state_with(project);
    let station = slot(line, 2);
    assert_eq!(
        state
            .plan_anchors_for_refs(vec![station; MAX_PLAN_ANCHOR_BATCH])
            .unwrap()
            .len(),
        MAX_PLAN_ANCHOR_BATCH
    );
    assert_eq!(
        state
            .plan_refs_for_anchors(vec![pinned.clone(); MAX_PLAN_ANCHOR_BATCH])
            .unwrap()
            .len(),
        MAX_PLAN_ANCHOR_BATCH
    );
    let err = state
        .plan_anchors_for_refs(vec![station; MAX_PLAN_ANCHOR_BATCH + 1])
        .unwrap_err();
    assert!(err.contains("Too many plan anchors"), "got: {err}");
    let err = state
        .plan_refs_for_anchors(vec![pinned; MAX_PLAN_ANCHOR_BATCH + 1])
        .unwrap_err();
    assert!(err.contains("Too many plan anchors"), "got: {err}");
}

// ----- a project migrated from 0.6.0 ------------------------------------------

/// A project 0.6.0 wrote, built with the old model and written by its SQLite writer (both
/// still in the tree, the first save upgrades such a file), opened by this build: the
/// migration carries 0.6.0's record parity for the session, 0.6.0's pins read against it,
/// and the upgrade rewrites them before the parity is gone.
mod legacy {
    use std::path::{Path, PathBuf};

    use tempfile::TempDir;

    use super::super::{written_by_legacy, PersistedDivePlanSnapshot, PersistedMarkedPoint};
    use super::{
        combine_options, default_diver, project_of, shot, turning, xy, AppState, Command,
        GasConfig, LineId, PlanAnchor, PlnxStore, ShotData, StationRef, StoredAnchor,
    };
    use crate::models::disk_names::{from_disk_str, to_disk_string};
    use stalagmight_legacy::models as old;
    use stalagmight_legacy::LegacyProject as Legacy;

    /// A live value as the frozen 0.6.0 type of the same name (both
    /// serialize alike).
    fn frozen<T: serde::Serialize, U: serde::de::DeserializeOwned>(value: &T) -> U {
        serde_json::from_value(serde_json::to_value(value).unwrap()).unwrap()
    }

    fn legacy_line(p: &mut Legacy, shots: Vec<ShotData>) -> LineId {
        p.add_line(old::LineData {
            shots: shots.iter().map(frozen).collect(),
            ..old::LineData::default()
        })
        .id
    }

    /// The anchor 0.6.0 wrote for `at` (its `to_anchor`).
    fn legacy_anchor(p: &Legacy, at: StationRef) -> StoredAnchor {
        let line = p.get_line(at.line_id).unwrap();
        let i = at.station_index as usize;
        let before = i.checked_sub(1).and_then(|k| line.shots.get(k));
        let after = line.shots.get(i);
        let a = before.and_then(|s| s.uuid.clone());
        let b = after.and_then(|s| s.uuid.clone());
        let terminal_shot_length_bits = match (before, after) {
            (Some(shot), None) | (None, Some(shot)) => Some(shot.length.to_bits()),
            _ => None,
        };
        let parity = p.shot_record_parity(line, a.as_deref().or(b.as_deref()));
        let parity_b = b.as_deref().map(|b| p.shot_record_parity(line, Some(b)));
        StoredAnchor::Pair(PlanAnchor {
            line_id: at.line_id,
            a,
            b,
            after_a: true,
            parity,
            parity_b,
            terminal_shot_length_bits,
            station: None,
        })
    }

    fn legacy_xy(p: &Legacy, at: StationRef) -> [f64; 2] {
        let c = p
            .compute_station_raw_coords(old::StationRef::new(at.line_id, at.station_index))
            .unwrap();
        [c.x, c.y]
    }

    /// Migrated positions match 0.6.0's within its per-hop dust (plan 7.2.7).
    fn near(a: [f64; 2], b: [f64; 2]) -> bool {
        (a[0] - b[0]).hypot(a[1] - b[1]) < 1e-5
    }

    struct Written {
        path: PathBuf,
        k: LineId,
        created_at: String,
        /// Every station of K, pinned before K was reversed.
        before: Vec<(StoredAnchor, [f64; 2])>,
        /// ... and after.
        after: Vec<(StoredAnchor, [f64; 2])>,
    }

    /// K (3 shots) and O (2 shots, reversed) joined end to start and combined into K by
    /// 0.6.0, so O's shots carry counter parity in K; every station of K pinned; K
    /// reversed; every station pinned again; written as 0.6.0 wrote it.
    fn write_legacy(dir: &TempDir) -> Written {
        let mut p = Legacy::new("Legacy".to_string(), None);
        let k = legacy_line(&mut p, turning(3));
        let o = legacy_line(&mut p, vec![shot(250.0, 6.0), shot(210.0, 7.0)]);
        p.ensure_shot_uuids();
        assert!(p.reverse_line(o, false));
        p.merge_stations(old::StationRef::new(k, 3), old::StationRef::new(o, 0))
            .unwrap();
        p.combine_lines(k, o, &frozen(&combine_options())).unwrap();
        assert_eq!(p.get_line(k).unwrap().shots.len(), 5);
        assert!(
            !p.counter_parity_shots.is_empty(),
            "the fixture must carry counter parity"
        );
        let pins = |p: &Legacy| {
            (0..=5)
                .map(|i| {
                    let at = StationRef::new(k, i);
                    (legacy_anchor(p, at), legacy_xy(p, at))
                })
                .collect::<Vec<_>>()
        };
        let before = pins(&p);
        assert!(p.reverse_line(k, false));
        let after = pins(&p);
        let path = dir.path().join("cave.stalx");
        let bytes = stalagmight_legacy::write_v18(&p, &stalagmight_legacy::LegacyExtras::default())
            .unwrap();
        std::fs::write(&path, bytes).unwrap();
        Written {
            path,
            k,
            created_at: p.created_at.to_rfc3339(),
            before,
            after,
        }
    }

    fn open(path: &Path) -> AppState {
        let state = AppState::new().unwrap();
        let r = state.execute(Command::OpenProject {
            path: path.to_path_buf(),
        });
        assert!(r.success, "{:?}", r.error);
        state
    }

    /// The pins `pins` place on, through the IPC pair.
    fn placed(state: &AppState, pins: &[(StoredAnchor, [f64; 2])]) -> Vec<Option<StationRef>> {
        state
            .plan_refs_for_anchors(pins.iter().map(|(a, _)| a.clone()).collect())
            .unwrap()
    }

    /// 0.6.0's pins land on their stations in a migrated session: the record parity it
    /// carries (K reversed, O's shots against K's parity) flips exactly the one-neighbour
    /// pins 0.6.0 flipped.
    #[test]
    fn a_migrated_project_reads_0_6_0_pins_with_its_record_parity() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let w = write_legacy(&dir);
        let state = open(&w.path);
        let parity = state
            .with_file(|f| f.legacy_parity.clone())
            .expect("a migrated session carries 0.6.0's record parity");
        assert!(parity.reversed_lines.contains(&w.k));
        assert!(!parity.counter_parity_shots.is_empty());
        let project = project_of(&state);
        for (what, pins) in [("before the reverse", &w.before), ("after it", &w.after)] {
            for (i, (slot, (_, at))) in placed(&state, pins).iter().zip(pins).enumerate() {
                assert!(slot.is_some(), "{what}: pin {i} is stale");
                let slot = slot.unwrap();
                assert!(near(xy(&project, slot), *at), "{what}: pin {i} on {slot:?}");
            }
        }

        // Without it (a version 2 reopen of the upgraded file has none) a 0.6.0 pin's
        // saved side is read literally: right for the pins written after the reverse, one
        // station off for the line ends pinned before it. Why the upgrade rewrites them.
        state.with_file(|f| f.legacy_parity = None);
        for (i, (slot, (_, at))) in placed(&state, &w.after).iter().zip(&w.after).enumerate() {
            assert!(near(xy(&project, slot.unwrap()), *at), "after: pin {i}");
        }
        let off: Vec<usize> = placed(&state, &w.before)
            .iter()
            .zip(&w.before)
            .enumerate()
            .filter(|(_, (slot, (_, at)))| !near(xy(&project, slot.unwrap()), *at))
            .map(|(i, _)| i)
            .collect();
        assert_eq!(
            off,
            vec![0, 5],
            "only the one-neighbour pins need the parity"
        );
    }

    /// The upgrade rewrites a migrated project's 0.6.0 pins in the station-graph form while
    /// the parity is known, keeps each plan's `updated_at`, and the plan still lands after
    /// the project is saved as version 2 and reopened without any parity.
    #[test]
    fn the_upgrade_rewrites_0_6_0_pins_while_the_parity_is_known() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let w = write_legacy(&dir);
        let pin = |set: &[(StoredAnchor, [f64; 2])], i: usize| set[i].0.clone();
        let plan = PersistedDivePlanSnapshot {
            origin: Some(pin(&w.before, 0)),
            endpoint: Some(pin(&w.before, 5)),
            waypoints: vec![pin(&w.before, 2)],
            diver: default_diver(),
            cylinders: Vec::new(),
            gas_config: GasConfig::default(),
            stage_drop_overrides: vec![None, Some(pin(&w.after, 1))],
            marked_points: vec![PersistedMarkedPoint {
                station: pin(&w.after, 4),
                label: Some("photo".to_string()),
            }],
            segments: Vec::new(),
        };
        let expected = [
            w.before[0].1,
            w.before[5].1,
            w.before[2].1,
            w.after[1].1,
            w.after[4].1,
        ];
        let stamped = "2026-01-02T03:04:05+00:00";
        let plnx = dir.path().join("cave.plnx");
        let id = {
            let store = PlnxStore::open(&plnx).unwrap();
            store.ensure_identity(&w.created_at, "Legacy").unwrap();
            store
                .insert("Old plan", stamped, 2, &to_disk_string(&plan).unwrap())
                .unwrap()
                .id
        };
        let check = |state: &AppState, what: &str| {
            let loaded = state.load_dive_plan(id).unwrap();
            assert_eq!(loaded.stale_ref_count, 0, "{what}");
            assert_eq!(loaded.meta.updated_at, stamped, "{what}: not a user edit");
            let s = &loaded.snapshot;
            let got = [
                s.origin.unwrap(),
                s.endpoint.unwrap(),
                s.waypoints[0],
                s.stage_drop_overrides[1].unwrap(),
                s.marked_points[0].station,
            ];
            assert!(s.stage_drop_overrides[0].is_none());
            let project = project_of(state);
            for (i, (slot, at)) in got.iter().zip(expected).enumerate() {
                assert!(near(xy(&project, *slot), at), "{what}: pin {i} on {slot:?}");
            }
        };

        let state = open(&w.path);
        assert_eq!(
            project_of(&state).created_at.to_rfc3339(),
            w.created_at,
            "the migration keeps the creation instant to the nanosecond"
        );
        assert_eq!(
            state.list_dive_plans().unwrap().len(),
            1,
            "the migrated project owns 0.6.0's plan file"
        );
        check(&state, "migrated");

        assert_eq!(state.upgrade_dive_plan_anchors().unwrap(), 1);
        assert!(state.with_file(|f| f.legacy_parity.is_none()));
        assert_eq!(
            state.upgrade_dive_plan_anchors().unwrap(),
            0,
            "nothing left"
        );
        let row = PlnxStore::open(&plnx).unwrap().get(id).unwrap().unwrap();
        let upgraded: PersistedDivePlanSnapshot = from_disk_str(&row.snapshot_json).unwrap();
        assert!(upgraded.anchors().all(|a| !written_by_legacy(a)));
        assert_eq!(upgraded.marked_points[0].label.as_deref(), Some("photo"));
        check(&state, "upgraded");

        let saved = state.execute(Command::SaveProject { path: None });
        assert!(saved.success, "{:?}", saved.error);
        let reopened = open(&w.path);
        assert!(reopened.with_file(|f| f.legacy_parity.is_none()));
        assert_eq!(reopened.list_dive_plans().unwrap().len(), 1);
        check(&reopened, "reopened as version 2");
    }

    /// The save that upgrades a migrated project runs the anchor upgrade itself
    /// (`save_with`): a 0.6.0 one-neighbour pin on a line reversed after the
    /// plan was saved still lands on its station once the version 2 file is
    /// reopened without any record parity.
    #[test]
    fn the_upgrading_save_rewrites_0_6_0_pins() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let w = write_legacy(&dir);
        let plan = PersistedDivePlanSnapshot {
            origin: Some(w.before[0].0.clone()),
            endpoint: Some(w.before[5].0.clone()),
            waypoints: Vec::new(),
            diver: default_diver(),
            cylinders: Vec::new(),
            gas_config: GasConfig::default(),
            stage_drop_overrides: Vec::new(),
            marked_points: Vec::new(),
            segments: Vec::new(),
        };
        let plnx = dir.path().join("cave.plnx");
        let id = {
            let store = PlnxStore::open(&plnx).unwrap();
            store.ensure_identity(&w.created_at, "Legacy").unwrap();
            store
                .insert(
                    "Old plan",
                    "2026-01-02T03:04:05+00:00",
                    2,
                    &to_disk_string(&plan).unwrap(),
                )
                .unwrap()
                .id
        };
        let state = open(&w.path);
        let saved = state.execute(Command::SaveProject { path: None });
        assert!(saved.success, "{:?}", saved.error);
        assert!(
            state.with_file(|f| f.legacy_parity.is_none()),
            "the upgrade ran and dropped the parity"
        );
        let row = PlnxStore::open(&plnx).unwrap().get(id).unwrap().unwrap();
        let upgraded: PersistedDivePlanSnapshot = from_disk_str(&row.snapshot_json).unwrap();
        assert!(upgraded.anchors().all(|a| !written_by_legacy(a)));

        let reopened = open(&w.path);
        let loaded = reopened.load_dive_plan(id).unwrap();
        assert_eq!(loaded.stale_ref_count, 0);
        let project = project_of(&reopened);
        let s = &loaded.snapshot;
        assert!(
            near(xy(&project, s.origin.unwrap()), w.before[0].1),
            "origin"
        );
        assert!(
            near(xy(&project, s.endpoint.unwrap()), w.before[5].1),
            "endpoint"
        );
    }

    /// A plan pinned on K's two ends before K was reversed (the one-neighbour
    /// pins only the record parity places), stored beside `w`'s file.
    fn plan_on_line_ends(w: &Written, dir: &TempDir) -> (PathBuf, i64) {
        let plan = PersistedDivePlanSnapshot {
            origin: Some(w.before[0].0.clone()),
            endpoint: Some(w.before[5].0.clone()),
            waypoints: Vec::new(),
            diver: default_diver(),
            cylinders: Vec::new(),
            gas_config: GasConfig::default(),
            stage_drop_overrides: Vec::new(),
            marked_points: Vec::new(),
            segments: Vec::new(),
        };
        let plnx = dir.path().join("cave.plnx");
        let store = PlnxStore::open(&plnx).unwrap();
        store.ensure_identity(&w.created_at, "Legacy").unwrap();
        let id = store
            .insert(
                "Old plan",
                "2026-01-02T03:04:05+00:00",
                2,
                &to_disk_string(&plan).unwrap(),
            )
            .unwrap()
            .id;
        (plnx, id)
    }

    #[test]
    fn save_as_gives_the_copy_its_own_upgraded_plans_and_rolls_back_on_failure() {
        crate::app_dirs::init_for_test();
        for detached in [false, true] {
            let dir = TempDir::new().unwrap();
            let w = write_legacy(&dir);
            let (source, id) = plan_on_line_ends(&w, &dir);
            let original = std::fs::read(&source).unwrap();
            let state = open(&w.path);
            if detached {
                state.set_speleo_link_for_tests(Some(
                    &super::super::super::stalx_fixtures::fixture_link(
                        "https://example.org",
                        false,
                    ),
                ));
            }
            let target = dir.path().join("copy.stalx");
            let plans = target.with_extension("plnx");
            let obstacle = crate::persistence::stalx_v2::temp_path(&target);
            std::fs::create_dir(&obstacle).unwrap();
            assert!(!state.save_project(Some(target.clone())).success);
            assert!(!plans.exists());
            std::fs::remove_dir(obstacle).unwrap();
            let result = state.save_project(Some(target.clone()));
            assert!(result.success, "{:?}", result.error);
            let copy = open(&target);
            let project = project_of(&copy);
            let owner = PlnxStore::probe_owner(&plans).unwrap().unwrap();
            assert!(owner.project_id.is_some());
            assert_eq!(owner.project_id, project.id);
            let loaded = copy.load_dive_plan(id).unwrap();
            assert!(near(
                xy(&project, loaded.snapshot.origin.unwrap()),
                w.before[0].1
            ));
            assert_eq!(std::fs::read(&source).unwrap(), original);
        }
    }

    #[test]
    fn a_legacy_download_and_project_deletion_preserve_line_end_pins() {
        use crate::core::state::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
        use crate::core::state::stalx_fixtures::fixture_link;
        crate::app_dirs::init_for_test();
        for deleting in [false, true] {
            let dir = TempDir::new().unwrap();
            let w = write_legacy(&dir);
            let (plans, id) = plan_on_line_ends(&w, &dir);
            if deleting {
                let state = open(&w.path);
                assert!(state.delete_project(w.path.clone()).success);
            } else {
                let _cache =
                    super::super::super::speleodb_local_state::TestCacheRoot::set(dir.path());
                let state = AppState::new().unwrap();
                let link = fixture_link("https://example.org", false);
                let prepared = state
                    .prepare_download(
                        &w.path,
                        link.clone(),
                        InheritedUndo::Drop,
                        &crate::persistence::stalx_v2::DecodeOptions::default(),
                    )
                    .unwrap();
                std::fs::remove_file(&w.path).unwrap();
                state
                    .replace_cache_for_session(
                        prepared,
                        &w.path,
                        &link.project_id,
                        LocalEditsPolicy::Protect,
                        state.speleodb_session_generation(),
                    )
                    .unwrap();
            }
            let row = PlnxStore::open_read_only(&plans)
                .unwrap()
                .get(id)
                .unwrap()
                .unwrap();
            let upgraded: PersistedDivePlanSnapshot = from_disk_str(&row.snapshot_json).unwrap();
            assert!(upgraded.anchors().all(|a| !written_by_legacy(a)));
        }
    }

    #[test]
    fn legacy_pins_survive_failure_on_either_side_of_the_plan_commit() {
        crate::app_dirs::init_for_test();
        for expire in [true, false] {
            let dir = TempDir::new().unwrap();
            let w = write_legacy(&dir);
            let original = std::fs::read(&w.path).unwrap();
            let (plnx, id) = plan_on_line_ends(&w, &dir);
            let original_plans = std::fs::read(&plnx).unwrap();
            let state = open(&w.path);
            let obstacle = crate::persistence::stalx_v2::temp_path(&w.path);
            if expire {
                crate::persistence::plnx::EXPIRE_UPGRADE_AT_COMMIT.set(true);
            } else {
                std::fs::create_dir(&obstacle).unwrap();
            }
            let saved = state.execute(Command::SaveProject { path: None });
            assert!(!saved.success);
            if expire {
                let message = saved.error.unwrap();
                assert!(
                    message.contains("Upgrading dive plans took too long"),
                    "{message}"
                );
                assert!(message.contains("survey edits were not saved"), "{message}");
                assert!(message.contains("cave.plnx") && message.contains("retry Save"));
                assert!(!message.contains("Your survey is not affected"));
            } else {
                std::fs::remove_dir(&obstacle).unwrap();
            }
            assert!(state.with_file(|f| f.legacy_parity.is_some()));
            assert_eq!(std::fs::read(&w.path).unwrap(), original);
            assert_eq!(std::fs::read(&plnx).unwrap(), original_plans);
            let row = PlnxStore::open(&plnx).unwrap().get(id).unwrap().unwrap();
            let snapshot: PersistedDivePlanSnapshot = from_disk_str(&row.snapshot_json).unwrap();
            assert!(snapshot.anchors().all(written_by_legacy));
            let reopened = open(&w.path);
            let loaded = reopened.load_dive_plan(id).unwrap();
            assert_eq!(loaded.stale_ref_count, 0);
            let project = project_of(&reopened);
            assert!(near(
                xy(&project, loaded.snapshot.origin.unwrap()),
                w.before[0].1
            ));
            assert!(near(
                xy(&project, loaded.snapshot.endpoint.unwrap()),
                w.before[5].1
            ));
            let retry = reopened.execute(Command::SaveProject { path: None });
            assert!(retry.success, "{:?}", retry.error);
            assert_line_end_pins_land(&w, &plnx, id);
        }
    }

    #[test]
    fn a_failed_survey_write_keeps_the_legacy_line_start_on_the_original_station() {
        crate::app_dirs::init_for_test();
        for legacy in [true, false] {
            let dir = TempDir::new().unwrap();
            let path = dir.path().join("ab.stalx");
            let mut p = Legacy::new("AB".into(), None);
            let line = legacy_line(&mut p, turning(1));
            p.ensure_shot_uuids();
            let bytes =
                stalagmight_legacy::write_v18(&p, &stalagmight_legacy::LegacyExtras::default())
                    .unwrap();
            std::fs::write(&path, bytes).unwrap();
            let state = open(&path);
            if !legacy {
                // A migrated download may carry parity beside an existing v2 file.
                let parity = state.with_file(|file| file.legacy_parity.clone());
                assert!(state.execute(Command::SaveProject { path: None }).success);
                state.with_file(|file| file.legacy_parity = parity);
            }
            let plnx = path.with_extension("plnx");
            let id = {
                let store = PlnxStore::open(&plnx).unwrap();
                store
                    .ensure_identity(&p.created_at.to_rfc3339(), "AB")
                    .unwrap();
                let pin = super::key(line, super::StationAnchor::LineStart);
                let json = to_disk_string(&serde_json::json!({"origin": pin})).unwrap();
                store.insert("A", "now", 1, &json).unwrap().id
            };
            let original = std::fs::read(&path).unwrap();
            let plans = std::fs::read(&plnx).unwrap();
            let a = project_of(&state).line(line).unwrap().start;
            let edit = state.execute(Command::ReverseLine {
                line_id: line,
                swap_left_right: false,
            });
            assert!(edit.success, "{:?}", edit.error);
            assert_ne!(project_of(&state).line(line).unwrap().start, a);
            let obstacle = crate::persistence::stalx_v2::temp_path(&path);
            std::fs::create_dir(&obstacle).unwrap();
            let saved = state.execute(Command::SaveProject { path: None });
            assert!(!saved.success);
            std::fs::remove_dir(&obstacle).unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), original);
            assert_eq!(std::fs::read(&plnx).unwrap(), plans);
            let reopened = open(&path);
            assert_eq!(project_of(&reopened).line(line).unwrap().start, a);
            let loaded = reopened.load_dive_plan(id).unwrap();
            assert_eq!(loaded.snapshot.origin, Some(StationRef::new(line, 0)));

            // Now perform a successful Save As of the reversed in-session survey:
            // the legacy LineStart pin must stay on physical station A (now at index 1).
            let save_as_path = dir.path().join("ab-save-as.stalx");
            let saved_as = state.execute(Command::SaveProject {
                path: Some(save_as_path.clone()),
            });
            assert!(saved_as.success, "{:?}", saved_as.error);
            let reopened_as = open(&save_as_path);
            let proj_as = project_of(&reopened_as);
            assert_ne!(proj_as.line(line).unwrap().start, a);
            let loaded_as = reopened_as.load_dive_plan(id).unwrap();
            assert_eq!(loaded_as.stale_ref_count, 0);
            assert_eq!(
                loaded_as.snapshot.origin,
                Some(StationRef::new(line, 1)),
                "reversed line must keep legacy LineStart pin on original physical station A"
            );
            assert_eq!(
                proj_as.station_at(loaded_as.snapshot.origin.unwrap()),
                Some(a)
            );
        }
    }

    #[test]
    fn converting_saves_never_adopt_unstamped_populated_plan_files() {
        crate::app_dirs::init_for_test();
        for save_as in [true, false] {
            let dir = TempDir::new().unwrap();
            let w = write_legacy(&dir);
            let state = open(&w.path);
            let target = save_as.then(|| dir.path().join("new.stalx"));
            let plnx = target.as_ref().unwrap_or(&w.path).with_extension("plnx");
            let store = PlnxStore::open(&plnx).unwrap();
            let json = to_disk_string(&serde_json::json!({"origin": w.before[0].0})).unwrap();
            store.insert("Unstamped", "now", 2, &json).unwrap();
            drop(store);
            let before = std::fs::read(&plnx).unwrap();
            let saved = state.execute(Command::SaveProject { path: target });
            assert!(saved.success, "{:?}", saved.error);
            let preserved = if save_as {
                assert!(!plnx.exists());
                plnx.with_extension("plnx.backup")
            } else {
                plnx.clone()
            };
            assert_eq!(std::fs::read(&preserved).unwrap(), before);
            assert!(PlnxStore::probe_stored_project_created_at(&preserved)
                .unwrap()
                .is_none());
        }
    }

    #[test]
    fn saving_a_copy_preserves_the_destinations_plans_in_a_backup() {
        crate::app_dirs::init_for_test();
        for (over_legacy, detached) in [(true, true), (false, true), (false, false)] {
            let dir = TempDir::new().unwrap();
            let w = write_legacy(&dir);
            let state = open(&w.path);
            if detached {
                let link =
                    super::super::super::stalx_fixtures::fixture_link("https://example.org", false);
                state.with_file(|file| file.set_speleo_link(Some(&link)));
            }
            let target = dir.path().join("copy.stalx");
            if over_legacy {
                std::fs::copy(&w.path, &target).unwrap();
            }
            let (plans, _) = plan_on_line_ends(&w, &dir);
            let sibling = target.with_extension("plnx");
            std::fs::rename(plans, &sibling).unwrap();
            let before = std::fs::read(&sibling).unwrap();
            let saved = state.execute(Command::SaveProject { path: Some(target) });
            assert!(
                saved.success && saved.unlinked_copy_path.is_some() == detached,
                "{:?}",
                saved.error
            );
            assert!(!sibling.exists());
            assert_eq!(
                std::fs::read(sibling.with_extension("plnx.backup")).unwrap(),
                before
            );
            assert!(saved.warnings[0].message.contains("backed up"));
        }
    }

    #[test]
    fn failed_trash_restores_legacy_plan_bytes() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let w = write_legacy(&dir);
        let (plans, _) = plan_on_line_ends(&w, &dir);
        let before = std::fs::read(&plans).unwrap();
        let state = open(&w.path);
        crate::core::state::recent_projects::FAIL_TRASH.set(true);
        assert!(!state.delete_project(w.path.clone()).success);
        assert!(w.path.exists());
        assert_eq!(std::fs::read(plans).unwrap(), before);
    }

    #[test]
    fn save_as_reports_an_unreadable_plan_file_without_blocking_the_survey() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let w = write_legacy(&dir);
        let plans = w.path.with_extension("plnx");
        std::fs::write(&plans, b"damaged").unwrap();
        let state = open(&w.path);
        let target = dir.path().join("copy.stalx");
        let result = state.save_project(Some(target.clone()));
        assert!(result.success, "{:?}", result.error);
        assert!(result.warnings[0].message.contains("could not be copied"));
        assert_eq!(std::fs::read(plans).unwrap(), b"damaged");
        assert!(open(&target).list_dive_plans().unwrap().is_empty());
    }

    #[test]
    fn repeated_save_as_replaces_owned_plans_only_after_a_successful_save() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let mut w = write_legacy(&dir);
        let (_, id) = plan_on_line_ends(&w, &dir);
        let target = dir.path().join("other.stalx");
        let plans = target.with_extension("plnx");
        let backup = target.with_extension("plnx.backup");
        let first = open(&w.path);
        assert!(first.save_project(Some(target.clone())).success);
        first
            .save_dive_plan(None, "Only in B".into(), super::empty_snapshot())
            .unwrap();
        let original = std::fs::read(&plans).unwrap();
        let second = open(&w.path);
        let obstacle = crate::persistence::stalx_v2::temp_path(&target);
        std::fs::create_dir(&obstacle).unwrap();
        assert!(!second.save_project(Some(target.clone())).success);
        assert_eq!(std::fs::read(&plans).unwrap(), original);
        assert!(!backup.exists());
        std::fs::remove_dir(obstacle).unwrap();
        let result = second.save_project(Some(target.clone()));
        assert!(result.success, "{:?}", result.error);
        assert!(result.warnings[0].message.contains("other.plnx.backup"));
        assert_eq!(std::fs::read(backup).unwrap(), original);
        assert_eq!(second.list_dive_plans().unwrap().len(), 1);
        second
            .save_dive_plan(None, "New plan".into(), super::empty_snapshot())
            .unwrap();
        w.path = target;
        assert_line_end_pins_land(&w, &plans, id);
    }

    #[test]
    fn replacing_a_closed_legacy_cache_retains_pins_and_updates_renamed_owners() {
        use crate::core::state::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
        use crate::core::state::stalx_fixtures::{
            fixture_link, write_legacy_link_only, write_v2_project,
        };
        use crate::persistence::plnx::PlanOwner;
        crate::app_dirs::init_for_test();
        for rename in [false, true] {
            let dir = TempDir::new().unwrap();
            let _cache = super::super::super::speleodb_local_state::TestCacheRoot::set(dir.path());
            let w = write_legacy(&dir);
            let (plans, id) = plan_on_line_ends(&w, &dir);
            let outgoing = project_of(&open(&w.path));
            let source = dir.path().join("download.stalx");
            let link = fixture_link("https://example.org", false);
            if rename {
                PlnxStore::open(&plans)
                    .unwrap()
                    .bind_owner(&PlanOwner::of(&outgoing), "Legacy")
                    .unwrap();
                std::fs::copy(&w.path, &source).unwrap();
                rusqlite::Connection::open(&source)
                    .unwrap()
                    .execute("UPDATE project SET name='Renamed'", [])
                    .unwrap();
            } else {
                write_v2_project(&source, &outgoing, Some(&link));
            }
            write_legacy_link_only(&w.path, &link);
            let state = AppState::new().unwrap();
            let install = || {
                let prepared = state
                    .prepare_download(
                        &source,
                        link.clone(),
                        InheritedUndo::Drop,
                        &crate::persistence::stalx_v2::DecodeOptions::default(),
                    )
                    .unwrap();
                assert_eq!(prepared.project.id != outgoing.id, rename);
                state.replace_cache_for_session(
                    prepared,
                    &w.path,
                    &link.project_id,
                    LocalEditsPolicy::Discard,
                    state.speleodb_session_generation(),
                )
            };
            let original = std::fs::read(&plans).unwrap();
            let original_cache = std::fs::read(&w.path).unwrap();
            crate::persistence::plnx::EXPIRE_UPGRADE_AT_COMMIT.set(true);
            assert!(
                install().is_err(),
                "owned .plnx upgrade failure must abort cache replacement"
            );
            assert!(!crate::persistence::plnx::EXPIRE_UPGRADE_AT_COMMIT.take());
            assert_eq!(
                std::fs::read(&w.path).unwrap(),
                original_cache,
                "original legacy cache must survive when owned .plnx upgrade fails"
            );
            assert_eq!(std::fs::read(&plans).unwrap(), original);
            let surviving = open(&w.path);
            let loaded_before = surviving.load_dive_plan(id).unwrap();
            assert_eq!(loaded_before.stale_ref_count, 0);
            let surviving_proj = project_of(&surviving);
            assert!(near(
                xy(&surviving_proj, loaded_before.snapshot.origin.unwrap()),
                w.before[0].1
            ));
            assert!(near(
                xy(&surviving_proj, loaded_before.snapshot.endpoint.unwrap()),
                w.before[5].1
            ));
            drop(surviving);

            let obstacle = crate::persistence::stalx_v2::temp_path(&w.path);
            std::fs::create_dir(&obstacle).unwrap();
            assert!(install().is_err());
            assert_eq!(std::fs::read(&plans).unwrap(), original);
            std::fs::remove_dir(obstacle).unwrap();
            install().unwrap();
            let reopened = open(&w.path);
            assert_eq!(reopened.list_dive_plans().unwrap().len(), 1);
            assert_eq!(
                PlnxStore::probe_owner(&plans).unwrap().unwrap().project_id,
                project_of(&reopened).id
            );
            assert_line_end_pins_land(&w, &plans, id);
        }
    }

    #[test]
    fn replacing_legacy_cache_with_upstream_shot_insertion_and_discarded_edits_resolves_against_incoming(
    ) {
        use crate::core::state::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
        use crate::core::state::stalx_fixtures::{
            fixture_link, write_legacy_link_only, write_v2_project,
        };
        crate::app_dirs::init_for_test();
        for incoming_is_legacy in [true, false] {
            let dir = TempDir::new().unwrap();
            let _cache = super::super::super::speleodb_local_state::TestCacheRoot::set(dir.path());
            let w = write_legacy(&dir);
            let (plans, id) = plan_on_line_ends(&w, &dir);
            let link = fixture_link("https://example.org", false);
            write_legacy_link_only(&w.path, &link);

            // Build incoming revision with a new shot inserted at the start of K,
            // shifting every migrated station id on K by +1.
            let source = dir.path().join("incoming.stalx");
            let mut incoming_legacy =
                stalagmight_legacy::open_path(&w.path, &stalagmight_legacy::OpenOptions::default())
                    .unwrap()
                    .project;
            let k_line = incoming_legacy.get_line_mut(w.k).unwrap();
            let mut prepended = k_line.shots[0].clone();
            prepended.id = 99;
            prepended.uuid = Some("99999999-9999-4999-8999-999999999999".to_string());
            prepended.length = 4.5;
            prepended.azimuth_in = 15.0;
            prepended.azimuth_out = 15.0;
            k_line.shots.insert(0, prepended);
            let expected_origin = legacy_xy(&incoming_legacy, StationRef::new(w.k, 6));
            let expected_endpoint = legacy_xy(&incoming_legacy, StationRef::new(w.k, 1));
            let incoming_legacy_bytes = stalagmight_legacy::write_v18(
                &incoming_legacy,
                &stalagmight_legacy::LegacyExtras::default(),
            )
            .unwrap();
            if incoming_is_legacy {
                std::fs::write(&source, &incoming_legacy_bytes).unwrap();
            } else {
                let migrated_in =
                    crate::persistence::migrate::migrate_bytes(&incoming_legacy_bytes).unwrap();
                write_v2_project(&source, &migrated_in.project, Some(&link));
            }

            // Open the outgoing legacy cache, save a second plan through the
            // current API (writing station-bearing anchors), and then make
            // destructive unsaved live edits (delete all shots) before
            // discarding it in favour of incoming.
            let state = open(&w.path);
            state.set_edit_enabled(true);
            let mut current_snap: crate::models::DivePlanSnapshot =
                serde_json::from_str("{}").unwrap();
            current_snap.origin = Some(StationRef::new(w.k, 5));
            current_snap.endpoint = Some(StationRef::new(w.k, 0));
            let current_id = state
                .save_dive_plan(None, "Current API plan".to_string(), current_snap)
                .unwrap()
                .id;
            let live_shot_ids: Vec<u32> = project_of(&state)
                .line(w.k)
                .unwrap()
                .shots
                .iter()
                .map(|s| s.id)
                .collect();
            for shot_id in live_shot_ids {
                assert!(
                    state
                        .execute(Command::DeleteShot {
                            line_id: w.k,
                            shot_id,
                        })
                        .success
                );
            }
            assert!(project_of(&state).line(w.k).unwrap().shots.is_empty());

            let prepared = state
                .prepare_download(
                    &source,
                    link.clone(),
                    InheritedUndo::Drop,
                    &crate::persistence::stalx_v2::DecodeOptions::default(),
                )
                .unwrap();
            state
                .replace_cache_for_session(
                    prepared,
                    &w.path,
                    &link.project_id,
                    LocalEditsPolicy::Discard,
                    state.speleodb_session_generation(),
                )
                .unwrap();

            let reopened = open(&w.path);
            let proj = project_of(&reopened);
            for (label, plan_id) in [("legacy", id), ("current-api", current_id)] {
                let loaded = reopened.load_dive_plan(plan_id).unwrap();
                assert_eq!(
                    loaded.stale_ref_count, 0,
                    "incoming_is_legacy={incoming_is_legacy} ({label}): pins must survive upstream insertion and discarded live edits"
                );
                let origin_ref = loaded.snapshot.origin.unwrap();
                let endpoint_ref = loaded.snapshot.endpoint.unwrap();
                assert_eq!(origin_ref, StationRef::new(w.k, 6), "{label}");
                assert_eq!(endpoint_ref, StationRef::new(w.k, 1), "{label}");
                assert!(
                    near(xy(&proj, origin_ref), expected_origin),
                    "incoming_is_legacy={incoming_is_legacy} ({label}): origin jumped after upstream insertion"
                );
                assert!(
                    near(xy(&proj, endpoint_ref), expected_endpoint),
                    "incoming_is_legacy={incoming_is_legacy} ({label}): endpoint jumped after upstream insertion"
                );
                let row = PlnxStore::open_read_only(&plans)
                    .unwrap()
                    .get(plan_id)
                    .unwrap()
                    .unwrap();
                let persisted: PersistedDivePlanSnapshot =
                    from_disk_str(&row.snapshot_json).unwrap();
                assert!(persisted.anchors().all(|a| !written_by_legacy(a)));
            }
        }
    }

    #[test]
    fn newer_plan_row_schema_version_does_not_block_cache_install() {
        use crate::core::state::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
        use crate::core::state::stalx_fixtures::{fixture_link, write_legacy_link_only};
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let _cache = super::super::super::speleodb_local_state::TestCacheRoot::set(dir.path());
        let w = write_legacy(&dir);
        let (plans, id) = plan_on_line_ends(&w, &dir);
        let link = fixture_link("https://example.org", false);
        write_legacy_link_only(&w.path, &link);

        // Stamp a newer per-row dive-plan schema version than this build reads.
        rusqlite::Connection::open(&plans)
            .unwrap()
            .execute(
                "UPDATE dive_plans SET schema_version = ?1 WHERE id = ?2",
                rusqlite::params![crate::models::DIVE_PLAN_SCHEMA_VERSION + 1, id],
            )
            .unwrap();

        let source = dir.path().join("incoming.stalx");
        std::fs::copy(&w.path, &source).unwrap();
        let state = open(&w.path);
        let prepared = state
            .prepare_download(
                &source,
                link.clone(),
                InheritedUndo::Drop,
                &crate::persistence::stalx_v2::DecodeOptions::default(),
            )
            .unwrap();
        let installed = state.replace_cache_for_session(
            prepared,
            &w.path,
            &link.project_id,
            LocalEditsPolicy::Discard,
            state.speleodb_session_generation(),
        );
        assert!(
            installed.is_ok(),
            "newer per-row dive_plans.schema_version must warn and not block cache install: {installed:?}"
        );
    }

    #[test]
    fn deleting_highest_line_and_splitting_predecessor_keeps_stale_pins_stale() {
        use crate::models::{StationAnchor, StationKey};
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let mut p = Legacy::new("SplitHole".to_string(), None);
        let line_a = legacy_line(&mut p, turning(4));
        let line_b = legacy_line(&mut p, vec![shot(45.0, 5.0)]);
        assert_eq!(line_b, line_a + 1);
        p.ensure_shot_uuids();
        let created_at = p.created_at.to_rfc3339();

        // Save stale legacy pins referencing the highest line (line_b) using
        // LineStart, positional Index, and a shotless legacy Pair anchor.
        let path = dir.path().join("split-hole.stalx");
        std::fs::write(
            &path,
            stalagmight_legacy::write_v18(&p, &stalagmight_legacy::LegacyExtras::default())
                .unwrap(),
        )
        .unwrap();
        // Delete highest line (leaving no surviving credits) and punch a gap in
        // line_a so gap-split repair allocates line_b as a synthetic piece id.
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch(&format!(
                "DELETE FROM shots WHERE section_id = {line_b};
                 DELETE FROM sections WHERE id = {line_b};
                 DELETE FROM shot_credits WHERE section_id = {line_b};
                 DELETE FROM credit_sections WHERE section_id = {line_b};
                 DELETE FROM shots WHERE section_id = {line_a} AND sequence_order = 1;"
            ))
            .unwrap();

        let plnx = path.with_extension("plnx");
        let id = {
            let store = PlnxStore::open(&plnx).unwrap();
            store.ensure_identity(&created_at, "SplitHole").unwrap();
            let snapshot = PersistedDivePlanSnapshot {
                origin: Some(StoredAnchor::Legacy(StationKey {
                    line_id: line_b,
                    anchor: StationAnchor::LineStart,
                })),
                endpoint: Some(StoredAnchor::Legacy(StationKey::positional(line_b, 0))),
                waypoints: vec![StoredAnchor::Pair(PlanAnchor {
                    line_id: line_b,
                    a: None,
                    b: None,
                    after_a: true,
                    parity: false,
                    parity_b: None,
                    terminal_shot_length_bits: None,
                    station: None,
                })],
                diver: default_diver(),
                cylinders: Vec::new(),
                gas_config: GasConfig::default(),
                stage_drop_overrides: Vec::new(),
                marked_points: Vec::new(),
                segments: Vec::new(),
            };
            store
                .insert("Stale", "now", 2, &to_disk_string(&snapshot).unwrap())
                .unwrap()
                .id
        };

        let state = open(&path);
        // Confirm gap-split allocated the deleted highest line id as synthetic piece.
        assert!(project_of(&state).line(line_b).is_some());
        assert!(state.with_file(|f| f
            .legacy_parity
            .as_ref()
            .is_some_and(|lp| lp.synthetic_piece_ids.contains(&line_b))));

        let before_save = state.load_dive_plan(id).unwrap();
        assert_eq!(before_save.snapshot.origin, None);
        assert_eq!(before_save.snapshot.endpoint, None);
        assert!(before_save.snapshot.waypoints.is_empty());
        assert_eq!(before_save.stale_ref_count, 3);

        assert!(state.execute(Command::SaveProject { path: None }).success);
        let reopened = open(&path);
        let after_reopen = reopened.load_dive_plan(id).unwrap();
        assert_eq!(after_reopen.snapshot.origin, None);
        assert_eq!(after_reopen.snapshot.endpoint, None);
        assert!(after_reopen.snapshot.waypoints.is_empty());
        assert_eq!(after_reopen.stale_ref_count, 3);
    }

    #[test]
    fn deleting_open_legacy_project_with_unsaved_shot_deletions_preserves_pins_on_restore() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let w = write_legacy(&dir);
        let (plans, id) = plan_on_line_ends(&w, &dir);
        let untouched_stalx = std::fs::read(&w.path).unwrap();

        let state = open(&w.path);
        let shot_ids: Vec<u32> = project_of(&state)
            .line(w.k)
            .unwrap()
            .shots
            .iter()
            .map(|s| s.id)
            .collect();
        for shot_id in shot_ids {
            assert!(
                state
                    .execute(Command::DeleteShot {
                        line_id: w.k,
                        shot_id,
                    })
                    .success
            );
        }
        assert!(project_of(&state).line(w.k).unwrap().shots.is_empty());

        assert!(state.delete_project(w.path.clone()).success);
        assert!(!w.path.exists());

        // Restore the untouched legacy .stalx and reopen: the baseline-upgraded
        // pins must still place at their original line-end coordinates.
        std::fs::write(&w.path, &untouched_stalx).unwrap();
        assert_upgraded_pins_land(&w, &plans, id, false);
    }

    #[test]
    fn a_guard_refusal_precedes_any_plan_migration_on_a_v2_save() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let w = write_legacy(&dir);
        let state = open(&w.path);
        let parity = state.with_file(|file| file.legacy_parity.clone());
        assert!(state.execute(Command::SaveProject { path: None }).success);
        state.with_file(|file| file.legacy_parity = parity);
        let (plnx, _) = plan_on_line_ends(&w, &dir);
        let before = std::fs::read(&plnx).unwrap();
        std::fs::write(&w.path, b"external edit").unwrap();
        crate::persistence::plnx::EXPIRE_UPGRADE_AT_COMMIT.set(true);
        let saved = state.execute(Command::SaveProject { path: None });
        assert!(crate::persistence::plnx::EXPIRE_UPGRADE_AT_COMMIT.take());
        assert!(!saved.success && saved.error.unwrap().contains("EXTERNALLY_MODIFIED"));
        assert_eq!(std::fs::read(&plnx).unwrap(), before);
        assert_eq!(std::fs::read(&w.path).unwrap(), b"external edit");
    }

    #[test]
    fn a_legacy_shotless_pin_stays_at_the_start_through_the_first_shot_and_save() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("waypoint.stalx");
        let mut p = Legacy::new("Waypoint".into(), None);
        let line = legacy_line(&mut p, vec![]);
        let start = StationRef::new(line, 0);
        let anchor = legacy_anchor(&p, start);
        let bytes = stalagmight_legacy::write_v18(&p, &stalagmight_legacy::LegacyExtras::default())
            .unwrap();
        std::fs::write(&path, bytes).unwrap();
        let plnx = path.with_extension("plnx");
        let id = {
            let store = PlnxStore::open(&plnx).unwrap();
            store
                .ensure_identity(&p.created_at.to_rfc3339(), "Waypoint")
                .unwrap();
            let plan = serde_json::json!({"origin": anchor});
            store
                .insert("Pin", "now", 2, &to_disk_string(&plan).unwrap())
                .unwrap()
                .id
        };
        let state = open(&path);
        let edit = state.execute(Command::CreateShot {
            line_id: line,
            shot: shot(45.0, 3.0),
            after_shot_id: None,
            before_shot_id: None,
        });
        assert!(edit.success, "{:?}", edit.error);
        assert_eq!(
            state.load_dive_plan(id).unwrap().snapshot.origin,
            Some(start)
        );
        let saved = state.execute(Command::SaveProject { path: None });
        assert!(saved.success, "{:?}", saved.error);
        let row = PlnxStore::open(&plnx).unwrap().get(id).unwrap().unwrap();
        let plan: PersistedDivePlanSnapshot = from_disk_str(&row.snapshot_json).unwrap();
        assert!(!written_by_legacy(plan.origin.as_ref().unwrap()));
        let loaded = open(&path).load_dive_plan(id).unwrap();
        assert_eq!(loaded.stale_ref_count, 0);
        assert_eq!(loaded.snapshot.origin, Some(start));
    }

    #[test]
    fn a_blob_snapshot_does_not_undo_the_upgrade_of_a_reversed_line() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let w = write_legacy(&dir);
        let (plnx, first) = plan_on_line_ends(&w, &dir);
        rusqlite::Connection::open(&plnx).unwrap().execute(
            "INSERT INTO dive_plans (name, created_at, updated_at, schema_version, snapshot_json)
             VALUES ('Unreadable', 'a', 'b', 2, X'FF')", [],
        ).unwrap();
        let state = open(&w.path);
        let saved = state.execute(Command::SaveProject { path: None });
        assert!(saved.success, "{:?}", saved.error);
        assert_line_end_pins_land(&w, &plnx, first);
        let store = PlnxStore::open(&plnx).unwrap();
        assert_eq!(store.list().unwrap().len(), 2);
        assert!(store.get(first + 1).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_broken_plan_symlink_keeps_parity_for_an_upgrade_retry() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let w = write_legacy(&dir);
        let state = open(&w.path);
        std::os::unix::fs::symlink("missing.plnx", w.path.with_extension("plnx")).unwrap();
        let error = state.upgrade_dive_plan_anchors().unwrap_err();
        assert!(error.contains("symbolic link"), "{error}");
        let saved = state.execute(Command::SaveProject { path: None });
        assert!(!saved.success);
        let message = saved.error.unwrap();
        assert!(message.contains("survey edits were not saved"), "{message}");
        assert!(
            message.contains("Move \"cave.plnx\" aside and retry Save"),
            "{message}"
        );
        assert!(!message.contains("Your survey is not affected"));
        assert!(state.with_file(|f| f.legacy_parity.is_some()));
    }

    #[test]
    fn terminal_pins_on_a_reversed_line_upgrade_beyond_the_listing_limit() {
        crate::app_dirs::init_for_test();
        let dir = TempDir::new().unwrap();
        let w = write_legacy(&dir);
        let (plnx, first) = plan_on_line_ends(&w, &dir);
        let conn = rusqlite::Connection::open(&plnx).unwrap();
        conn.execute(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 10000)
             INSERT INTO dive_plans (name, created_at, updated_at, schema_version, snapshot_json)
             SELECT name, created_at, updated_at, schema_version, snapshot_json
             FROM dive_plans CROSS JOIN n WHERE id = ?1",
            [first],
        )
        .unwrap();
        drop(conn);
        assert!(PlnxStore::open(&plnx).unwrap().list().is_err());
        let state = open(&w.path);
        let saved = state.execute(Command::SaveProject { path: None });
        assert!(saved.success, "{:?}", saved.error);
        assert!(state.with_file(|f| f.legacy_parity.is_none()));
        assert_line_end_pins_land(&w, &plnx, first);
        assert_line_end_pins_land(&w, &plnx, first + 10_000);
        let conn = rusqlite::Connection::open(&plnx).unwrap();
        let matching: i64 = conn
            .query_row(
                "SELECT count(*) FROM dive_plans WHERE snapshot_json =
                (SELECT snapshot_json FROM dive_plans WHERE id = ?1)",
                [first],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(matching, 10_001);
    }

    /// The plan's anchors are in this build's form, and reopened as version 2
    /// (no record parity) both ends land on their stations.
    fn assert_line_end_pins_land(w: &Written, plnx: &Path, id: i64) {
        assert_upgraded_pins_land(w, plnx, id, true);
    }

    /// [`assert_line_end_pins_land`], with the survey reopened as version 2
    /// (`converted`) or still as the 0.6.0 file it was.
    fn assert_upgraded_pins_land(w: &Written, plnx: &Path, id: i64, converted: bool) {
        let row = PlnxStore::open(plnx).unwrap().get(id).unwrap().unwrap();
        let upgraded: PersistedDivePlanSnapshot = from_disk_str(&row.snapshot_json).unwrap();
        assert!(
            upgraded.anchors().all(|a| !written_by_legacy(a)),
            "the closed upgrade rewrote the 0.6.0 anchors"
        );
        assert_eq!(
            row.meta.updated_at, "2026-01-02T03:04:05+00:00",
            "not a user edit"
        );
        let reopened = open(&w.path);
        assert_eq!(reopened.with_file(|f| f.legacy_parity.is_none()), converted);
        let loaded = reopened.load_dive_plan(id).unwrap();
        assert_eq!(loaded.stale_ref_count, 0);
        let project = project_of(&reopened);
        let s = &loaded.snapshot;
        assert!(
            near(xy(&project, s.origin.unwrap()), w.before[0].1),
            "origin"
        );
        assert!(
            near(xy(&project, s.endpoint.unwrap()), w.before[5].1),
            "endpoint"
        );
    }

    /// A Recents rename of the CLOSED 0.6.0 file upgrades it to version 2,
    /// and rewrites its dive plans' 0.6.0 pins with the parity of the
    /// migration it wrote, as the upgrading save does (review finding
    /// D-migration-upgrade-4). Injection: drop `finish_closed_upgrade` from
    /// `upgrade_and_rename` and both line-end pins land one station off.
    #[test]
    fn a_recents_rename_upgrade_rewrites_0_6_0_pins() {
        crate::app_dirs::init_for_test();
        crate::test_helpers::with_isolated_config(|| {
            let dir = TempDir::new().unwrap();
            let w = write_legacy(&dir);
            let (plnx, id) = plan_on_line_ends(&w, &dir);
            let state = AppState::new().unwrap();
            let renamed = state.set_project_name_for_path(w.path.clone(), "Renamed".to_string());
            assert!(renamed.success, "{:?}", renamed.error);
            assert_eq!(
                crate::persistence::stalx_v2::sniff(&std::fs::read(&w.path).unwrap()),
                crate::persistence::stalx_v2::Format::V2,
                "the rename upgraded the file"
            );
            assert_line_end_pins_land(&w, &plnx, id);
        });
    }

    /// Stripping the SpeleoDB link of a CLOSED 0.6.0 copy upgrades it and
    /// rewrites its dive plans' 0.6.0 pins the same way (D-migration-upgrade-4).
    /// Injection: drop `finish_closed_upgrade` from `write_strip`.
    #[test]
    fn a_link_strip_upgrade_rewrites_0_6_0_pins() {
        crate::app_dirs::init_for_test();
        crate::test_helpers::with_isolated_config(|| {
            let dir = TempDir::new().unwrap();
            let w = write_legacy(&dir);
            let link = crate::models::SpeleoLink {
                endpoint: "http://x/".to_owned(),
                project_id: "11111111-1111-1111-1111-111111111111".to_owned(),
                project_name: "Linked".to_owned(),
                base_commit_sha: None,
                has_unpushed_edits: false,
                last_edit_at: None,
                last_verify_at: None,
                undo_mode: None,
            };
            super::super::super::stalx_fixtures::write_legacy_link_only(&w.path, &link);
            let (plnx, id) = plan_on_line_ends(&w, &dir);
            let state = AppState::new().unwrap();
            state
                .speleodb_remove_link_at(
                    w.path.clone(),
                    crate::core::loading::SpeleoManagedFile {
                        path: w.path.display().to_string(),
                        project_id: link.project_id,
                        project_name: link.project_name,
                        endpoint: link.endpoint,
                        can_open_remote: true,
                    },
                )
                .unwrap();
            assert_line_end_pins_land(&w, &plnx, id);
        });
    }
}

// ----- the gas field per revision (C9) ---------------------------------------

/// The reach field the planner asks for on every gas-input keystroke is the
/// engine's own answer, whether it is computed (outside the project lock,
/// on the revision's layout) or served from the revision's cache: asking
/// again gives the same field; another input (a smaller cylinder) and an
/// edit of the survey each give a fresh one. Injection: key the cache on
/// anything less than every input (e.g. drop `cylinders` from the key) and
/// the smaller cylinder is answered with the larger one's field.
#[test]
fn the_gas_field_is_the_engines_answer_cached_per_revision_and_inputs() {
    let (project, line) = one_line(30);
    let state = state_with(project);
    let origin = slot(line, 0);
    let cylinder = |litres: f64| {
        vec![Cylinder::new(
            litres,
            200.0,
            200.0,
            TankMaterial::Steel,
            CylRole::BackGas,
            None,
        )
        .unwrap()]
    };
    let mut config = GasConfig::default();
    config.normalize();
    let diver = default_diver();
    let field = |cylinders: &[Cylinder]| {
        state
            .gas_reach_field(
                Some(&origin),
                None,
                &[],
                &[],
                &diver,
                cylinders,
                &config,
                &[],
            )
            .expect("a project is open")
    };
    let engine = |cylinders: &[Cylinder]| {
        project_of(&state).gas_reach_field_wire(
            Some(&origin),
            None,
            &[],
            &[],
            &diver,
            cylinders,
            &config,
            &[],
        )
    };
    let reachable = |f: &GasReachField| f.reachable.iter().filter(|r| **r).count();
    let large = field(&cylinder(24.0));
    assert_eq!(
        large,
        engine(&cylinder(24.0)),
        "computed: the engine's field"
    );
    assert_eq!(field(&cylinder(24.0)), large, "asked again: the same field");
    let small = field(&cylinder(1.0));
    assert_eq!(
        small,
        engine(&cylinder(1.0)),
        "another input: computed afresh"
    );
    assert!(
        reachable(&small) < reachable(&large),
        "a smaller cylinder reaches less: {} vs {}",
        reachable(&small),
        reachable(&large)
    );
    // An edit makes a new revision: the cached field is not served for it.
    let shot = shot_id(&project_of(&state), line, 0);
    let edited = state.execute(Command::UpdateShot {
        line_id: line,
        shot_id: shot,
        updates: ShotUpdates {
            length: Some(400.0),
            ..ShotUpdates::default()
        },
    });
    assert!(edited.success, "{:?}", edited.error);
    let after = field(&cylinder(24.0));
    assert_eq!(after, engine(&cylinder(24.0)));
    assert_ne!(after, large, "a 400 m first shot changes the reach");
}

#[test]
fn listing_newer_dive_plans_reports_the_version_before_table_changes() {
    for sql in [
        "ALTER TABLE dive_plans ADD COLUMN description TEXT",
        "CREATE INDEX plans_by_name ON dive_plans(name)",
    ] {
        let dir = TempDir::new().unwrap();
        let (project, _) = one_line(3);
        let state = saved_state(&dir, project);
        state
            .save_dive_plan(None, "Mine".to_string(), empty_snapshot())
            .unwrap();
        let path = dir.path().join("cave.plnx");
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch(&format!("PRAGMA user_version=2; {sql};"))
            .unwrap();
        let before = std::fs::read(&path).unwrap();
        let error = state.list_dive_plans().unwrap_err();
        assert!(error.contains("newer version of Stalagmight"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}

#[cfg(unix)]
#[test]
fn symlink_refusal_explains_how_to_resume_using_dive_plans() {
    let dir = TempDir::new().unwrap();
    let target = dir.path().join("target");
    std::fs::write(&target, b"unchanged").unwrap();
    let link = dir.path().join("plans.plnx");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    let context = ctx(link, "A");
    let message = probe_ownership(&context).err().unwrap();
    assert!(message.contains("plans.plnx") && message.contains("symbolic link"));
    assert!(message.contains("Your survey is not affected"));
    assert!(message.contains("Move") && message.contains("replace"));
    assert_eq!(std::fs::read(&target).unwrap(), b"unchanged");
}

fn open_file(path: &std::path::Path) -> AppState {
    let state = AppState::new().unwrap();
    let res = state.execute(Command::OpenProject {
        path: path.to_path_buf(),
    });
    assert!(res.success, "{:?}", res.error);
    state
}

#[cfg(unix)]
#[test]
fn save_as_onto_open_symlink_preserves_dive_plans() {
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let real_dir = dir.path().join("real");
        let link_dir = dir.path().join("link");
        std::fs::create_dir_all(&real_dir).unwrap();
        std::fs::create_dir_all(&link_dir).unwrap();
        let real = real_dir.join("cave.stalx");
        let (project, _) = one_line(3);
        let bytes = crate::persistence::stalx_v2::encode(
            &project,
            &crate::persistence::stalx_v2::Extras::default(),
            crate::persistence::stalx_v2::Mode::Normal,
        )
        .unwrap();
        std::fs::write(&real, bytes).unwrap();
        let alias = link_dir.join("alias.stalx");
        std::os::unix::fs::symlink(&real, &alias).unwrap();

        let state = open_file(&alias);
        state
            .save_dive_plan(None, "Via symlink".to_string(), empty_snapshot())
            .unwrap();
        assert_eq!(state.list_dive_plans().unwrap().len(), 1);

        let saved = state.execute(Command::SaveProject {
            path: Some(alias.clone()),
        });
        assert!(saved.success, "{:?}", saved.error);
        assert!(!alias.is_symlink());
        let plans = state.list_dive_plans().unwrap();
        assert_eq!(plans.len(), 1);
        assert_eq!(plans[0].name, "Via symlink");
    });
}

#[test]
fn save_as_onto_case_variant_extension_preserves_dive_plans() {
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let upper = dir.path().join("cave.STALX");
        let (project, _) = one_line(3);
        let bytes = crate::persistence::stalx_v2::encode(
            &project,
            &crate::persistence::stalx_v2::Extras::default(),
            crate::persistence::stalx_v2::Mode::Normal,
        )
        .unwrap();
        std::fs::write(&upper, bytes).unwrap();

        let state = open_file(&upper);
        state
            .save_dive_plan(None, "Upper ext".to_string(), empty_snapshot())
            .unwrap();
        assert_eq!(state.list_dive_plans().unwrap().len(), 1);

        let lower = dir.path().join("cave.stalx");
        let saved = state.execute(Command::SaveProject { path: Some(lower) });
        assert!(saved.success, "{:?}", saved.error);
        let plans = state.list_dive_plans().unwrap();
        assert_eq!(plans.len(), 1);
        assert_eq!(plans[0].name, "Upper ext");
    });
}

#[test]
fn save_as_onto_case_variant_with_damaged_plnx_reports_backup_accurately() {
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let upper = dir.path().join("cave.STALX");
        let (project, _) = one_line(3);
        let bytes = crate::persistence::stalx_v2::encode(
            &project,
            &crate::persistence::stalx_v2::Extras::default(),
            crate::persistence::stalx_v2::Mode::Normal,
        )
        .unwrap();
        std::fs::write(&upper, bytes).unwrap();
        let plnx = dir.path().join("cave.plnx");
        std::fs::write(&plnx, b"damaged").unwrap();

        let state = open_file(&upper);
        let lower = dir.path().join("cave.stalx");
        let saved = state.execute(Command::SaveProject { path: Some(lower) });
        assert!(saved.success, "{:?}", saved.error);
        assert!(!plnx.exists());
        assert_eq!(
            std::fs::read(dir.path().join("cave.plnx.backup")).unwrap(),
            b"damaged"
        );
        let warning = &saved.warnings[0].message;
        assert!(
            warning.contains("backed up as cave.plnx.backup"),
            "{warning}"
        );
        assert!(warning.contains("could not be copied"), "{warning}");
        assert!(
            !warning.contains("original dive-plan file is unchanged"),
            "warning must not claim the moved file is unchanged: {warning}"
        );
    });
}

#[test]
fn refused_save_as_leaves_target_plnx_and_active_sidecars_untouched() {
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let (project, _) = one_line(3);
        let state = saved_state(&dir, project);

        let target = dir.path().join("blocked.stalx");
        let target_plnx = dir.path().join("blocked.plnx");
        let store = PlnxStore::open(&target_plnx).unwrap();
        store
            .ensure_identity("2025-01-01T00:00:00Z", "Other")
            .unwrap();
        store
            .insert("Other plan", "2025-01-01T00:00:00Z", 2, "{}")
            .unwrap();
        drop(store);
        let conn = rusqlite::Connection::open(&target_plnx).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA wal_autocheckpoint = 0;
             UPDATE dive_plans SET name = 'WAL edited';",
        )
        .unwrap();
        conn.set_db_config(
            rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE,
            true,
        )
        .unwrap();
        drop(conn);

        let wal = crate::persistence::legacy_settle::sidecar_of(&target_plnx, "-wal");
        let shm = crate::persistence::legacy_settle::sidecar_of(&target_plnx, "-shm");
        let before_main = std::fs::read(&target_plnx).unwrap();
        let before_wal = std::fs::read(&wal).unwrap();
        let before_shm = std::fs::read(&shm).unwrap();

        // Block writing the survey target by planting a directory at `<target>.tmp`.
        std::fs::create_dir(crate::persistence::stalx_v2::temp_path(&target)).unwrap();
        let saved = state.execute(Command::SaveProject { path: Some(target) });
        assert!(!saved.success, "blocked target write must fail");
        assert_eq!(std::fs::read(&target_plnx).unwrap(), before_main);
        assert_eq!(std::fs::read(&wal).unwrap(), before_wal);
        assert_eq!(std::fs::read(&shm).unwrap(), before_shm);
        assert!(!dir.path().join("blocked.plnx.backup").exists());
    });
}

#[test]
fn duplicate_shot_uuid_legacy_after_shot_pins_stay_on_their_own_lines_after_save_as() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let legacy_path = dir.path().join("dup.stalx");
        let mut legacy = stalagmight_legacy::LegacyProject::new("DupUuid".to_string(), None);
        let shared = "11111111-2222-4333-8444-555555555555";
        let line_a = legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Line A".to_string()),
                color: "#336699".to_string(),
                shots: vec![stalagmight_legacy::models::ShotData {
                    uuid: Some(shared.to_string()),
                    azimuth_in: 90.0,
                    azimuth_out: 90.0,
                    length: 10.0,
                    depth_in: 5.0,
                    depth_out: 5.0,
                    ..Default::default()
                }],
                ..Default::default()
            })
            .id;
        let line_b = legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Line B".to_string()),
                color: "#993366".to_string(),
                shots: vec![stalagmight_legacy::models::ShotData {
                    uuid: Some(shared.to_string()),
                    azimuth_in: 180.0,
                    azimuth_out: 180.0,
                    length: 12.0,
                    depth_in: 6.0,
                    depth_out: 6.0,
                    ..Default::default()
                }],
                ..Default::default()
            })
            .id;
        let created_at = legacy.created_at.to_rfc3339();
        let bytes =
            stalagmight_legacy::write_v18(&legacy, &stalagmight_legacy::LegacyExtras::default())
                .unwrap();
        std::fs::write(&legacy_path, bytes).unwrap();
        // Ensure both rows in the legacy SQLite file genuinely share the same UUID.
        rusqlite::Connection::open(&legacy_path)
            .unwrap()
            .execute("UPDATE shots SET uuid = ?1", [shared])
            .unwrap();

        let legacy_plnx = dir.path().join("dup.plnx");
        let plan = PersistedDivePlanSnapshot {
            origin: Some(StoredAnchor::Legacy(StationKey {
                line_id: line_a,
                anchor: StationAnchor::AfterShot(shared.to_string()),
            })),
            endpoint: Some(StoredAnchor::Legacy(StationKey {
                line_id: line_b,
                anchor: StationAnchor::AfterShot(shared.to_string()),
            })),
            waypoints: Vec::new(),
            diver: default_diver(),
            cylinders: Vec::new(),
            gas_config: GasConfig::default(),
            stage_drop_overrides: Vec::new(),
            marked_points: Vec::new(),
            segments: Vec::new(),
        };
        let plan_id = {
            let store = PlnxStore::open(&legacy_plnx).unwrap();
            store.ensure_identity(&created_at, "DupUuid").unwrap();
            store
                .insert(
                    "Dup pins",
                    "2026-01-02T03:04:05+00:00",
                    1,
                    &crate::models::disk_names::to_disk_string(&plan).unwrap(),
                )
                .unwrap()
                .id
        };

        let state = open_file(&legacy_path);
        let before_save = state.load_dive_plan(plan_id).unwrap();
        assert_eq!(
            before_save.snapshot.origin,
            Some(StationRef::new(line_a, 1))
        );
        assert_eq!(
            before_save.snapshot.endpoint,
            Some(StationRef::new(line_b, 1))
        );

        let copied_path = dir.path().join("copied.stalx");
        let saved = state.execute(Command::SaveProject {
            path: Some(copied_path.clone()),
        });
        assert!(saved.success, "{:?}", saved.error);

        let reopened = open_file(&copied_path);
        assert!(reopened.with_file(|f| f.legacy_parity.is_none()));
        let plans = reopened.list_dive_plans().unwrap();
        assert_eq!(plans.len(), 1);
        let loaded = reopened.load_dive_plan(plans[0].id).unwrap();
        assert_eq!(loaded.stale_ref_count, 0);
        assert_eq!(loaded.snapshot.origin, Some(StationRef::new(line_a, 1)));
        assert_eq!(loaded.snapshot.endpoint, Some(StationRef::new(line_b, 1)));
    });
}

#[test]
fn deleted_reminted_duplicate_shot_stays_stale_before_and_after_first_save() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let legacy_path = dir.path().join("dup-del.stalx");
        let mut legacy = stalagmight_legacy::LegacyProject::new("DupDel".to_string(), None);
        let shared = "11111111-2222-4333-8444-555555555555";
        let line_a = legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Line A".to_string()),
                color: "#336699".to_string(),
                shots: vec![stalagmight_legacy::models::ShotData {
                    uuid: Some(shared.to_string()),
                    azimuth_in: 90.0,
                    azimuth_out: 90.0,
                    length: 10.0,
                    depth_in: 5.0,
                    depth_out: 5.0,
                    ..Default::default()
                }],
                ..Default::default()
            })
            .id;
        let line_b = legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Line B".to_string()),
                color: "#993366".to_string(),
                shots: vec![stalagmight_legacy::models::ShotData {
                    uuid: Some(shared.to_string()),
                    azimuth_in: 180.0,
                    azimuth_out: 180.0,
                    length: 12.0,
                    depth_in: 6.0,
                    depth_out: 6.0,
                    ..Default::default()
                }],
                ..Default::default()
            })
            .id;
        let created_at = legacy.created_at.to_rfc3339();
        let bytes =
            stalagmight_legacy::write_v18(&legacy, &stalagmight_legacy::LegacyExtras::default())
                .unwrap();
        std::fs::write(&legacy_path, bytes).unwrap();
        rusqlite::Connection::open(&legacy_path)
            .unwrap()
            .execute("UPDATE shots SET uuid = ?1", [shared])
            .unwrap();

        let legacy_plnx = dir.path().join("dup-del.plnx");
        let plan = PersistedDivePlanSnapshot {
            origin: Some(StoredAnchor::Legacy(StationKey {
                line_id: line_a,
                anchor: StationAnchor::AfterShot(shared.to_string()),
            })),
            endpoint: Some(StoredAnchor::Legacy(StationKey {
                line_id: line_b,
                anchor: StationAnchor::AfterShot(shared.to_string()),
            })),
            waypoints: Vec::new(),
            diver: default_diver(),
            cylinders: Vec::new(),
            gas_config: GasConfig::default(),
            stage_drop_overrides: Vec::new(),
            marked_points: Vec::new(),
            segments: Vec::new(),
        };
        let plan_id = {
            let store = PlnxStore::open(&legacy_plnx).unwrap();
            store.ensure_identity(&created_at, "DupDel").unwrap();
            store
                .insert(
                    "Dup del pins",
                    "2026-01-02T03:04:05+00:00",
                    1,
                    &crate::models::disk_names::to_disk_string(&plan).unwrap(),
                )
                .unwrap()
                .id
        };

        let state = open_file(&legacy_path);
        let shot_b_id = project_of(&state).line(line_b).unwrap().shots[0].id;
        let deleted = state.execute(Command::DeleteShot {
            line_id: line_b,
            shot_id: shot_b_id,
        });
        assert!(deleted.success, "{:?}", deleted.error);

        let before_save = state.load_dive_plan(plan_id).unwrap();
        assert_eq!(
            before_save.snapshot.origin,
            Some(StationRef::new(line_a, 1))
        );
        assert_eq!(
            before_save.snapshot.endpoint, None,
            "deleted reminted shot on line B must not fall back to line A's shared UUID"
        );
        assert_eq!(before_save.stale_ref_count, 1);

        let saved = state.execute(Command::SaveProject { path: None });
        assert!(saved.success, "{:?}", saved.error);

        let reopened = open_file(&legacy_path);
        assert!(reopened.with_file(|f| f.legacy_parity.is_none()));
        let after_reopen = reopened.load_dive_plan(plan_id).unwrap();
        assert_eq!(
            after_reopen.snapshot.origin,
            Some(StationRef::new(line_a, 1))
        );
        assert_eq!(
            after_reopen.snapshot.endpoint, None,
            "deleted reminted shot must stay stale after legacy_parity clears on save"
        );
        assert_eq!(after_reopen.stale_ref_count, 1);
    });
}

#[test]
fn gap_rebased_positional_and_line_start_pins_survive_or_stay_stale_through_save_and_reopen() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let shot_data = |len: f64| stalagmight_legacy::models::ShotData {
            azimuth_in: 90.0,
            azimuth_out: 90.0,
            length: len,
            depth_in: 5.0,
            depth_out: 5.0,
            ..Default::default()
        };

        // 1. Leading gap: original shots [0, 1, 2], shot 0 deleted -> surviving [1, 2].
        let lead_path = dir.path().join("lead-gap.stalx");
        let mut lead_legacy = stalagmight_legacy::LegacyProject::new("LeadGap".to_string(), None);
        let lead_line = lead_legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Lead".to_string()),
                color: "#336699".to_string(),
                shots: vec![shot_data(10.0), shot_data(11.0), shot_data(12.0)],
                ..Default::default()
            })
            .id;
        lead_legacy.ensure_shot_uuids();
        let lead_created = lead_legacy.created_at.to_rfc3339();
        std::fs::write(
            &lead_path,
            stalagmight_legacy::write_v18(
                &lead_legacy,
                &stalagmight_legacy::LegacyExtras::default(),
            )
            .unwrap(),
        )
        .unwrap();
        rusqlite::Connection::open(&lead_path)
            .unwrap()
            .execute(
                "DELETE FROM shots WHERE section_id = ?1 AND sequence_order = 0",
                [lead_line],
            )
            .unwrap();

        let lead_plan = PersistedDivePlanSnapshot {
            origin: Some(StoredAnchor::Legacy(StationKey {
                line_id: lead_line,
                anchor: StationAnchor::LineStart,
            })),
            endpoint: Some(StoredAnchor::Legacy(StationKey {
                line_id: lead_line,
                anchor: StationAnchor::Index(3),
            })),
            waypoints: vec![
                StoredAnchor::Legacy(StationKey {
                    line_id: lead_line,
                    anchor: StationAnchor::Index(0),
                }),
                StoredAnchor::Legacy(StationKey {
                    line_id: lead_line,
                    anchor: StationAnchor::Index(1),
                }),
                StoredAnchor::Legacy(StationKey {
                    line_id: lead_line,
                    anchor: StationAnchor::Index(2),
                }),
                StoredAnchor::Pair(PlanAnchor {
                    line_id: lead_line,
                    a: None,
                    b: None,
                    after_a: true,
                    parity: false,
                    parity_b: None,
                    terminal_shot_length_bits: None,
                    station: None,
                }),
            ],
            diver: default_diver(),
            cylinders: Vec::new(),
            gas_config: GasConfig::default(),
            stage_drop_overrides: Vec::new(),
            marked_points: Vec::new(),
            segments: Vec::new(),
        };
        let lead_plan_id = {
            let store = PlnxStore::open(&lead_path.with_extension("plnx")).unwrap();
            store.ensure_identity(&lead_created, "LeadGap").unwrap();
            store
                .insert(
                    "Lead pins",
                    "2026-01-02T03:04:05+00:00",
                    1,
                    &crate::models::disk_names::to_disk_string(&lead_plan).unwrap(),
                )
                .unwrap()
                .id
        };

        let lead_state = open_file(&lead_path);
        let check_lead = |loaded: &crate::models::DivePlan| {
            assert_eq!(
                loaded.snapshot.origin, None,
                "LineStart is stale when shot 0 is missing"
            );
            assert_eq!(
                loaded.snapshot.endpoint,
                Some(StationRef::new(lead_line, 2)),
                "original station 3 maps to rebased station 2"
            );
            assert_eq!(
                loaded.snapshot.waypoints,
                vec![StationRef::new(lead_line, 0), StationRef::new(lead_line, 1),],
                "original station 0 and neighborless Pair are stale; stations 1 and 2 remap to 0 and 1"
            );
            assert_eq!(loaded.stale_ref_count, 3);
        };
        check_lead(&lead_state.load_dive_plan(lead_plan_id).unwrap());
        let saved_lead = lead_state.execute(Command::SaveProject { path: None });
        assert!(saved_lead.success, "{:?}", saved_lead.error);
        let reopened_lead = open_file(&lead_path);
        assert!(reopened_lead.with_file(|f| f.legacy_parity.is_none()));
        check_lead(&reopened_lead.load_dive_plan(lead_plan_id).unwrap());

        // 2. Interior gap: original shots [0, 1, 2, 3], shots 1 and 2 deleted -> surviving [0, 3].
        //    Also covers [0, 2] behavior: shot 0 survives on original line, later piece on split_id,
        //    and deleted interior station 2 is stale.
        let mid_path = dir.path().join("mid-gap.stalx");
        let mut mid_legacy = stalagmight_legacy::LegacyProject::new("MidGap".to_string(), None);
        let mid_line = mid_legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Mid".to_string()),
                color: "#336699".to_string(),
                shots: vec![
                    shot_data(10.0),
                    shot_data(11.0),
                    shot_data(12.0),
                    shot_data(13.0),
                ],
                ..Default::default()
            })
            .id;
        mid_legacy.ensure_shot_uuids();
        let mid_created = mid_legacy.created_at.to_rfc3339();
        std::fs::write(
            &mid_path,
            stalagmight_legacy::write_v18(
                &mid_legacy,
                &stalagmight_legacy::LegacyExtras::default(),
            )
            .unwrap(),
        )
        .unwrap();
        rusqlite::Connection::open(&mid_path)
            .unwrap()
            .execute(
                "DELETE FROM shots WHERE section_id = ?1 AND sequence_order IN (1, 2)",
                [mid_line],
            )
            .unwrap();

        let mid_plan = PersistedDivePlanSnapshot {
            origin: Some(StoredAnchor::Legacy(StationKey {
                line_id: mid_line,
                anchor: StationAnchor::LineStart,
            })),
            endpoint: Some(StoredAnchor::Legacy(StationKey {
                line_id: mid_line,
                anchor: StationAnchor::Index(4),
            })),
            waypoints: vec![
                StoredAnchor::Legacy(StationKey {
                    line_id: mid_line,
                    anchor: StationAnchor::Index(1),
                }),
                StoredAnchor::Legacy(StationKey {
                    line_id: mid_line,
                    anchor: StationAnchor::Index(2),
                }),
                StoredAnchor::Legacy(StationKey {
                    line_id: mid_line,
                    anchor: StationAnchor::Index(3),
                }),
            ],
            diver: default_diver(),
            cylinders: Vec::new(),
            gas_config: GasConfig::default(),
            stage_drop_overrides: Vec::new(),
            marked_points: Vec::new(),
            segments: Vec::new(),
        };
        let mid_plan_id = {
            let store = PlnxStore::open(&mid_path.with_extension("plnx")).unwrap();
            store.ensure_identity(&mid_created, "MidGap").unwrap();
            store
                .insert(
                    "Mid pins",
                    "2026-01-02T03:04:05+00:00",
                    1,
                    &crate::models::disk_names::to_disk_string(&mid_plan).unwrap(),
                )
                .unwrap()
                .id
        };

        let mid_state = open_file(&mid_path);
        let split_id = project_of(&mid_state)
            .lines()
            .iter()
            .find(|l| l.id != mid_line)
            .expect("split piece must exist")
            .id;
        let check_mid = |loaded: &crate::models::DivePlan| {
            assert_eq!(loaded.snapshot.origin, Some(StationRef::new(mid_line, 0)));
            assert_eq!(loaded.snapshot.endpoint, Some(StationRef::new(split_id, 1)));
            assert_eq!(
                loaded.snapshot.waypoints,
                vec![StationRef::new(mid_line, 1), StationRef::new(split_id, 0),],
                "station 2 inside gap must be stale; stations 1 and 3 remap onto their pieces"
            );
            assert_eq!(loaded.stale_ref_count, 1);
        };
        check_mid(&mid_state.load_dive_plan(mid_plan_id).unwrap());
        let saved_mid = mid_state.execute(Command::SaveProject { path: None });
        assert!(saved_mid.success, "{:?}", saved_mid.error);
        let reopened_mid = open_file(&mid_path);
        assert!(reopened_mid.with_file(|f| f.legacy_parity.is_none()));
        check_mid(&reopened_mid.load_dive_plan(mid_plan_id).unwrap());

        // 3. Single-shot interior gap [0, 2]: all 4 stations [0, 1, 2, 3] survive across two pieces.
        let one_gap_path = dir.path().join("one-gap.stalx");
        let mut one_gap = stalagmight_legacy::LegacyProject::new("OneGap".to_string(), None);
        let og_line = one_gap
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("OneGap".to_string()),
                color: "#336699".to_string(),
                shots: vec![shot_data(10.0), shot_data(11.0), shot_data(12.0)],
                ..Default::default()
            })
            .id;
        one_gap.ensure_shot_uuids();
        let og_created = one_gap.created_at.to_rfc3339();
        std::fs::write(
            &one_gap_path,
            stalagmight_legacy::write_v18(&one_gap, &stalagmight_legacy::LegacyExtras::default())
                .unwrap(),
        )
        .unwrap();
        rusqlite::Connection::open(&one_gap_path)
            .unwrap()
            .execute(
                "DELETE FROM shots WHERE section_id = ?1 AND sequence_order = 1",
                [og_line],
            )
            .unwrap();
        let og_plan = PersistedDivePlanSnapshot {
            origin: Some(StoredAnchor::Legacy(StationKey {
                line_id: og_line,
                anchor: StationAnchor::LineStart,
            })),
            endpoint: Some(StoredAnchor::Legacy(StationKey {
                line_id: og_line,
                anchor: StationAnchor::Index(3),
            })),
            waypoints: vec![
                StoredAnchor::Legacy(StationKey {
                    line_id: og_line,
                    anchor: StationAnchor::Index(1),
                }),
                StoredAnchor::Legacy(StationKey {
                    line_id: og_line,
                    anchor: StationAnchor::Index(2),
                }),
            ],
            diver: default_diver(),
            cylinders: Vec::new(),
            gas_config: GasConfig::default(),
            stage_drop_overrides: Vec::new(),
            marked_points: Vec::new(),
            segments: Vec::new(),
        };
        let og_plan_id = {
            let store = PlnxStore::open(&one_gap_path.with_extension("plnx")).unwrap();
            store.ensure_identity(&og_created, "OneGap").unwrap();
            store
                .insert(
                    "OneGap pins",
                    "2026-01-02T03:04:05+00:00",
                    1,
                    &crate::models::disk_names::to_disk_string(&og_plan).unwrap(),
                )
                .unwrap()
                .id
        };
        let og_state = open_file(&one_gap_path);
        let og_split = project_of(&og_state)
            .lines()
            .iter()
            .find(|l| l.id != og_line)
            .expect("split piece")
            .id;
        let check_og = |loaded: &crate::models::DivePlan| {
            assert_eq!(loaded.stale_ref_count, 0);
            assert_eq!(loaded.snapshot.origin, Some(StationRef::new(og_line, 0)));
            assert_eq!(loaded.snapshot.endpoint, Some(StationRef::new(og_split, 1)));
            assert_eq!(
                loaded.snapshot.waypoints,
                vec![StationRef::new(og_line, 1), StationRef::new(og_split, 0),]
            );
        };
        check_og(&og_state.load_dive_plan(og_plan_id).unwrap());
        let saved_og = og_state.execute(Command::SaveProject { path: None });
        assert!(saved_og.success, "{:?}", saved_og.error);
        let reopened_og = open_file(&one_gap_path);
        check_og(&reopened_og.load_dive_plan(og_plan_id).unwrap());

        // 4. Deleted-line hole: lines [1, 3] with deleted line 2; splitting line 1
        //    must allocate above max_used (> 3) so a stale LineStart pin on deleted
        //    line 2 is never hijacked by the split piece.
        let hole_path = dir.path().join("hole-gap.stalx");
        let mut hole_legacy = stalagmight_legacy::LegacyProject::new("HoleGap".to_string(), None);
        let l1 = hole_legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("L1".to_string()),
                color: "#336699".to_string(),
                shots: vec![shot_data(10.0), shot_data(11.0), shot_data(12.0)],
                ..Default::default()
            })
            .id;
        let deleted_line = hole_legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Deleted".to_string()),
                color: "#336699".to_string(),
                shots: vec![shot_data(5.0)],
                ..Default::default()
            })
            .id;
        let l3 = hole_legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("L3".to_string()),
                color: "#336699".to_string(),
                shots: vec![shot_data(6.0)],
                ..Default::default()
            })
            .id;
        hole_legacy.ensure_shot_uuids();
        let hole_created = hole_legacy.created_at.to_rfc3339();
        std::fs::write(
            &hole_path,
            stalagmight_legacy::write_v18(
                &hole_legacy,
                &stalagmight_legacy::LegacyExtras::default(),
            )
            .unwrap(),
        )
        .unwrap();
        {
            let conn = rusqlite::Connection::open(&hole_path).unwrap();
            conn.execute("DELETE FROM shots WHERE section_id = ?1", [deleted_line])
                .unwrap();
            conn.execute("DELETE FROM sections WHERE id = ?1", [deleted_line])
                .unwrap();
            conn.execute(
                "DELETE FROM shots WHERE section_id = ?1 AND sequence_order = 1",
                [l1],
            )
            .unwrap();
        }
        let hole_plan = PersistedDivePlanSnapshot {
            origin: Some(StoredAnchor::Legacy(StationKey {
                line_id: deleted_line,
                anchor: StationAnchor::LineStart,
            })),
            endpoint: Some(StoredAnchor::Legacy(StationKey {
                line_id: l1,
                anchor: StationAnchor::Index(3),
            })),
            waypoints: Vec::new(),
            diver: default_diver(),
            cylinders: Vec::new(),
            gas_config: GasConfig::default(),
            stage_drop_overrides: Vec::new(),
            marked_points: Vec::new(),
            segments: Vec::new(),
        };
        let hole_plan_id = {
            let store = PlnxStore::open(&hole_path.with_extension("plnx")).unwrap();
            store.ensure_identity(&hole_created, "HoleGap").unwrap();
            store
                .insert(
                    "Hole pins",
                    "2026-01-02T03:04:05+00:00",
                    1,
                    &crate::models::disk_names::to_disk_string(&hole_plan).unwrap(),
                )
                .unwrap()
                .id
        };
        let hole_state = open_file(&hole_path);
        let hole_split = project_of(&hole_state)
            .lines()
            .iter()
            .find(|l| l.id != l1 && l.id != l3)
            .expect("split piece")
            .id;
        assert!(
            hole_split > l3 && hole_split != deleted_line,
            "split piece id {hole_split} must allocate above max_used ({l3}), not reuse deleted {deleted_line}"
        );
        let check_hole = |loaded: &crate::models::DivePlan| {
            assert_eq!(
                loaded.snapshot.origin, None,
                "stale LineStart on deleted line must stay stale"
            );
            assert_eq!(
                loaded.snapshot.endpoint,
                Some(StationRef::new(hole_split, 1))
            );
            assert_eq!(loaded.stale_ref_count, 1);
        };
        check_hole(&hole_state.load_dive_plan(hole_plan_id).unwrap());
        let saved_hole = hole_state.execute(Command::SaveProject { path: None });
        assert!(saved_hole.success, "{:?}", saved_hole.error);
        let reopened_hole = open_file(&hole_path);
        check_hole(&reopened_hole.load_dive_plan(hole_plan_id).unwrap());
    });
}

#[test]
fn duplicate_uuids_across_a_split_line_keep_pins_on_the_split_piece() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let legacy_path = dir.path().join("split-dup.stalx");
        let shared = "11111111-1111-4111-8111-111111111111";
        let mut legacy = stalagmight_legacy::LegacyProject::new("SplitDup".to_string(), None);
        let line_1 = legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Line 1".to_string()),
                color: "#336699".to_string(),
                shots: vec![stalagmight_legacy::models::ShotData {
                    uuid: Some(shared.to_string()),
                    azimuth_in: 90.0,
                    azimuth_out: 90.0,
                    length: 10.0,
                    depth_in: 5.0,
                    depth_out: 5.0,
                    ..Default::default()
                }],
                ..Default::default()
            })
            .id;
        let line_2 = legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Line 2".to_string()),
                color: "#993366".to_string(),
                shots: vec![
                    stalagmight_legacy::models::ShotData {
                        uuid: Some("22222222-2222-4222-8222-222222222222".to_string()),
                        azimuth_in: 180.0,
                        azimuth_out: 180.0,
                        length: 8.0,
                        depth_in: 6.0,
                        depth_out: 6.0,
                        ..Default::default()
                    },
                    stalagmight_legacy::models::ShotData {
                        uuid: Some("33333333-3333-4333-8333-333333333333".to_string()),
                        azimuth_in: 180.0,
                        azimuth_out: 180.0,
                        length: 9.0,
                        depth_in: 6.0,
                        depth_out: 6.0,
                        ..Default::default()
                    },
                    stalagmight_legacy::models::ShotData {
                        uuid: Some(shared.to_string()),
                        azimuth_in: 180.0,
                        azimuth_out: 180.0,
                        length: 12.0,
                        depth_in: 6.0,
                        depth_out: 6.0,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            })
            .id;
        let created_at = legacy.created_at.to_rfc3339();
        let bytes =
            stalagmight_legacy::write_v18(&legacy, &stalagmight_legacy::LegacyExtras::default())
                .unwrap();
        std::fs::write(&legacy_path, bytes).unwrap();
        // Delete shot 1 on line_2 so shot 2 splits onto a new line while sharing `shared` with line_1.
        let conn = rusqlite::Connection::open(&legacy_path).unwrap();
        conn.execute(
            "DELETE FROM shots WHERE section_id = ?1 AND sequence_order = 1",
            [line_2],
        )
        .unwrap();
        conn.execute(
            "UPDATE shots SET uuid = ?1 WHERE section_id = ?2 OR (section_id = ?3 AND sequence_order = 2)",
            rusqlite::params![shared, line_1, line_2],
        )
        .unwrap();
        drop(conn);

        let legacy_plnx = dir.path().join("split-dup.plnx");
        let plan = PersistedDivePlanSnapshot {
            origin: Some(StoredAnchor::Legacy(StationKey {
                line_id: line_1,
                anchor: StationAnchor::AfterShot(shared.to_string()),
            })),
            endpoint: Some(StoredAnchor::Legacy(StationKey {
                line_id: line_2,
                anchor: StationAnchor::AfterShot(shared.to_string()),
            })),
            waypoints: Vec::new(),
            diver: default_diver(),
            cylinders: Vec::new(),
            gas_config: GasConfig::default(),
            stage_drop_overrides: Vec::new(),
            marked_points: Vec::new(),
            segments: Vec::new(),
        };
        let plan_id = {
            let store = PlnxStore::open(&legacy_plnx).unwrap();
            store.ensure_identity(&created_at, "SplitDup").unwrap();
            store
                .insert(
                    "Split dup pins",
                    "2026-01-02T03:04:05+00:00",
                    1,
                    &crate::models::disk_names::to_disk_string(&plan).unwrap(),
                )
                .unwrap()
                .id
        };

        let state = open_file(&legacy_path);
        let project = project_of(&state);
        let split_line_id = project
            .lines()
            .iter()
            .find(|l| l.id != line_1 && l.id != line_2)
            .expect("split line must exist")
            .id;

        let before_save = state.load_dive_plan(plan_id).unwrap();
        assert_eq!(
            before_save.snapshot.origin,
            Some(StationRef::new(line_1, 1))
        );
        assert_eq!(
            before_save.snapshot.endpoint,
            Some(StationRef::new(split_line_id, 1)),
            "pin for pre-split line_2 must resolve onto the split piece, not line_1"
        );

        let copied_path = dir.path().join("copied-split.stalx");
        let saved_as = state.execute(Command::SaveProject {
            path: Some(copied_path.clone()),
        });
        assert!(saved_as.success, "{:?}", saved_as.error);
        let reopened_copy = open_file(&copied_path);
        let copy_plans = reopened_copy.list_dive_plans().unwrap();
        assert_eq!(copy_plans.len(), 1);
        let copy_loaded = reopened_copy.load_dive_plan(copy_plans[0].id).unwrap();
        assert_eq!(copy_loaded.stale_ref_count, 0);
        assert_eq!(
            copy_loaded.snapshot.origin,
            Some(StationRef::new(line_1, 1))
        );
        assert_eq!(
            copy_loaded.snapshot.endpoint,
            Some(StationRef::new(split_line_id, 1))
        );

        // In-place migration save on the original legacy file preserves the split pin too.
        let orig_state = open_file(&legacy_path);
        let migrated = orig_state.execute(Command::SaveProject { path: None });
        assert!(migrated.success, "{:?}", migrated.error);
        let reopened = open_file(&legacy_path);
        let loaded = reopened.load_dive_plan(plan_id).unwrap();
        assert_eq!(loaded.stale_ref_count, 0);
        assert_eq!(loaded.snapshot.origin, Some(StationRef::new(line_1, 1)));
        assert_eq!(
            loaded.snapshot.endpoint,
            Some(StationRef::new(split_line_id, 1))
        );
    });
}

#[test]
fn unreadable_plnx_does_not_block_discard_pull_or_open_legacy_delete() {
    use crate::core::state::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
    use crate::core::state::stalx_fixtures::{fixture_link, write_legacy_link_only};
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        // 1. Garbage `.plnx` does not block a SpeleoDB Discard pull.
        let pull_dir = TempDir::new().unwrap();
        let _cache = super::super::speleodb_local_state::TestCacheRoot::set(pull_dir.path());
        let dest = pull_dir.path().join("project.stalx");
        let source = pull_dir.path().join("download.stalx");
        let mut legacy_proj = stalagmight_legacy::LegacyProject::new("Remote".to_string(), None);
        legacy_proj.ensure_shot_uuids();
        let legacy_bytes = stalagmight_legacy::write_v18(
            &legacy_proj,
            &stalagmight_legacy::LegacyExtras::default(),
        )
        .unwrap();
        std::fs::write(&dest, &legacy_bytes).unwrap();
        std::fs::write(&source, &legacy_bytes).unwrap();
        let link = fixture_link("https://example.org", false);
        write_legacy_link_only(&dest, &link);
        let garbage_plnx = pull_dir.path().join("project.plnx");
        std::fs::write(&garbage_plnx, b"not a sqlite database").unwrap();

        let state = AppState::new().unwrap();
        let prepared = state
            .prepare_download(
                &source,
                link.clone(),
                InheritedUndo::Drop,
                &crate::persistence::stalx_v2::DecodeOptions::default(),
            )
            .unwrap();
        state
            .replace_cache_for_session(
                prepared,
                &dest,
                &link.project_id,
                LocalEditsPolicy::Discard,
                state.speleodb_session_generation(),
            )
            .expect("Discard pull must succeed despite garbage project.plnx");
        assert_eq!(
            std::fs::read(&garbage_plnx).unwrap(),
            b"not a sqlite database"
        );

        // 2. Garbage `.plnx` does not block deleting an open legacy project.
        let del_dir = TempDir::new().unwrap();
        let legacy_file = del_dir.path().join("cave.stalx");
        std::fs::write(&legacy_file, &legacy_bytes).unwrap();
        let del_plnx = del_dir.path().join("cave.plnx");
        std::fs::write(&del_plnx, b"corrupt plnx bytes").unwrap();

        let open_state = open_file(&legacy_file);
        let deleted = open_state.delete_project(legacy_file.clone());
        assert!(deleted.success, "{:?}", deleted.error);
        assert!(!legacy_file.exists());
        assert_eq!(std::fs::read(&del_plnx).unwrap(), b"corrupt plnx bytes");
    });
}

#[test]
fn paused_dive_plan_load_across_first_legacy_save_fails_for_retry() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let legacy_path = dir.path().join("paused.stalx");
        let mut p = stalagmight_legacy::LegacyProject::new("Paused".to_string(), None);
        let line_id = p
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Main".to_string()),
                color: "#336699".to_string(),
                shots: vec![
                    stalagmight_legacy::models::ShotData {
                        uuid: Some("aaaa1111-1111-4111-8111-111111111111".to_string()),
                        azimuth_in: 0.0,
                        azimuth_out: 0.0,
                        length: 10.0,
                        depth_in: 5.0,
                        depth_out: 5.0,
                        ..Default::default()
                    },
                    stalagmight_legacy::models::ShotData {
                        uuid: Some("bbbb2222-2222-4222-8222-222222222222".to_string()),
                        azimuth_in: 90.0,
                        azimuth_out: 90.0,
                        length: 10.0,
                        depth_in: 5.0,
                        depth_out: 5.0,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            })
            .id;
        p.lines[0].reverse_parity = true;
        let created_at = p.created_at.to_rfc3339();
        let bytes = stalagmight_legacy::write_v18(&p, &stalagmight_legacy::LegacyExtras::default())
            .unwrap();
        std::fs::write(&legacy_path, bytes).unwrap();
        let plnx_path = legacy_path.with_extension("plnx");
        let pre_migration = PersistedDivePlanSnapshot {
            origin: Some(StoredAnchor::Pair(PlanAnchor {
                line_id,
                a: None,
                b: Some("aaaa1111-1111-4111-8111-111111111111".to_string()),
                after_a: true,
                parity: false,
                parity_b: None,
                terminal_shot_length_bits: Some(10.0_f64.to_bits()),
                station: None,
            })),
            endpoint: None,
            waypoints: Vec::new(),
            diver: default_diver(),
            cylinders: Vec::new(),
            gas_config: GasConfig::default(),
            stage_drop_overrides: Vec::new(),
            marked_points: Vec::new(),
            segments: Vec::new(),
        };
        let plan_id = {
            let store = PlnxStore::open(&plnx_path).unwrap();
            store.ensure_identity(&created_at, "Paused").unwrap();
            store
                .insert(
                    "Pin",
                    "2026-01-02T03:04:05+00:00",
                    1,
                    &crate::models::disk_names::to_disk_string(&pre_migration).unwrap(),
                )
                .unwrap()
                .id
        };

        let state = open_file(&legacy_path);
        // Simulate load_dive_plan reading context and pre-migration snapshot before first save.
        let paused_ctx = state.plnx_context().unwrap();
        assert!(state.with_file(|f| f.legacy_parity.is_some()));
        assert_eq!(
            state.load_dive_plan(plan_id).unwrap().snapshot.origin,
            Some(StationRef::new(line_id, 1))
        );

        let saved = state.execute(Command::SaveProject { path: None });
        assert!(saved.success, "{:?}", saved.error);
        assert!(state.with_file(|f| f.legacy_parity.is_none()));

        let paused_result = state.resolve_in_session(paused_ctx.session_id, pre_migration);
        assert!(
            paused_result.is_err(),
            "paused load across in-place migration must fail instead of resolving without parity"
        );
        let retried = state.load_dive_plan(plan_id).unwrap();
        assert_eq!(retried.stale_ref_count, 0);
        assert_eq!(retried.snapshot.origin, Some(StationRef::new(line_id, 1)));
    });
}

#[test]
fn saving_plan_on_unconverted_legacy_project_survives_external_rename() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let legacy_path = dir.path().join("unconverted.stalx");
        let mut legacy = stalagmight_legacy::LegacyProject::new("OldName".to_string(), None);
        let line_id = legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Line 1".to_string()),
                color: "#336699".to_string(),
                shots: vec![stalagmight_legacy::models::ShotData {
                    azimuth_in: 0.0,
                    azimuth_out: 0.0,
                    length: 10.0,
                    depth_in: 5.0,
                    depth_out: 5.0,
                    ..Default::default()
                }],
                ..Default::default()
            })
            .id;
        legacy.ensure_shot_uuids();
        let bytes =
            stalagmight_legacy::write_v18(&legacy, &stalagmight_legacy::LegacyExtras::default())
                .unwrap();
        std::fs::write(&legacy_path, bytes).unwrap();
        let plnx_path = legacy_path.with_extension("plnx");

        let state = open_file(&legacy_path);
        let mut snap = empty_snapshot();
        snap.origin = Some(StationRef::new(line_id, 0));
        let saved_meta = state
            .save_dive_plan(None, "Before Rename".to_string(), snap)
            .unwrap();
        assert_eq!(
            PlnxStore::probe_owner(&plnx_path)
                .unwrap()
                .unwrap()
                .project_id,
            None,
            "unconverted legacy project must not stamp name-derived project_id into .plnx"
        );
        assert!(state.close_project().success);

        // Simulate an older 0.6.0 build renaming the unconverted SQLite file.
        rusqlite::Connection::open(&legacy_path)
            .unwrap()
            .execute("UPDATE project SET name = 'RenamedExternally'", [])
            .unwrap();

        let reopened = open_file(&legacy_path);
        let listed = reopened.list_dive_plans().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, saved_meta.id);
        assert_eq!(listed[0].name, "Before Rename");
        let loaded = reopened.load_dive_plan(saved_meta.id).unwrap();
        assert_eq!(loaded.snapshot.origin, Some(StationRef::new(line_id, 0)));

        // Converting to v2 stamps the now-stable project_id into .plnx.
        let converted = reopened.execute(Command::SaveProject { path: None });
        assert!(converted.success, "{:?}", converted.error);
        let stable_id = project_of(&reopened).id;
        assert!(stable_id.is_some());
        assert_eq!(
            PlnxStore::probe_owner(&plnx_path)
                .unwrap()
                .unwrap()
                .project_id,
            stable_id
        );
    });
}

#[test]
fn unresolved_parity_dependent_legacy_pair_stays_stale_after_save_and_reopen() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        for save_as in [false, true] {
            let dir = TempDir::new().unwrap();
            let path = dir.path().join("split-terminal.stalx");
            let mut legacy = stalagmight_legacy::LegacyProject::new("SplitTerm".to_string(), None);
            // Legacy A-(u1, 10m)->B was reversed to B->A (reverse_parity = true)
            // and u1 was split into B-(u2, 5m)->M-(u1, 5m)->A.
            let u1 = "11111111-1111-4111-8111-111111111111".to_string();
            let u2 = "22222222-2222-4222-8222-222222222222".to_string();
            let shot = |uuid: String| stalagmight_legacy::models::ShotData {
                azimuth_in: 270.0,
                azimuth_out: 270.0,
                length: 5.0,
                depth_in: 5.0,
                depth_out: 5.0,
                uuid: Some(uuid),
                ..Default::default()
            };
            let line_id = legacy
                .add_line(stalagmight_legacy::models::LineData {
                    name: Some("Line 1".to_string()),
                    color: "#336699".to_string(),
                    shots: vec![shot(u2), shot(u1.clone())],
                    ..Default::default()
                })
                .id;
            legacy.lines[0].reverse_parity = true;
            let created_at = legacy.created_at.to_rfc3339();
            std::fs::write(
                &path,
                stalagmight_legacy::write_v18(
                    &legacy,
                    &stalagmight_legacy::LegacyExtras::default(),
                )
                .unwrap(),
            )
            .unwrap();

            // 0.6.0 pin on terminal B before the reverse + split (a = u1, parity = false, len = 10m).
            let persisted = PersistedDivePlanSnapshot {
                origin: Some(StoredAnchor::Pair(PlanAnchor {
                    line_id,
                    a: Some(u1),
                    b: None,
                    after_a: true,
                    parity: false,
                    parity_b: None,
                    terminal_shot_length_bits: Some(10.0_f64.to_bits()),
                    station: None,
                })),
                endpoint: None,
                waypoints: Vec::new(),
                diver: default_diver(),
                cylinders: Vec::new(),
                gas_config: GasConfig::default(),
                stage_drop_overrides: Vec::new(),
                marked_points: Vec::new(),
                segments: Vec::new(),
            };
            let plan_id = {
                let store = PlnxStore::open(&path.with_extension("plnx")).unwrap();
                store.ensure_identity(&created_at, "SplitTerm").unwrap();
                store
                    .insert(
                        "Pin B",
                        "2026-01-02T03:04:05+00:00",
                        2,
                        &crate::models::disk_names::to_disk_string(&persisted).unwrap(),
                    )
                    .unwrap()
                    .id
            };

            let state = open_file(&path);
            let before_save = state.load_dive_plan(plan_id).unwrap();
            assert_eq!(before_save.snapshot.origin, None);
            assert_eq!(before_save.stale_ref_count, 1);

            let reopen_path = if save_as {
                dir.path().join("split-terminal-copy.stalx")
            } else {
                path.clone()
            };
            let saved = state.execute(Command::SaveProject {
                path: save_as.then(|| reopen_path.clone()),
            });
            assert!(saved.success, "{:?}", saved.error);

            let reopened = open_file(&reopen_path);
            assert!(reopened.with_file(|f| f.legacy_parity.is_none()));
            let after_reopen = reopened.load_dive_plan(plan_id).unwrap();
            assert_eq!(
                after_reopen.snapshot.origin, None,
                "unresolved parity-dependent pair must stay stale instead of binding to opposite end"
            );
            assert_eq!(after_reopen.stale_ref_count, 1);
        }
    });
}

#[test]
fn unstamped_populated_plnx_is_refused_by_all_plan_commands() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let (project, line) = one_line(2);
        let state = saved_state(&dir, project);
        let plnx = dir.path().join("cave.plnx");

        let plan_id = {
            let store = PlnxStore::open(&plnx).unwrap();
            let snap = PersistedDivePlanSnapshot {
                origin: Some(StoredAnchor::Legacy(StationKey::positional(line, 0))),
                endpoint: None,
                waypoints: Vec::new(),
                diver: default_diver(),
                cylinders: Vec::new(),
                gas_config: GasConfig::default(),
                stage_drop_overrides: Vec::new(),
                marked_points: Vec::new(),
                segments: Vec::new(),
            };
            store
                .insert(
                    "Orphan",
                    "2026-01-02T03:04:05+00:00",
                    2,
                    &crate::models::disk_names::to_disk_string(&snap).unwrap(),
                )
                .unwrap()
                .id
        };
        let bytes_before = std::fs::read(&plnx).unwrap();

        assert!(
            state.list_dive_plans().unwrap().is_empty(),
            "list must not surface plans from an unstamped populated .plnx"
        );
        assert!(state.load_dive_plan(plan_id).is_err());
        assert!(state
            .save_dive_plan(None, "New".to_string(), empty_snapshot())
            .is_err());
        assert!(state.delete_dive_plan(plan_id).is_err());
        assert_eq!(
            std::fs::read(&plnx).unwrap(),
            bytes_before,
            "all CRUD commands must leave an unstamped populated .plnx untouched"
        );
    });
}

#[test]
fn idless_v2_cache_replacement_preserves_plans_through_save_and_reopen() {
    use crate::core::state::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
    use crate::core::state::stalx_fixtures::{fixture_link, write_v2_project};
    use crate::persistence::stalx_v2::DecodeOptions;

    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let cache = dir.path().join("cache");
        let _cache_root = super::super::speleodb_local_state::TestCacheRoot::set(&cache);
        let link = fixture_link("https://example.org/", false);
        let dest = cache.join(&link.project_id).join("project.stalx");
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();

        let (mut outgoing, line_id) = one_line(2);
        let id_x = outgoing.id.clone().expect("initial uuid X");
        write_v2_project(&dest, &outgoing, Some(&link));

        // Save an owned plan stamped with UUID X.
        let state = open_file(&dest);
        let mut snap = empty_snapshot();
        snap.origin = Some(StationRef::new(line_id, 0));
        snap.endpoint = Some(StationRef::new(line_id, 2));
        let plan_id = state
            .save_dive_plan(None, "Cached Plan".to_string(), snap.clone())
            .unwrap()
            .id;
        let plnx = dest.with_extension("plnx");
        assert_eq!(
            PlnxStore::probe_owner(&plnx).unwrap().unwrap().project_id,
            Some(id_x)
        );
        assert!(state.close_project().success);

        // Replace same-lineage cache with an ID-less v2 revision (`project.id == None`).
        let source = dir.path().join("idless-incoming.stalx");
        outgoing.id = None;
        write_v2_project(&source, &outgoing, Some(&link));
        let prepared = state
            .prepare_download(
                &source,
                link.clone(),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .unwrap();
        assert!(prepared.project.id.is_none());
        state
            .replace_cache_for_session(
                prepared,
                &dest,
                &link.project_id,
                LocalEditsPolicy::Discard,
                state.speleodb_session_generation(),
            )
            .unwrap();

        // Open, verify plans load, perform an ordinary save (mints UUID Y), then reopen.
        let after_replace = open_file(&dest);
        assert!(project_of(&after_replace).id.is_none());
        assert_eq!(after_replace.list_dive_plans().unwrap().len(), 1);
        let loaded_before_save = after_replace.load_dive_plan(plan_id).unwrap();
        assert_eq!(loaded_before_save.stale_ref_count, 0);
        assert_eq!(
            loaded_before_save.snapshot.origin,
            Some(StationRef::new(line_id, 0))
        );

        let saved = after_replace.save_project(None);
        assert!(saved.success, "{:?}", saved.error);
        let id_y = project_of(&after_replace)
            .id
            .expect("ordinary save mints UUID Y");
        assert_eq!(
            PlnxStore::probe_owner(&plnx).unwrap().unwrap().project_id,
            Some(id_y.clone()),
            "ordinary save must re-stamp owned .plnx with the newly minted project UUID"
        );
        assert!(after_replace.close_project().success);

        let reopened = open_file(&dest);
        assert_eq!(project_of(&reopened).id, Some(id_y));
        assert_eq!(reopened.list_dive_plans().unwrap().len(), 1);
        let loaded = reopened.load_dive_plan(plan_id).unwrap();
        assert_eq!(loaded.stale_ref_count, 0);
        assert_eq!(loaded.snapshot.origin, Some(StationRef::new(line_id, 0)));
        let second = reopened
            .save_dive_plan(None, "After Save".to_string(), snap)
            .unwrap();
        assert_eq!(reopened.list_dive_plans().unwrap().len(), 2);
        assert_eq!(
            reopened.load_dive_plan(second.id).unwrap().meta.name,
            "After Save"
        );
    });
}

#[test]
fn converted_v2_cache_with_legacy_parity_does_not_adopt_foreign_uuid_plnx_sharing_created_at() {
    use crate::core::state::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
    use crate::core::state::stalx_fixtures::{fixture_link, write_v2_project};
    use crate::persistence::stalx_v2::DecodeOptions;

    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let cache = dir.path().join("cache");
        let _cache_root = super::super::speleodb_local_state::TestCacheRoot::set(&cache);
        let link = fixture_link("https://example.org/", false);
        let dest = cache.join(&link.project_id).join("project.stalx");
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();

        let (initial, _) = one_line(2);
        write_v2_project(&dest, &initial, Some(&link));
        let state = open_file(&dest);

        // Prepare a legacy download whose created_at matches a foreign UUID-stamped `.plnx`.
        let legacy_src = dir.path().join("legacy-rev.stalx");
        let mut legacy = stalagmight_legacy::LegacyProject::new("RemoteCave".to_string(), None);
        let line_id = legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Main".to_string()),
                color: "#336699".to_string(),
                shots: vec![stalagmight_legacy::models::ShotData {
                    azimuth_in: 90.0,
                    azimuth_out: 90.0,
                    length: 10.0,
                    depth_in: 5.0,
                    depth_out: 5.0,
                    ..Default::default()
                }],
                ..Default::default()
            })
            .id;
        legacy.ensure_shot_uuids();
        let shared_created_at = legacy.created_at.to_rfc3339();
        std::fs::write(
            &legacy_src,
            stalagmight_legacy::write_v18(&legacy, &stalagmight_legacy::LegacyExtras::default())
                .unwrap(),
        )
        .unwrap();

        // Plant a foreign UUID-stamped `.plnx` sharing `created_at`.
        let plnx = dest.with_extension("plnx");
        let foreign_id = "ffffffff-ffff-4fff-8fff-ffffffffffff".to_string();
        let foreign_owner = crate::persistence::plnx::PlanOwner {
            project_id: Some(foreign_id.clone()),
            created_at: shared_created_at,
        };
        {
            let store = PlnxStore::open(&plnx).unwrap();
            store.bind_owner(&foreign_owner, "ForeignProject").unwrap();
            let snap = PersistedDivePlanSnapshot {
                origin: Some(StoredAnchor::Legacy(StationKey::positional(line_id, 0))),
                endpoint: None,
                waypoints: Vec::new(),
                diver: default_diver(),
                cylinders: Vec::new(),
                gas_config: GasConfig::default(),
                stage_drop_overrides: Vec::new(),
                marked_points: Vec::new(),
                segments: Vec::new(),
            };
            store
                .insert(
                    "Foreign Plan",
                    "2026-01-02T03:04:05+00:00",
                    2,
                    &crate::models::disk_names::to_disk_string(&snap).unwrap(),
                )
                .unwrap();
        }
        let foreign_bytes_before = std::fs::read(&plnx).unwrap();

        // In-place legacy reload leaves a converted V2 cache file that retains `legacy_parity`.
        let consent = {
            let _proj = state.project.lock().unwrap();
            state.open_project_token_locked()
        };
        let prepared = state
            .prepare_download(
                &legacy_src,
                link.clone(),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .unwrap();
        let expected = state
            .guard_replace(&link.project_id, &dest, LocalEditsPolicy::Discard)
            .unwrap();
        state
            .open_project_download(prepared, dest.clone(), consent, false, expected)
            .unwrap();
        assert!(state.with_file(|f| {
            f.origin == super::super::open_file::FileOrigin::V2 && f.legacy_parity.is_some()
        }));

        // Ordinary Save must NOT adopt or rewrite the foreign UUID-stamped `.plnx`.
        state.set_edit_enabled(true);
        let saved = state.save_project(None);
        assert!(saved.success, "{:?}", saved.error);
        assert_eq!(
            PlnxStore::probe_owner(&plnx).unwrap().unwrap().project_id,
            Some(foreign_id),
            "converted V2 cache must not hijack a foreign UUID-stamped .plnx sharing created_at"
        );
        assert_eq!(std::fs::read(&plnx).unwrap(), foreign_bytes_before);
    });
}

#[test]
fn viewing_legacy_revision_with_fewer_shots_preserves_v2_tip_pin_after_reopen() {
    use crate::core::state::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
    use crate::core::state::stalx_fixtures::fixture_link;
    use crate::persistence::stalx_v2::DecodeOptions;

    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let cache = dir.path().join("cache");
        let _cache_root = super::super::speleodb_local_state::TestCacheRoot::set(&cache);
        let link = fixture_link("https://example.org/", false);
        let dest = cache.join(&link.project_id).join("project.stalx");
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();

        // Build legacy R0 (1 shot) and derive a v2 tip (2 shots) from it so both share identity.
        let r0_path = dir.path().join("legacy-r0.stalx");
        let mut legacy = stalagmight_legacy::LegacyProject::new("TipCave".to_string(), None);
        let u1 = "11111111-1111-4111-8111-111111111111".to_string();
        let line_id = legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Main".to_string()),
                color: "#336699".to_string(),
                shots: vec![stalagmight_legacy::models::ShotData {
                    azimuth_in: 90.0,
                    azimuth_out: 90.0,
                    length: 10.0,
                    depth_in: 5.0,
                    depth_out: 5.0,
                    uuid: Some(u1),
                    ..Default::default()
                }],
                ..Default::default()
            })
            .id;
        std::fs::write(
            &r0_path,
            stalagmight_legacy::write_v18(&legacy, &stalagmight_legacy::LegacyExtras::default())
                .unwrap(),
        )
        .unwrap();

        // Install R0 as cache, add a second shot, and save to produce the v2 tip.
        let setup = AppState::new().unwrap();
        let prep_r0 = setup
            .prepare_download(
                &r0_path,
                link.clone(),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .unwrap();
        setup
            .replace_cache_for_session(
                prep_r0,
                &dest,
                &link.project_id,
                LocalEditsPolicy::Discard,
                setup.speleodb_session_generation(),
            )
            .unwrap();
        let tip_state = open_file(&dest);
        tip_state.set_edit_enabled(true);
        let added = tip_state.execute(Command::CreateShot {
            line_id,
            shot: shot(90.0, 12.0),
            after_shot_id: None,
            before_shot_id: None,
        });
        assert!(added.success, "{:?}", added.error);
        assert!(tip_state.save_project(None).success);
        let tip_source = dir.path().join("v2-tip.stalx");
        std::fs::copy(&dest, &tip_source).unwrap();
        assert!(tip_state.close_project().success);

        // Install the v2 tip cleanly into the cache (as after a push/pull).
        let prep_tip = setup
            .prepare_download(
                &tip_source,
                link.clone(),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .unwrap();
        setup
            .replace_cache_for_session(
                prep_tip,
                &dest,
                &link.project_id,
                LocalEditsPolicy::Discard,
                setup.speleodb_session_generation(),
            )
            .unwrap();
        let tip_state = open_file(&dest);

        // Save a dive plan pinned on the second shot's endpoint (station 2) on the v2 tip.
        let mut snap = empty_snapshot();
        snap.origin = Some(StationRef::new(line_id, 0));
        snap.endpoint = Some(StationRef::new(line_id, 2));
        let plan_id = tip_state
            .save_dive_plan(None, "Tip Pin".to_string(), snap)
            .unwrap()
            .id;

        // View legacy R0 (one fewer shot) via the View revision-swap path (`editing = false`).
        let binding = tip_state.speleodb_swap_binding().unwrap();
        let mut view_link = link.clone();
        view_link.base_commit_sha = Some("0000000".to_string());
        tip_state
            .speleodb_swap_in_revision(
                (&r0_path, "0000000"),
                &dest,
                view_link,
                (LocalEditsPolicy::Protect, InheritedUndo::Drop),
                binding,
                false,
                None,
            )
            .unwrap();
        assert_eq!(project_of(&tip_state).line(line_id).unwrap().shots.len(), 1);
        assert!(tip_state.close_project().success);

        // Fresh AppState opens cache (currently R0) and returns to the v2 tip.
        let fresh = open_file(&dest);
        let return_binding = fresh.speleodb_swap_binding().unwrap();
        fresh
            .speleodb_swap_in_revision(
                (&tip_source, "abc123"),
                &dest,
                link,
                (LocalEditsPolicy::Protect, InheritedUndo::Drop),
                return_binding,
                false,
                None,
            )
            .unwrap();

        let loaded = fresh.load_dive_plan(plan_id).unwrap();
        assert_eq!(loaded.stale_ref_count, 0);
        assert_eq!(loaded.snapshot.origin, Some(StationRef::new(line_id, 0)));
        assert_eq!(loaded.snapshot.endpoint, Some(StationRef::new(line_id, 2)));
    });
}

#[test]
fn upstream_reversed_two_shot_line_marks_endpoints_stale_instead_of_collapsing_to_middle() {
    use crate::core::state::speleodb_cache::{InheritedUndo, LocalEditsPolicy};
    use crate::core::state::stalx_fixtures::fixture_link;
    use crate::persistence::stalx_v2::DecodeOptions;

    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let cache = dir.path().join("cache");
        let _cache_root = super::super::speleodb_local_state::TestCacheRoot::set(&cache);
        let link = fixture_link("https://example.org/", false);
        let dest = cache.join(&link.project_id).join("project.stalx");
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();

        let u_a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".to_string();
        let u_b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".to_string();
        let make_shot = |uuid: &str, az: f64| stalagmight_legacy::models::ShotData {
            azimuth_in: az,
            azimuth_out: az,
            length: 10.0,
            depth_in: 5.0,
            depth_out: 5.0,
            uuid: Some(uuid.to_string()),
            ..Default::default()
        };

        // Initial legacy revision with line [A, B].
        let mut out_legacy = stalagmight_legacy::LegacyProject::new("RevCave".to_string(), None);
        let line_id = out_legacy
            .add_line(stalagmight_legacy::models::LineData {
                name: Some("Main".to_string()),
                color: "#336699".to_string(),
                shots: vec![make_shot(&u_a, 90.0), make_shot(&u_b, 90.0)],
                ..Default::default()
            })
            .id;
        let out_src = dir.path().join("rev-ab.stalx");
        std::fs::write(
            &out_src,
            stalagmight_legacy::write_v18(
                &out_legacy,
                &stalagmight_legacy::LegacyExtras::default(),
            )
            .unwrap(),
        )
        .unwrap();

        // Upstream reversed legacy revision with line [B, A] and same created_at.
        let mut in_legacy = stalagmight_legacy::LegacyProject::new("RevCave".to_string(), None);
        in_legacy.created_at = out_legacy.created_at;
        in_legacy.add_line(stalagmight_legacy::models::LineData {
            name: Some("Main".to_string()),
            color: "#336699".to_string(),
            shots: vec![make_shot(&u_b, 270.0), make_shot(&u_a, 270.0)],
            ..Default::default()
        });
        in_legacy.lines[0].reverse_parity = true;
        let in_src = dir.path().join("rev-ba.stalx");
        std::fs::write(
            &in_src,
            stalagmight_legacy::write_v18(&in_legacy, &stalagmight_legacy::LegacyExtras::default())
                .unwrap(),
        )
        .unwrap();

        // Install [A, B] into cache, save a dive plan pinning start (0), middle (1), and end (2).
        let state = AppState::new().unwrap();
        let prep_out = state
            .prepare_download(
                &out_src,
                link.clone(),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .unwrap();
        state
            .replace_cache_for_session(
                prep_out,
                &dest,
                &link.project_id,
                LocalEditsPolicy::Discard,
                state.speleodb_session_generation(),
            )
            .unwrap();
        let opened = open_file(&dest);
        let mut snap = empty_snapshot();
        snap.origin = Some(StationRef::new(line_id, 0));
        snap.waypoints = vec![StationRef::new(line_id, 1)];
        snap.endpoint = Some(StationRef::new(line_id, 2));
        let plan_id = opened
            .save_dive_plan(None, "Endpoints".to_string(), snap)
            .unwrap()
            .id;
        assert!(opened.close_project().success);

        // Replace cache with upstream reversed [B, A].
        let prep_in = state
            .prepare_download(
                &in_src,
                link.clone(),
                InheritedUndo::Drop,
                &DecodeOptions::default(),
            )
            .unwrap();
        state
            .replace_cache_for_session(
                prep_in,
                &dest,
                &link.project_id,
                LocalEditsPolicy::Discard,
                state.speleodb_session_generation(),
            )
            .unwrap();

        // Reopen in a fresh AppState: both endpoints must be stale rather than collapsing to 1,
        // while the interior station between A and B remains on station 1.
        let reopened = open_file(&dest);
        let loaded = reopened.load_dive_plan(plan_id).unwrap();
        assert_eq!(loaded.snapshot.origin, None);
        assert_eq!(loaded.snapshot.endpoint, None);
        assert_eq!(loaded.snapshot.waypoints, vec![StationRef::new(line_id, 1)]);
        assert_eq!(loaded.stale_ref_count, 2);
    });
}
