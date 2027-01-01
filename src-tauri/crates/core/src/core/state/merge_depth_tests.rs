//! What a merge does to depths and positions, said before and after it
//! (demo issue I-4). The Merge dialog's preview (`check_merge_connectivity`)
//! names the piece that moves and how far, and, when the two stations' depths
//! differ by more than `JUNCTION_DEPTH_SPREAD_M`, the depths and the joined
//! station's; that joined depth is what the merge then makes and what 0.6.0
//! made (the frozen crate: the mean of every reading, not of the two
//! stations). A junction whose readings disagree is listed in the Warnings
//! tab, advisory and ignorable. Synthetic data only.

use std::path::{Path, PathBuf};

use chrono::Utc;
use tempfile::TempDir;

use super::legacy_fixture_kit::{frozen, old, slot, write_legacy_file, Legacy};
use super::AppState;
use crate::core::Command;
use crate::models::survey::{ClosureStrategy, LineMeta, Project, StartAt};
use crate::models::{
    LineId, ProjectWarning, ShotData, StationRef, JUNCTION_DEPTH_SPREAD, JUNCTION_DEPTH_SPREAD_M,
    JUNCTION_DEPTH_SPREAD_START,
};
use crate::persistence::stalx_v2::{self, Extras, Mode};
use crate::persistence::ResolvedWarning;

const TOL: f64 = 1e-9;

fn shot(azimuth: f64, length: f64, depth_in: f64, depth_out: f64) -> ShotData {
    ShotData {
        azimuth_in: azimuth,
        azimuth_out: azimuth,
        length,
        depth_in,
        depth_out,
        ..ShotData::default()
    }
}

fn open(path: &Path) -> AppState {
    let state = AppState::new().expect("state");
    let opened = state.execute(Command::OpenProject {
        path: path.to_path_buf(),
    });
    assert!(opened.success, "{:?}", opened.error);
    state
}

/// `p` written as a version 2 file in `dir` and opened.
fn open_v2(dir: &Path, p: &Project) -> AppState {
    assert!(p.validate().is_empty(), "setup: {:?}", p.validate());
    let path: PathBuf = dir.join("survey.stalx");
    let bytes = stalx_v2::encode(p, &Extras::default(), Mode::Normal).expect("encode");
    std::fs::write(&path, bytes).expect("write");
    open(&path)
}

/// The depth the open project shows at `slot`.
fn depth_at(state: &AppState, slot: StationRef) -> f64 {
    let project = state.get_project_state().expect("a project");
    project
        .stations_wire(&project.raw_positions())
        .iter()
        .find(|s| s.station_ref == slot)
        .map(|s| s.coordinates.z)
        .expect("the slot is shown")
}

fn merge(state: &AppState, a: StationRef, b: StationRef) {
    let merged = state.execute(Command::MergeStations {
        station_a: a,
        station_b: b,
        keep: None,
        renames: None,
    });
    assert!(merged.success, "{:?}", merged.error);
}

/// B: two shots north whose middle station B:1 reads 15.0 m on both; C: one
/// shot east from a free start reading 4.0 m. Merging C:0 onto B:1 joins
/// three readings: 0.6.0 took their mean (11.333 m), not the mean of the two
/// stations' depths (9.5 m). The preview says what the merge then makes, and
/// both are 0.6.0's figure. Injection: make the preview average the two
/// stations' depths and it reads 9.5 m against 0.6.0's 11.333 m.
#[test]
fn the_previewed_merged_depth_is_the_one_the_merge_and_0_6_0_make() {
    crate::app_dirs::init_for_test();
    let dir = TempDir::new().expect("dir");
    let mut legacy = Legacy::new("Depths".to_owned(), None);
    let mut add = |shots: Vec<ShotData>| {
        legacy
            .add_line(old::LineData {
                shots: shots.iter().map(frozen).collect(),
                quality: 1.0,
                ..Default::default()
            })
            .id
    };
    let b = add(vec![
        shot(0.0, 10.0, 0.0, 15.0),
        shot(0.0, 10.0, 15.0, 20.0),
    ]);
    let c = add(vec![shot(90.0, 10.0, 4.0, 6.0)]);
    let path = dir.path().join("depths.stalx");
    write_legacy_file(&path, &legacy);

    // 0.6.0's merge of the same pair, in the frozen model.
    let mut merged_060 = legacy.clone();
    merged_060
        .merge_stations(slot(c, 0), slot(b, 1))
        .expect("0.6.0 merges");
    let z_060 = merged_060
        .compute_station_coordinates()
        .iter()
        .find(|s| s.station_ref == slot(b, 1))
        .map(|s| s.coordinates.z)
        .expect("0.6.0 shows B:1");
    assert!((z_060 - 34.0 / 3.0).abs() < TOL, "{z_060}");

    let state = open(&path);
    state.upgrade_if_awaiting();
    let (c0, b1) = (StationRef::new(c, 0), StationRef::new(b, 1));
    let check = state.check_merge_connectivity(c0, b1).expect("a check");
    assert!(check.can_merge);
    let preview = check.merge_preview.expect("a merge preview");
    let depths = preview.depths.expect("4.0 m and 15.0 m differ");
    assert!((depths.a_m - 4.0).abs() < TOL, "{depths:?}");
    assert!((depths.b_m - 15.0).abs() < TOL, "{depths:?}");
    assert!(
        (depths.joined_m - z_060).abs() < TOL,
        "{depths:?} vs {z_060}"
    );

    merge(&state, c0, b1);
    assert!((depth_at(&state, b1) - z_060).abs() < TOL);
}

/// Two free pieces: A runs east 2 x 10 m from (0, 0) at 2.0 m, B north
/// 2 x 5 m from (100, 50). Merging A:2 with B:0 moves A (neither is placed by
/// a datum, so the first pick's piece moves) by (80, 50) onto B:0, and the
/// preview says so: A's lines, the distance, the station it joins. Depths
/// within the threshold are not mentioned; past it they are. Injection:
/// measure the shift from the stationary piece and it reads 0 m.
#[test]
fn the_merge_preview_says_which_piece_moves_how_far_and_onto_what() {
    crate::app_dirs::init_for_test();
    let mut p = Project::new("Pieces", None);
    let a = p
        .add_line(
            LineMeta::default(),
            StartAt::New,
            vec![shot(90.0, 10.0, 2.0, 2.0), shot(90.0, 10.0, 2.0, 2.0)],
        )
        .expect("A");
    let b = p
        .add_line(
            LineMeta::default(),
            StartAt::New,
            vec![shot(0.0, 5.0, 2.4, 2.4), shot(0.0, 5.0, 2.4, 2.4)],
        )
        .expect("B");
    for (line, xy) in [(a, [0.0, 0.0]), (b, [100.0, 50.0])] {
        let start = p.line(line).expect("line").start;
        p.set_placement(start, xy[0], xy[1]).expect("placement");
    }
    let dir = TempDir::new().expect("dir");
    let state = open_v2(dir.path(), &p);
    let (a2, b0) = (StationRef::new(a, 2), StationRef::new(b, 0));

    let preview = state
        .check_merge_connectivity(a2, b0)
        .expect("a check")
        .merge_preview
        .expect("a merge preview");
    assert_eq!(preview.moving_line_ids, vec![a]);
    assert_eq!(preview.joins, b0);
    assert!(
        (preview.shift_m - 80.0_f64.hypot(50.0)).abs() < 1e-6,
        "{preview:?}"
    );
    assert_eq!(preview.depths, None, "0.4 m apart: within the threshold");
    // Read-only: the check changed nothing.
    assert!(!state.has_unsaved_changes());

    // Past the threshold the depths are said.
    let deeper = state.execute(Command::UpdateShot {
        line_id: b,
        shot_id: state
            .get_project_state()
            .expect("project")
            .line(b)
            .expect("B")
            .shots[0]
            .id,
        updates: crate::models::ShotUpdates {
            depth_in: Some(2.0 + JUNCTION_DEPTH_SPREAD_M + 0.1),
            ..crate::models::ShotUpdates::default()
        },
    });
    assert!(deeper.success, "{:?}", deeper.error);
    let depths = state
        .check_merge_connectivity(a2, b0)
        .expect("a check")
        .merge_preview
        .and_then(|m| m.depths)
        .expect("0.6 m apart");
    assert!((depths.a_m - 2.0).abs() < TOL && (depths.b_m - 2.6).abs() < TOL);
    assert!((depths.joined_m - 2.3).abs() < TOL, "{depths:?}");
}

/// The warnings of the open project with `code`.
fn of_code(state: &AppState, code: &str) -> Vec<ProjectWarning> {
    state
        .open_project_warnings()
        .into_iter()
        .filter(|w| w.code == code)
        .collect()
}

/// After a merge of stations reading 15.0 m and 4.0 m the junction is listed
/// in the Warnings tab (advisory), naming it and its readings, on the shot
/// arriving at it; an Ignore hides it, and readings within the threshold
/// raise none. A junction every line starts at hangs it on a leaving shot,
/// under its own code. Injection: drop `junction_depth_spread_warnings` from
/// `project_warnings` and no row appears.
#[test]
fn a_junction_whose_readings_disagree_is_a_warning() {
    crate::app_dirs::init_for_test();
    let mut p = Project::new("Junction", None);
    let far: LineId = p
        .add_line(
            LineMeta {
                name: Some("Far Room".to_owned()),
                ..LineMeta::default()
            },
            StartAt::New,
            vec![shot(0.0, 10.0, 10.0, 14.0), shot(0.0, 10.0, 14.0, 15.0)],
        )
        .expect("Far Room");
    let up = p
        .add_line(
            LineMeta {
                name: Some("Upstream".to_owned()),
                ..LineMeta::default()
            },
            StartAt::New,
            vec![shot(90.0, 10.0, 4.0, 5.0)],
        )
        .expect("Upstream");
    for (line, xy) in [(far, [0.0, 0.0]), (up, [50.0, 50.0])] {
        let start = p.line(line).expect("line").start;
        p.set_placement(start, xy[0], xy[1]).expect("placement");
    }
    let dir = TempDir::new().expect("dir");
    let state = open_v2(dir.path(), &p);
    assert!(of_code(&state, JUNCTION_DEPTH_SPREAD).is_empty());

    merge(&state, StationRef::new(up, 0), StationRef::new(far, 2));
    let rows = of_code(&state, JUNCTION_DEPTH_SPREAD);
    assert_eq!(rows.len(), 1, "{:?}", state.open_project_warnings());
    let row = &rows[0];
    assert_eq!((row.line_id, row.shot_index), (far, 1), "the arriving shot");
    assert_eq!(row.datum_station_index, Some(2), "Go to station finds it");
    assert!(!row.is_resolved);
    assert_eq!(row.severity, crate::models::WarningSeverity::Warning);
    assert!(
        row.message.contains("Far Room / 2")
            && row.message.contains("differ by 11.0 m (4.0 m to 15.0 m)")
            && row.message.contains("their mean, 9.5 m"),
        "{}",
        row.message
    );
    // RS-PROSE: the junction is a station part, with its line.
    let parts = row
        .message_parts
        .as_deref()
        .expect("the message names the junction");
    assert_eq!(crate::models::prose::plain(parts), row.message);
    assert!(parts.iter().any(|part| matches!(
        part,
        crate::models::ProsePart::Station(s)
            if s.text == "Far Room / 2" && s.line_id == Some(far) && s.name == "2"
    )));

    state
        .save_resolved_warning_gated(&ResolvedWarning {
            line_id: row.line_id,
            shot_id: row.shot_id,
            warning_code: row.code.clone(),
            resolved_at: Utc::now(),
            resolved_comment: None,
            shot_uuid: row.shot_uuid.clone(),
        })
        .expect("an advisory warning is ignorable");
    assert!(of_code(&state, JUNCTION_DEPTH_SPREAD)[0].is_resolved);

    // Two lines that both START at one station, readings 1 m apart: no shot
    // arrives there, so the row is on a leaving shot under the `_START` code.
    let mut p = Project::new("Starts", None);
    let main = p
        .add_line(
            LineMeta::default(),
            StartAt::New,
            vec![shot(0.0, 10.0, 3.0, 3.0)],
        )
        .expect("main");
    let hub = p.line(main).expect("main").start;
    p.set_placement(hub, 0.0, 0.0).expect("placement");
    let side = p
        .add_line(
            LineMeta::default(),
            StartAt::Station(hub),
            vec![shot(90.0, 10.0, 4.0, 4.0)],
        )
        .expect("side");
    let dir = TempDir::new().expect("dir");
    let state = open_v2(dir.path(), &p);
    let rows = of_code(&state, JUNCTION_DEPTH_SPREAD_START);
    assert_eq!(rows.len(), 1, "{:?}", state.open_project_warnings());
    assert_eq!(
        (rows[0].shot_index, rows[0].datum_station_index),
        (0, Some(0))
    );
    assert!([main, side].contains(&rows[0].line_id));

    // Readings within the threshold: nothing.
    let mut p = Project::new("Close", None);
    let main = p
        .add_line(
            LineMeta::default(),
            StartAt::New,
            vec![shot(0.0, 10.0, 3.0, 3.0)],
        )
        .expect("main");
    let hub = p.line(main).expect("main").start;
    p.set_placement(hub, 0.0, 0.0).expect("placement");
    p.add_line(
        LineMeta::default(),
        StartAt::Station(hub),
        vec![shot(90.0, 10.0, 3.0 + JUNCTION_DEPTH_SPREAD_M, 3.0)],
    )
    .expect("side");
    let dir = TempDir::new().expect("dir");
    let state = open_v2(dir.path(), &p);
    assert!(of_code(&state, JUNCTION_DEPTH_SPREAD_START).is_empty());
    assert!(of_code(&state, JUNCTION_DEPTH_SPREAD).is_empty());
}

/// Demo finding V-2: merging onto a station that is already a junction. Main
/// ends at Main:2 reading 12.5 m, Far (12.5 m at Far:0) is already merged
/// there, and Up:0 reads 4.0 m. The joined station takes the mean of THREE
/// readings (9.667 m), so the preview lists every one by its line, Up's first
/// (station A), then Main's (station B) and Far's, and says Main:2 is already
/// where Main and Far meet. Injection: list only the two picked stations'
/// depths (4.0 m and 12.5 m, whose mean is 8.25 m) and the readings do not
/// add up to the joined depth.
#[test]
fn a_merge_onto_a_junction_lists_every_reading_and_says_it_is_one() {
    crate::app_dirs::init_for_test();
    let mut p = Project::new("Junction depths", None);
    let add = |p: &mut Project, shots: Vec<ShotData>, xy: [f64; 2]| {
        let line = p
            .add_line(LineMeta::default(), StartAt::New, shots)
            .expect("line");
        let start = p.line(line).expect("line").start;
        p.set_placement(start, xy[0], xy[1]).expect("placement");
        line
    };
    let main = add(
        &mut p,
        vec![shot(0.0, 10.0, 2.0, 8.0), shot(0.0, 10.0, 8.0, 12.5)],
        [0.0, 0.0],
    );
    let far = add(&mut p, vec![shot(90.0, 10.0, 12.5, 14.0)], [100.0, 0.0]);
    let up = add(&mut p, vec![shot(270.0, 10.0, 4.0, 3.0)], [-100.0, 0.0]);
    let dir = TempDir::new().expect("dir");
    let state = open_v2(dir.path(), &p);
    let (main2, far0, up0) = (
        StationRef::new(main, 2),
        StationRef::new(far, 0),
        StationRef::new(up, 0),
    );
    merge(&state, far0, main2);

    let preview = state
        .check_merge_connectivity(up0, main2)
        .expect("a check")
        .merge_preview
        .expect("a merge preview");
    let depths = preview.depths.expect("4.0 m and 12.5 m differ");
    let readings: Vec<(LineId, f64)> = depths
        .readings
        .iter()
        .map(|r| (r.line_id, r.depth_m))
        .collect();
    assert_eq!(readings, vec![(up, 4.0), (main, 12.5), (far, 12.5)]);
    let mean = readings.iter().map(|(_, d)| d).sum::<f64>() / readings.len() as f64;
    assert!((depths.joined_m - mean).abs() < TOL, "{depths:?}");
    assert!((depths.joined_m - 29.0 / 3.0).abs() < TOL, "{depths:?}");
    assert_eq!(
        preview.junctions,
        vec![crate::models::MergeJunction {
            station: main2,
            line_ids: vec![main, far],
        }]
    );

    merge(&state, up0, main2);
    assert!((depth_at(&state, main2) - depths.joined_m).abs() < TOL);

    // Two plain stations: no junction to mention.
    let preview = state
        .check_merge_connectivity(StationRef::new(main, 0), StationRef::new(far, 1))
        .ok()
        .and_then(|c| c.merge_preview);
    assert!(preview.is_none_or(|m| m.junctions.is_empty()));
}

/// A snapped (`Move` aligned) or rigidly tied (`Tie`) neighbour participates in
/// the displayed mean depth, so the spread warning must cover the same aligned
/// tie group. West (4, 4 at West/1) merged with North (7 at North/0), aligned
/// to East (19 at East/1), has mean 8.5 m and range 4.0 m to 19.0 m across 3
/// lines. Also checks a junction whose own readings agree (4, 4, 4) tied to
/// 19 m. Injection: read only `topology.slots_of(station)` per node and the
/// first case reports "4.0 m to 7.0 m" with mean "8.5 m" while the
/// agreeing-junction case emits no warning at all.
#[test]
fn a_snapped_or_tied_neighbour_joins_the_junction_depth_spread_warning() {
    crate::app_dirs::init_for_test();
    for strategy in [ClosureStrategy::Move, ClosureStrategy::Tie] {
        for (north_depth, expected_mean) in [(7.0, 8.5), (4.0, 7.75)] {
            let mut p = Project::new("G3 junction plus tie", None);
            let west = p
                .add_line(
                    LineMeta {
                        name: Some("West".to_owned()),
                        ..LineMeta::default()
                    },
                    StartAt::New,
                    vec![shot(90.0, 10.0, 4.0, 4.0), shot(90.0, 10.0, 4.0, 4.0)],
                )
                .expect("West");
            let west0 = p.line(west).expect("West").start;
            let west1 = p.station_at(StationRef::new(west, 1)).expect("West/1");
            let west2 = p.station_at(StationRef::new(west, 2)).expect("West/2");
            p.set_placement(west0, 0.0, 0.0).expect("west placement");

            let north = p
                .add_line(
                    LineMeta {
                        name: Some("North".to_owned()),
                        ..LineMeta::default()
                    },
                    StartAt::Station(west1),
                    vec![shot(0.0, 10.0, north_depth, north_depth)],
                )
                .expect("North");
            // East branches from West/2 (20, 0) and runs west back to (10, 0),
            // co-locating East/1 with West/1 in the same connected component.
            // East/0 reads 4.0 m so West/2 has zero spread; East/1 reads 19.0 m.
            // Slope length = hypot(10, 15) so horizontal run is exactly 10 m.
            let east = p
                .add_line(
                    LineMeta {
                        name: Some("East".to_owned()),
                        ..LineMeta::default()
                    },
                    StartAt::Station(west2),
                    vec![shot(270.0, 10.0_f64.hypot(15.0), 4.0, 19.0)],
                )
                .expect("East");
            let east1 = p.station_at(StationRef::new(east, 1)).expect("East/1");
            p.push_closure(west1, Some(west), east1, Some(east), strategy);

            let dir = TempDir::new().expect("dir");
            let state = open_v2(dir.path(), &p);
            assert!((depth_at(&state, StationRef::new(west, 1)) - expected_mean).abs() < TOL);
            assert!((depth_at(&state, StationRef::new(east, 1)) - expected_mean).abs() < TOL);
            assert!((depth_at(&state, StationRef::new(north, 0)) - expected_mean).abs() < TOL);

            let rows = of_code(&state, JUNCTION_DEPTH_SPREAD);
            assert_eq!(rows.len(), 1, "{strategy:?} north={north_depth}: {rows:?}");
            assert!(of_code(&state, JUNCTION_DEPTH_SPREAD_START).is_empty());
            let row = &rows[0];
            assert_eq!((row.line_id, row.shot_index), (west, 0));
            assert_eq!(row.datum_station_index, Some(1));
            assert!(
                row.message.contains("West / 1")
                    && row.message.contains("where 3 lines meet")
                    && row.message.contains("differ by 15.0 m (4.0 m to 19.0 m)")
                    && row
                        .message
                        .contains(&format!("their mean, {expected_mean:.1} m")),
                "{strategy:?} north={north_depth}: {}",
                row.message
            );
        }
    }
}

/// Two single-line ends aligned by a snap or rigid tie must emit one spread
/// warning (neither station has two slots of its own), and ignoring that
/// warning must stay bound to the same deterministic shot across edits, line
/// reorders, and save/reopen. A torn `Move` snap (>= 1 cm apart) does not
/// average depths and raises no warning. Injection: keep the per-station
/// `slots.len() < 2` gate and no warning is emitted for aligned ends; drop the
/// alignment check and the torn snap emits a spurious warning.
#[test]
fn two_single_line_ends_tied_or_snapped_emit_one_warning_with_stable_ignore() {
    crate::app_dirs::init_for_test();
    for strategy in [ClosureStrategy::Move, ClosureStrategy::Tie] {
        let mut p = Project::new("Single-line ends", None);
        let first = p
            .add_line(
                LineMeta {
                    name: Some("Alpha".to_owned()),
                    ..LineMeta::default()
                },
                StartAt::New,
                vec![shot(90.0, 10.0_f64.hypot(1.0), 5.0, 4.0)],
            )
            .expect("Alpha");
        let a0 = p.line(first).expect("Alpha").start;
        let a1 = p.station_at(StationRef::new(first, 1)).expect("Alpha/1");
        p.set_placement(a0, 0.0, 0.0).expect("a0");
        // Beta shares Alpha/0 at 5.0 m (zero spread) and loops around to land
        // at (10, 0) with depth 6.0 m at Beta/3.
        let second = p
            .add_line(
                LineMeta {
                    name: Some("Beta".to_owned()),
                    ..LineMeta::default()
                },
                StartAt::Station(a0),
                vec![
                    shot(0.0, 10.0, 5.0, 5.0),
                    shot(90.0, 10.0, 5.0, 5.0),
                    shot(180.0, 10.0_f64.hypot(1.0), 5.0, 6.0),
                ],
            )
            .expect("Beta");
        let b3 = p.station_at(StationRef::new(second, 3)).expect("Beta/3");
        p.push_closure(a1, Some(first), b3, Some(second), strategy);

        let dir = TempDir::new().expect("dir");
        let state = open_v2(dir.path(), &p);
        let rows = of_code(&state, JUNCTION_DEPTH_SPREAD);
        assert_eq!(rows.len(), 1, "{strategy:?}: {rows:?}");
        assert!(of_code(&state, JUNCTION_DEPTH_SPREAD_START).is_empty());
        let row = &rows[0];
        assert_eq!((row.line_id, row.shot_index), (first, 0));
        assert_eq!(row.datum_station_index, Some(1));
        assert!(
            row.message.contains("Alpha / 1")
                && row.message.contains("where 2 lines meet")
                && row.message.contains("differ by 2.0 m (4.0 m to 6.0 m)")
                && row.message.contains("their mean, 5.0 m"),
            "{}",
            row.message
        );

        // Ignore the warning, make an unrelated edit, save, and reopen: the
        // same shot must stay targeted and resolved.
        state
            .save_resolved_warning_gated(&ResolvedWarning {
                line_id: row.line_id,
                shot_id: row.shot_id,
                warning_code: row.code.clone(),
                resolved_at: Utc::now(),
                resolved_comment: None,
                shot_uuid: row.shot_uuid.clone(),
            })
            .expect("ignore");
        let add_unrelated = state.execute(Command::CreateShot {
            line_id: second,
            shot: shot(0.0, 10.0, 6.0, 6.0),
            after_shot_id: None,
            before_shot_id: None,
        });
        assert!(add_unrelated.success, "{:?}", add_unrelated.error);
        let after_edit = of_code(&state, JUNCTION_DEPTH_SPREAD);
        assert_eq!(after_edit.len(), 1);
        assert_eq!(after_edit[0].shot_uuid, row.shot_uuid);
        assert_eq!(after_edit[0].line_id, first);
        assert!(after_edit[0].is_resolved);

        let saved = state.execute(Command::SaveProject { path: None });
        assert!(saved.success, "{:?}", saved.error);
        let reopened = open(&dir.path().join("survey.stalx"));
        let after_reopen = of_code(&reopened, JUNCTION_DEPTH_SPREAD);
        assert_eq!(after_reopen.len(), 1);
        assert_eq!(after_reopen[0].shot_uuid, row.shot_uuid);
        assert!(after_reopen[0].is_resolved);

        // Reversing the line list order must still anchor on the exact same
        // shot (sorting is by `(line_id, station_index)`, not list order).
        let mut reversed = reopened.get_project_state().expect("project");
        reversed.lines_mut().reverse();
        let after_reverse = reopened
            .compute_project_warnings(&reversed)
            .into_iter()
            .filter(|w| w.code == JUNCTION_DEPTH_SPREAD)
            .collect::<Vec<_>>();
        assert_eq!(after_reverse.len(), 1);
        assert_eq!(after_reverse[0].shot_uuid, row.shot_uuid);
        assert_eq!(
            (after_reverse[0].line_id, after_reverse[0].shot_index),
            (first, 0)
        );
        assert!(after_reverse[0].is_resolved);
    }

    // Both single-line endpoints are line starts -> `_START` code on shot 0.
    // Alpha and Beta share their ends (station 1, 5.0 m == 5.0 m) while their
    // starts at (0, 0) are separate stations reading 4.0 m and 6.0 m.
    let mut p = Project::new("Two starts tied", None);
    let a = p
        .add_line(
            LineMeta::default(),
            StartAt::New,
            vec![shot(90.0, 10.0, 4.0, 5.0)],
        )
        .expect("a");
    let a0 = p.line(a).expect("a").start;
    let shared_end = p.station_at(StationRef::new(a, 1)).expect("a1");
    p.set_placement(a0, 0.0, 0.0).expect("a0");
    let b0 = p.mint_station("0").expect("b0");
    let b = p
        .add_line_on_stations(
            LineMeta::default(),
            &[b0, shared_end],
            vec![shot(90.0, 10.0, 6.0, 5.0)],
        )
        .expect("b");
    p.push_closure(a0, Some(a), b0, Some(b), ClosureStrategy::Move);
    let dir = TempDir::new().expect("dir");
    let state = open_v2(dir.path(), &p);
    let start_rows = of_code(&state, JUNCTION_DEPTH_SPREAD_START);
    assert_eq!(start_rows.len(), 1, "{:?}", state.open_project_warnings());
    assert_eq!((start_rows[0].line_id, start_rows[0].shot_index), (a, 0));
    assert_eq!(start_rows[0].datum_station_index, Some(0));
    assert!(of_code(&state, JUNCTION_DEPTH_SPREAD).is_empty());

    // Torn `Move` snap (1 m apart horizontally): depths are not averaged and
    // no spread warning should appear.
    let mut p = Project::new("Torn snap", None);
    let a = p
        .add_line(
            LineMeta::default(),
            StartAt::New,
            vec![shot(90.0, 10.0, 5.0, 4.0)],
        )
        .expect("a");
    let a0 = p.line(a).expect("a").start;
    let a1 = p.station_at(StationRef::new(a, 1)).expect("a1");
    p.set_placement(a0, 0.0, 0.0).expect("a0");
    let b = p
        .add_line(
            LineMeta::default(),
            StartAt::Station(a0),
            vec![
                shot(0.0, 10.0, 5.0, 5.0),
                shot(90.0, 11.0, 5.0, 5.0),
                shot(180.0, 10.0, 5.0, 6.0),
            ],
        )
        .expect("b");
    let b3 = p.station_at(StationRef::new(b, 3)).expect("b3");
    p.push_closure(a1, Some(a), b3, Some(b), ClosureStrategy::Move);
    let dir = TempDir::new().expect("dir");
    let state = open_v2(dir.path(), &p);
    assert!((depth_at(&state, StationRef::new(a, 1)) - 4.0).abs() < TOL);
    assert!((depth_at(&state, StationRef::new(b, 3)) - 6.0).abs() < TOL);
    assert!(of_code(&state, JUNCTION_DEPTH_SPREAD).is_empty());
    assert!(of_code(&state, JUNCTION_DEPTH_SPREAD_START).is_empty());

    // Exact boundary (`spread == JUNCTION_DEPTH_SPREAD_M`): no warning.
    let mut p = Project::new("Tied boundary", None);
    let a = p
        .add_line(
            LineMeta::default(),
            StartAt::New,
            vec![shot(90.0, 10.0_f64.hypot(1.0), 5.0, 4.0)],
        )
        .expect("a");
    let a0 = p.line(a).expect("a").start;
    let a1 = p.station_at(StationRef::new(a, 1)).expect("a1");
    p.set_placement(a0, 0.0, 0.0).expect("a0");
    let b = p
        .add_line(
            LineMeta::default(),
            StartAt::Station(a0),
            vec![
                shot(0.0, 10.0, 5.0, 5.0),
                shot(90.0, 10.0, 5.0, 5.0),
                shot(
                    180.0,
                    10.0_f64.hypot(0.5),
                    5.0,
                    4.0 + JUNCTION_DEPTH_SPREAD_M,
                ),
            ],
        )
        .expect("b");
    let b3 = p.station_at(StationRef::new(b, 3)).expect("b3");
    p.push_closure(a1, Some(a), b3, Some(b), ClosureStrategy::Move);
    let dir = TempDir::new().expect("dir");
    let state = open_v2(dir.path(), &p);
    assert!(of_code(&state, JUNCTION_DEPTH_SPREAD).is_empty());
    assert!(of_code(&state, JUNCTION_DEPTH_SPREAD_START).is_empty());

    // Transitive chain across 3 single-line ends (A snapped to B, B tied to C):
    // readings 4.0, 4.0, 10.0 -> one warning, 4.0 m to 10.0 m, mean 6.0 m.
    let mut p = Project::new("Transitive chain", None);
    let a = p
        .add_line(
            LineMeta {
                name: Some("First".to_owned()),
                ..LineMeta::default()
            },
            StartAt::New,
            vec![shot(90.0, 10.0, 4.0, 4.0)],
        )
        .expect("First");
    let a0 = p.line(a).expect("First").start;
    let a1 = p.station_at(StationRef::new(a, 1)).expect("First/1");
    p.set_placement(a0, 0.0, 0.0).expect("a0");
    let b = p
        .add_line(
            LineMeta {
                name: Some("Second".to_owned()),
                ..LineMeta::default()
            },
            StartAt::Station(a0),
            vec![
                shot(0.0, 10.0, 4.0, 4.0),
                shot(90.0, 10.0, 4.0, 4.0),
                shot(180.0, 10.0, 4.0, 4.0),
            ],
        )
        .expect("Second");
    let b3 = p.station_at(StationRef::new(b, 3)).expect("Second/3");
    let c = p
        .add_line(
            LineMeta {
                name: Some("Third".to_owned()),
                ..LineMeta::default()
            },
            StartAt::Station(a0),
            vec![
                shot(180.0, 10.0, 4.0, 4.0),
                shot(90.0, 10.0, 4.0, 4.0),
                shot(0.0, 10.0_f64.hypot(6.0), 4.0, 10.0),
            ],
        )
        .expect("Third");
    let c3 = p.station_at(StationRef::new(c, 3)).expect("Third/3");
    p.push_closure(a1, Some(a), b3, Some(b), ClosureStrategy::Move);
    p.push_closure(b3, Some(b), c3, Some(c), ClosureStrategy::Tie);
    let dir = TempDir::new().expect("dir");
    let state = open_v2(dir.path(), &p);
    let rows = of_code(&state, JUNCTION_DEPTH_SPREAD);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert!(
        rows[0].message.contains("First / 1")
            && rows[0].message.contains("where 3 lines meet")
            && rows[0]
                .message
                .contains("differ by 6.0 m (4.0 m to 10.0 m)")
            && rows[0].message.contains("their mean, 6.0 m"),
        "{}",
        rows[0].message
    );
}

/// (a) Two merged junctions tied together emit ONE warning anchored on the
/// arriving slot and naming THAT slot's station (not an unrelated group
/// member); (b) a single line rigidly closed onto itself emits one warning
/// without falsely claiming "where 2 lines meet". Injection: name `group[0]`
/// instead of the anchored slot's station and (a) names the start junction
/// instead of "Gamma / 1"; format `slots.len()` instead of distinct line count
/// and (b) claims "where 2 lines meet".
#[test]
fn tied_junctions_and_single_line_self_tie_emit_one_consistent_warning() {
    crate::app_dirs::init_for_test();
    // (a) Junction 1: lines Alpha and Beta both start at hub1 (no arriving shot).
    //     Junction 2: Gamma arrives at hub2 (Gamma/1) and Delta starts there.
    //     Gamma starts at Alpha/1 (depth 4 == 4, zero spread) so everything is
    //     one connected component. Tying hub1 to hub2 must pick Gamma/1
    //     (arriving shot) and name Gamma / 1.
    let mut p = Project::new("Two junctions tied", None);
    let a = p
        .add_line(
            LineMeta {
                name: Some("Alpha".to_owned()),
                ..LineMeta::default()
            },
            StartAt::New,
            vec![shot(90.0, 10.0, 4.0, 4.0)],
        )
        .expect("Alpha");
    let hub1 = p.line(a).expect("Alpha").start;
    let a1 = p.station_at(StationRef::new(a, 1)).expect("Alpha/1");
    p.set_placement(hub1, 0.0, 0.0).expect("hub1");
    let _b = p
        .add_line(
            LineMeta {
                name: Some("Beta".to_owned()),
                ..LineMeta::default()
            },
            StartAt::Station(hub1),
            vec![shot(0.0, 10.0, 4.0, 4.0)],
        )
        .expect("Beta");

    let c = p
        .add_line(
            LineMeta {
                name: Some("Gamma".to_owned()),
                ..LineMeta::default()
            },
            StartAt::Station(a1),
            vec![shot(270.0, 10.0, 4.0, 12.0)],
        )
        .expect("Gamma");
    let hub2 = p.station_at(StationRef::new(c, 1)).expect("Gamma/1");
    let _d = p
        .add_line(
            LineMeta {
                name: Some("Delta".to_owned()),
                ..LineMeta::default()
            },
            StartAt::Station(hub2),
            vec![shot(180.0, 10.0, 4.0, 4.0)],
        )
        .expect("Delta");
    p.push_closure(hub1, Some(a), hub2, Some(c), ClosureStrategy::Tie);

    let dir = TempDir::new().expect("dir");
    let state = open_v2(dir.path(), &p);
    let rows = of_code(&state, JUNCTION_DEPTH_SPREAD);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert!(of_code(&state, JUNCTION_DEPTH_SPREAD_START).is_empty());
    let row = &rows[0];
    assert_eq!((row.line_id, row.shot_index), (c, 0));
    assert_eq!(row.datum_station_index, Some(1));
    assert!(
        row.message.contains("Gamma / 1")
            && row.message.contains("where 4 lines meet")
            && row.message.contains("differ by 8.0 m (4.0 m to 12.0 m)")
            && row.message.contains("their mean, 6.0 m"),
        "{}",
        row.message
    );

    // (b) Single line rigidly closed onto itself: start (4 m) tied to end (6 m).
    let mut p = Project::new("Self-tie loop", None);
    let loop_line = p
        .add_line(
            LineMeta {
                name: Some("Ring".to_owned()),
                ..LineMeta::default()
            },
            StartAt::New,
            vec![
                shot(0.0, 10.0_f64.hypot(1.0), 4.0, 5.0),
                shot(120.0, 10.0, 5.0, 5.0),
                shot(240.0, 10.0_f64.hypot(1.0), 5.0, 6.0),
            ],
        )
        .expect("Ring");
    let start = p.line(loop_line).expect("Ring").start;
    let end = p.station_at(StationRef::new(loop_line, 3)).expect("Ring/3");
    p.set_placement(start, 0.0, 0.0).expect("start");
    p.push_closure(
        start,
        Some(loop_line),
        end,
        Some(loop_line),
        ClosureStrategy::Move,
    );

    let dir = TempDir::new().expect("dir");
    let state = open_v2(dir.path(), &p);
    let rows = of_code(&state, JUNCTION_DEPTH_SPREAD);
    assert_eq!(rows.len(), 1, "{rows:?}");
    let row = &rows[0];
    assert_eq!((row.line_id, row.shot_index), (loop_line, 2));
    assert_eq!(row.datum_station_index, Some(3));
    assert!(
        row.message
            .contains("The depth readings at Ring / 3 differ by 2.0 m (4.0 m to 6.0 m)")
            && row.message.contains("their mean, 5.0 m")
            && !row.message.contains("lines meet"),
        "{}",
        row.message
    );
}

/// Any non-finite reading (NaN or +/-inf) or overflowed mean must suppress
/// `JUNCTION_DEPTH_SPREAD` so invalid numbers never appear in warning prose;
/// non-finite shots still raise `NON_FINITE_VALUE`. Injection: drop the
/// `mean.is_finite()` filter on `raw.z(slot_station)` and `[1e308, 1e308, 0.0]`
/// emits "their mean, inf m"; drop both the per-reading `is_finite` check and
/// the `mean.is_finite()` filter and `[4.0, 5.0, NaN]` emits "their mean, NaN m".
#[test]
fn non_finite_readings_or_overflowed_mean_never_format_invalid_numbers_in_prose() {
    crate::app_dirs::init_for_test();
    let state = AppState::new().expect("state");

    // Non-finite third reading at a junction (both direct and via a tie).
    for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let mut p = Project::new("Non-finite depth", None);
        let main = p
            .add_line(
                LineMeta::default(),
                StartAt::New,
                vec![shot(0.0, 10.0, 4.0, 4.0), shot(0.0, 10.0, 5.0, 5.0)],
            )
            .expect("main");
        let main0 = p.line(main).expect("main").start;
        let main1 = p.station_at(StationRef::new(main, 1)).expect("main1");
        p.set_placement(main0, 0.0, 0.0).expect("main0");
        p.add_line(
            LineMeta::default(),
            StartAt::Station(main1),
            vec![shot(90.0, 10.0, bad, 5.0)],
        )
        .expect("side");

        let warnings = state.compute_project_warnings(&p);
        assert!(
            warnings.iter().any(|w| w.code == "NON_FINITE_VALUE"),
            "bad={bad}: expected NON_FINITE_VALUE in {warnings:?}"
        );
        assert!(
            warnings
                .iter()
                .all(|w| w.code != JUNCTION_DEPTH_SPREAD && w.code != JUNCTION_DEPTH_SPREAD_START),
            "bad={bad}: unexpected spread warning in {warnings:?}"
        );
        if bad.is_nan() {
            assert!(
                warnings.iter().all(|w| !w.message.contains("NaN")),
                "NaN leaked into prose: {warnings:?}"
            );
        }
    }

    // Non-finite reading coming from a tied neighbour (not directly on the junction).
    let mut p = Project::new("Non-finite tied depth", None);
    let main = p
        .add_line(
            LineMeta::default(),
            StartAt::New,
            vec![shot(90.0, 10.0, 4.0, 4.0), shot(90.0, 10.0, 5.0, 5.0)],
        )
        .expect("main");
    let main0 = p.line(main).expect("main").start;
    let main1 = p.station_at(StationRef::new(main, 1)).expect("main1");
    let main2 = p.station_at(StationRef::new(main, 2)).expect("main2");
    p.set_placement(main0, 0.0, 0.0).expect("main0");
    let tied = p
        .add_line(
            LineMeta::default(),
            StartAt::Station(main2),
            vec![shot(270.0, 10.0, 5.0, f64::NAN)],
        )
        .expect("tied");
    let tied1 = p.station_at(StationRef::new(tied, 1)).expect("tied1");
    p.push_closure(main1, Some(main), tied1, Some(tied), ClosureStrategy::Tie);
    let warnings = state.compute_project_warnings(&p);
    assert!(warnings.iter().any(|w| w.code == "NON_FINITE_VALUE"));
    assert!(warnings
        .iter()
        .all(|w| w.code != JUNCTION_DEPTH_SPREAD && w.code != JUNCTION_DEPTH_SPREAD_START));
    assert!(warnings.iter().all(|w| !w.message.contains("NaN")));

    // Finite readings whose spread is finite (1e308) but whose sum overflows
    // the mean to +inf: must still suppress the spread warning.
    let mut p = Project::new("Overflow mean", None);
    let main = p
        .add_line(
            LineMeta::default(),
            StartAt::New,
            vec![shot(0.0, 10.0, 0.0, 1e308), shot(0.0, 10.0, 1e308, 0.0)],
        )
        .expect("main");
    let main0 = p.line(main).expect("main").start;
    let main1 = p.station_at(StationRef::new(main, 1)).expect("main1");
    p.set_placement(main0, 0.0, 0.0).expect("main0");
    p.add_line(
        LineMeta::default(),
        StartAt::Station(main1),
        vec![shot(90.0, 10.0, 0.0, 0.0)],
    )
    .expect("side");
    let warnings = state.compute_project_warnings(&p);
    assert!(
        warnings
            .iter()
            .all(|w| w.code != JUNCTION_DEPTH_SPREAD && w.code != JUNCTION_DEPTH_SPREAD_START),
        "overflow mean emitted spread warning: {warnings:?}"
    );
    assert!(
        warnings
            .iter()
            .all(|w| !w.message.contains("NaN") && !w.message.contains("inf")),
        "invalid number in prose: {warnings:?}"
    );
}
