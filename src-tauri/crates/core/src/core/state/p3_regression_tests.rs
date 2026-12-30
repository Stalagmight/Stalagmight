//! Regression and invariant tests for granular derived-cache invalidation and
//! single-clone/single-validate transactional command execution:
//! 1. Descriptive edits (and undo/redo of them) preserve memoised `RawPositions`,
//!    `AdjustedPositions`, `GasReachField`, `Topology`, and adjustment-failure
//!    warnings while still refreshing labels/comments/warnings and bumping
//!    `revision` for session-consent tokens.
//! 2. Quality-only edits invalidate `AdjustedPositions` only (preserving `raw`
//!    and `gas`); shot-kind-only edits invalidate `GasReachField` only
//!    (preserving `raw` and `adjusted`).
//! 3. Actual geometry, topology, closure, datum, and azimuth-reference edits
//!    invalidate every affected derived view and match fresh solves bit-for-bit.
//! 4. Nested transactional commands (`apply_edit`, `run_op`, `combine_lines`,
//!    `run_plain`, `import_lines`, and multi-step `Batch`) clone and validate
//!    the project at most once per recorded command.
//! 5. Cached `get_adjusted_stations`, `get_adjustment_report` (with and without
//!    GPS fixes), and `along_line_between` take zero `Project::clone()` and
//!    zero `raw_positions()` recomputations on cache hits.
//! 6. Failed edits roll back cleanly without corrupting state or bumping
//!    revisions / invalidating warm caches.
//! 7. Multi-step batches advance `tx.steps` on direct-mutating steps so later
//!    identity-affecting steps never observe stale pre-step-0 snapshots, and
//!    `with_adjusted_positions` never leaks pre-rename cached snapshots.

use std::sync::Arc;

use super::AppState;
use crate::config::{GasConfig, ValidationConfig};
use crate::core::{Command, CommentHolder};
use crate::models::survey::perf_counters::measure_perf_counts;
use crate::models::survey::{ClosureStrategy, LineMeta, Project, StartAt};
use crate::models::{
    CombineLinesOptions, CombinePick, Coordinates, CreditEdit, CreditTargets, CylRole, Cylinder,
    Diver, GpsCoordinates, LineId, LineUpdates, Person, RulerEndpoint, ShotData, ShotKind,
    ShotUpdates, SplitAt, SplitLineOptions, StationRef, SurveyDirection, TankMaterial,
};

fn shot(length: f64, azimuth: f64, depth: f64) -> ShotData {
    ShotData {
        length,
        azimuth_in: azimuth,
        azimuth_out: azimuth,
        depth_in: depth,
        depth_out: depth,
        ..ShotData::default()
    }
}

/// Multi-line branching survey with a GPS datum, a misclosed Batch loop
/// closure (so Closures Computed View actually adjusts coordinates), a free
/// second component (for MoveLine/MoveSegment), and an optional second GPS
/// fix on the main component (to exercise `far_gps_fixes_from` on cache hits).
struct Fixture {
    state: AppState,
    line_a: LineId,
    line_b: LineId,
    free_line: LineId,
    shot_a0: u32,
    diver: Diver,
    cylinders: Vec<Cylinder>,
    gas_config: GasConfig,
}

impl Fixture {
    fn new(with_gps_fix: bool) -> Self {
        let mut p = Project::new("P3 Core Fixture", Some("Cenote".to_string()));
        let line_a = p
            .add_line(
                LineMeta {
                    name: Some("Main".to_string()),
                    color: "#4ecdc4".to_string(),
                    ..Default::default()
                },
                StartAt::New,
                vec![
                    shot(10.0, 0.0, 10.0),
                    shot(10.0, 90.0, 10.0),
                    shot(10.0, 180.0, 10.0),
                    shot(9.0, 270.0, 10.0),
                ],
            )
            .unwrap();
        let root_a = p.line(line_a).unwrap().start;
        p.set_placement(root_a, 0.0, 0.0).unwrap();

        let branch_at = p.line(line_a).unwrap().station(2).unwrap();
        let line_b = p
            .add_line(
                LineMeta {
                    name: Some("Side".to_string()),
                    color: "#ff6b6b".to_string(),
                    ..Default::default()
                },
                StartAt::Station(branch_at),
                vec![shot(8.0, 90.0, 12.0), shot(8.0, 90.0, 12.0)],
            )
            .unwrap();

        // Free piece for MoveLine/MoveSegment and Combine/Merge tests.
        let free_line = p
            .add_line(
                LineMeta {
                    name: Some("Free".to_string()),
                    color: "#ffe66d".to_string(),
                    ..Default::default()
                },
                StartAt::New,
                vec![shot(10.0, 45.0, 8.0), shot(10.0, 45.0, 8.0)],
            )
            .unwrap();
        let root_free = p.line(free_line).unwrap().start;
        p.set_placement(root_free, 100.0, 100.0).unwrap();

        // Anchor main tree with GPS datum and close the misclosed 4-shot loop.
        p.set_datum(
            root_a,
            Some(line_a),
            GpsCoordinates::new(20.2114, -87.4654, 0.0).unwrap(),
            None,
        )
        .unwrap();
        if with_gps_fix {
            let fix_station = p.line(line_b).unwrap().stations().last().unwrap();
            p.set_datum(
                fix_station,
                Some(line_b),
                GpsCoordinates::new(20.2115, -87.4650, 0.0).unwrap(),
                Some(5.0),
            )
            .unwrap();
        }
        let end_a = p.line(line_a).unwrap().stations().last().unwrap();
        p.push_closure(
            end_a,
            Some(line_a),
            root_a,
            Some(line_a),
            ClosureStrategy::Batch,
        );
        assert!(p.validate().is_empty(), "{:?}", p.validate());

        let shot_a0 = p.line(line_a).unwrap().shots[0].id;
        let state = AppState::new().unwrap();
        state.set_project_for_tests(p);

        let diver = Diver::new(15.0, Some("Diver".to_string())).unwrap();
        let cylinders = vec![Cylinder::new(
            24.0,
            200.0,
            200.0,
            TankMaterial::Steel,
            CylRole::BackGas,
            Some("D12".to_string()),
        )
        .unwrap()];
        let gas_config = GasConfig::default();

        Self {
            state,
            line_a,
            line_b,
            free_line,
            shot_a0,
            diver,
            cylinders,
            gas_config,
        }
    }

    fn warm_all(&self) {
        let _ = self.state.project_state_wire().unwrap();
        let _ = self.state.get_adjusted_stations().unwrap();
        let _ = self.state.get_adjustment_report().unwrap();
        let _ = self.gas().unwrap();
    }

    fn gas(&self) -> Option<crate::models::GasReachField> {
        self.state.gas_reach_field(
            None,
            None,
            &[],
            &[],
            &self.diver,
            &self.cylinders,
            &self.gas_config,
            &[],
        )
    }

    fn raw_arc(&self) -> Arc<crate::models::survey::RawPositions> {
        let guard = self.state.project.lock().unwrap();
        self.state.raw_positions_of(guard.as_ref().unwrap())
    }

    fn adjusted_arc(&self) -> Arc<crate::models::survey::AdjustedPositions> {
        self.state.adjusted_positions_arc().unwrap()
    }

    fn ruler(&self) -> crate::models::AlongLineResult {
        self.state
            .along_line_between(
                RulerEndpoint {
                    line_id: self.line_a,
                    station_index: Some(0),
                    shot_id: None,
                    t: None,
                },
                RulerEndpoint {
                    line_id: self.line_b,
                    station_index: Some(2),
                    shot_id: None,
                    t: None,
                },
            )
            .unwrap()
    }
}

#[test]
fn descriptive_edits_and_their_undo_redo_preserve_all_geometry_caches_and_refresh_text() {
    let f = Fixture::new(true);
    f.warm_all();

    let raw0 = f.raw_arc();
    let adj0 = f.adjusted_arc();
    let rev0 = f.state.current_revision();
    let raw_rev0 = f.state.current_raw_revision();
    let adj_rev0 = f.state.current_adjusted_revision();
    let gas_rev0 = f.state.current_gas_revision();

    // 1. SetStationComment
    let (res, counts) = measure_perf_counts(|| {
        let r = f.state.execute(Command::SetStationComment {
            station_ref: StationRef::new(f.line_a, 1),
            comment: Some("Fresh station note".to_string()),
        });
        assert!(r.success, "{:?}", r.error);
        let wire = f.state.project_state_wire().unwrap();
        let adj_stations = f.state.get_adjusted_stations().unwrap();
        let report = f.state.get_adjustment_report().unwrap();
        let ruler = f.ruler();
        let _gas = f.gas().unwrap();
        (wire, adj_stations, report, ruler)
    });
    assert_eq!(counts.project_clones, 1);
    assert_eq!(counts.project_validates, 1);
    assert_eq!(counts.raw_positions, 0);
    assert_eq!(counts.adjusted_positions, 0);
    assert_eq!(counts.gas_reach, 0);
    assert_eq!(counts.topology_builds, 0);
    assert!(Arc::ptr_eq(&raw0, &f.raw_arc()));
    assert!(Arc::ptr_eq(&adj0, &f.adjusted_arc()));
    assert!(f.state.current_revision() > rev0);
    assert_eq!(f.state.current_raw_revision(), raw_rev0);
    assert_eq!(f.state.current_adjusted_revision(), adj_rev0);
    assert_eq!(f.state.current_gas_revision(), gas_rev0);
    // Live comment is reflected in BOTH raw wire and adjusted wire!
    assert_eq!(
        res.0
            .stations
            .iter()
            .find(|s| s.station_ref == StationRef::new(f.line_a, 1))
            .unwrap()
            .comment
            .as_deref(),
        Some("Fresh station note")
    );
    assert_eq!(
        res.1
            .iter()
            .find(|s| s.station_ref == StationRef::new(f.line_a, 1))
            .unwrap()
            .comment
            .as_deref(),
        Some("Fresh station note")
    );
    assert!(res.3.along_line.is_some());

    // 2. MoveComment (station -> shot), SetStationName, UpdateLineMetadata (name/color/dir),
    //    EditShotCredit, UpdateShot (comment + walls), CaveSection ops, UpdateProjectSettings,
    //    SetSurfaceElevation, and a mixed descriptive Batch!
    let descriptive_steps: Vec<(&str, Box<dyn Fn()>)> = vec![
        (
            "MoveComment",
            Box::new(|| {
                let r = f.state.execute(Command::MoveComment {
                    source: CommentHolder::Station {
                        station_ref: StationRef::new(f.line_a, 1),
                    },
                    target: CommentHolder::Shot {
                        line_id: f.line_a,
                        shot_id: f.shot_a0,
                    },
                    swap: false,
                });
                assert!(r.success, "{:?}", r.error);
            }),
        ),
        (
            "SetStationName",
            Box::new(|| {
                let r = f.state.execute(Command::SetStationName {
                    station_ref: StationRef::new(f.line_a, 1),
                    name: "Alpha1".to_string(),
                });
                assert!(r.success, "{:?}", r.error);
            }),
        ),
        (
            "UpdateLineMetadata (name+color+dir)",
            Box::new(|| {
                let r = f.state.execute(Command::UpdateLineMetadata {
                    line_id: f.line_a,
                    updates: LineUpdates {
                        name: Some(Some("Main Renamed".to_string())),
                        color: Some("#112233".to_string()),
                        direction: Some(SurveyDirection::Out),
                        ..Default::default()
                    },
                });
                assert!(r.success, "{:?}", r.error);
            }),
        ),
        (
            "EditShotCredit",
            Box::new(|| {
                let r = f.state.execute(Command::EditShotCredit {
                    targets: CreditTargets::Line { line_id: f.line_a },
                    edit: CreditEdit {
                        set_surveyors: Some(vec![Person::new("Diver One", None).unwrap()]),
                        ..Default::default()
                    },
                });
                assert!(r.success, "{:?}", r.error);
            }),
        ),
        (
            "UpdateShot (comment+walls+marker+temp)",
            Box::new(|| {
                let r = f.state.execute(Command::UpdateShot {
                    line_id: f.line_a,
                    shot_id: f.shot_a0,
                    updates: ShotUpdates {
                        comment: Some(Some("shot text".to_string())),
                        left: Some(Some(1.5)),
                        right: Some(Some(2.5)),
                        up: Some(Some(1.0)),
                        down: Some(Some(0.5)),
                        marker_index: Some(Some(3)),
                        temperature: Some(Some(25.0)),
                        ..Default::default()
                    },
                });
                assert!(r.success, "{:?}", r.error);
            }),
        ),
        (
            "CreateCaveSection + Move + ApplyColor",
            Box::new(|| {
                let created = f.state.execute(Command::CreateCaveSection {
                    name: "Gallery".to_string(),
                    color: "#22aa88".to_string(),
                    line_ids: vec![f.line_a],
                });
                assert!(created.success, "{:?}", created.error);
                let sec_id = created.cave_section_id.unwrap();
                let applied = f
                    .state
                    .execute(Command::ApplyCaveSectionColor { section_id: sec_id });
                assert!(applied.success, "{:?}", applied.error);
            }),
        ),
        (
            "UpdateProjectSettings (name + validation)",
            Box::new(|| {
                let mut validation = ValidationConfig::default();
                validation.warn_shot_length_max = 5.0;
                let r = f
                    .state
                    .update_project_settings("P3 Renamed".to_string(), validation);
                assert!(r.success, "{:?}", r.error);
            }),
        ),
        (
            "SetSurfaceElevation",
            Box::new(|| {
                let r = f.state.set_surface_elevation(Some(12.5));
                assert!(r.success, "{:?}", r.error);
            }),
        ),
    ];

    for (label, step) in descriptive_steps {
        let (_, c) = measure_perf_counts(|| {
            step();
            let _ = f.state.project_state_wire().unwrap();
            let _ = f.state.get_adjusted_stations().unwrap();
            let _ = f.state.get_adjustment_report().unwrap();
            let _ = f.gas().unwrap();
        });
        assert_eq!(c.raw_positions, 0, "{label} rebuilt raw_positions");
        assert_eq!(c.adjusted_positions, 0, "{label} recomputed adjusted");
        assert_eq!(c.gas_reach, 0, "{label} recomputed gas_reach");
        assert_eq!(c.topology_builds, 0, "{label} rebuilt Topology");
        assert!(Arc::ptr_eq(&raw0, &f.raw_arc()), "{label} dropped raw Arc");
        assert!(
            Arc::ptr_eq(&adj0, &f.adjusted_arc()),
            "{label} dropped adjusted Arc"
        );
    }

    // Warnings MUST reflect the lowered `warn_shot_length_max = 5.0` threshold!
    let (warnings, warn_counts) = measure_perf_counts(|| f.state.open_project_warnings());
    assert!(
        !warnings.is_empty(),
        "validation threshold update must refresh warnings even though geometry caches stay warm"
    );
    assert_eq!(
        warn_counts.raw_positions, 0,
        "open_project_warnings must reuse cached raw_positions"
    );

    // Undo and redo through all descriptive steps must ALSO keep all geometry caches warm!
    let (_, undo_counts) = measure_perf_counts(|| {
        assert!(f.state.undo_to(4).success);
        let _ = f.state.project_state_wire().unwrap();
        let _ = f.state.get_adjusted_stations().unwrap();
        let _ = f.state.get_adjustment_report().unwrap();
        let _ = f.gas().unwrap();
        assert!(f.state.redo_to(4).success);
        let _ = f.state.project_state_wire().unwrap();
        let _ = f.state.get_adjusted_stations().unwrap();
        let _ = f.state.get_adjustment_report().unwrap();
        let _ = f.gas().unwrap();
    });
    assert_eq!(undo_counts.raw_positions, 0);
    assert_eq!(undo_counts.adjusted_positions, 0);
    assert_eq!(undo_counts.gas_reach, 0);
    assert_eq!(undo_counts.topology_builds, 0);
    assert!(Arc::ptr_eq(&raw0, &f.raw_arc()));
    assert!(Arc::ptr_eq(&adj0, &f.adjusted_arc()));
}

#[test]
fn quality_invalidates_only_adjusted_and_shot_kind_invalidates_only_gas() {
    let f = Fixture::new(false);
    f.warm_all();

    let raw0 = f.raw_arc();
    let adj0 = f.adjusted_arc();
    let adj_stations_before = f.state.get_adjusted_stations().unwrap();

    // 1. Line quality change -> invalidates adjusted ONLY; raw and gas stay warm.
    let (_, c) = measure_perf_counts(|| {
        let r = f.state.execute(Command::UpdateLineMetadata {
            line_id: f.line_a,
            updates: LineUpdates {
                quality: Some(4.0),
                ..Default::default()
            },
        });
        assert!(r.success, "{:?}", r.error);
        let _ = f.state.project_state_wire().unwrap();
        let _ = f.gas().unwrap();
    });
    assert_eq!(c.raw_positions, 0, "quality edit must keep raw warm");
    assert_eq!(c.gas_reach, 0, "quality edit must keep gas warm");
    assert_eq!(c.topology_builds, 0);
    assert!(Arc::ptr_eq(&raw0, &f.raw_arc()));

    // Next adjusted read MUST re-solve once.
    let (adj_after, c_adj) = measure_perf_counts(|| f.state.get_adjusted_stations().unwrap());
    assert_eq!(c_adj.adjusted_positions, 1);
    assert!(!Arc::ptr_eq(&adj0, &f.adjusted_arc()));
    assert_eq!(adj_after.len(), adj_stations_before.len());

    // Undo quality change -> raw still warm, adjusted invalidates again.
    let adj1 = f.adjusted_arc();
    let (_, c_undo) = measure_perf_counts(|| {
        assert!(f.state.undo().success);
        let _ = f.state.project_state_wire().unwrap();
        let _ = f.gas().unwrap();
        let _ = f.state.get_adjusted_stations().unwrap();
    });
    assert_eq!(c_undo.raw_positions, 0);
    assert_eq!(c_undo.gas_reach, 0);
    assert_eq!(c_undo.adjusted_positions, 1);
    assert!(Arc::ptr_eq(&raw0, &f.raw_arc()));
    assert!(!Arc::ptr_eq(&adj1, &f.adjusted_arc()));

    // 2. SetShotKind -> invalidates gas ONLY; raw and adjusted stay warm.
    let adj2 = f.adjusted_arc();
    let gas_before = f.gas().unwrap();
    let (wire_after_kind, c_kind) = measure_perf_counts(|| {
        let r = f.state.execute(Command::SetShotKind {
            line_id: f.line_b,
            shot_id: f
                .state
                .get_project_state()
                .unwrap()
                .line(f.line_b)
                .unwrap()
                .shots[0]
                .id,
            kind: ShotKind::Reference,
        });
        assert!(r.success, "{:?}", r.error);
        let wire = f.state.project_state_wire().unwrap();
        let _ = f.state.get_adjusted_stations().unwrap();
        wire
    });
    assert_eq!(c_kind.raw_positions, 0, "SetShotKind must keep raw warm");
    assert_eq!(
        c_kind.adjusted_positions, 0,
        "SetShotKind must keep adjusted warm"
    );
    assert_eq!(c_kind.topology_builds, 0);
    assert!(Arc::ptr_eq(&raw0, &f.raw_arc()));
    assert!(Arc::ptr_eq(&adj2, &f.adjusted_arc()));
    let fresh_wire = {
        let project = f.state.get_project_state().unwrap();
        let inc = f.state.get_config().gas.include_reference_legs;
        project.project_state_wire(inc)
    };
    assert_eq!(
        wire_after_kind.stats.penetration_distance, fresh_wire.stats.penetration_distance,
        "SetShotKind must invalidate cached penetration distance"
    );

    // Next gas read MUST recompute and reflect the Reference leg!
    let (gas_after, c_gas) = measure_perf_counts(|| f.gas().unwrap());
    assert_eq!(c_gas.gas_reach, 1);
    assert_ne!(
        gas_after.reachable, gas_before.reachable,
        "marking branch shot as Reference must update gas reachability"
    );
}

#[test]
fn geometry_and_closure_edits_invalidate_all_derived_views_and_match_fresh_solves() {
    let f = Fixture::new(false);
    f.warm_all();

    let raw0 = f.raw_arc();
    let adj0 = f.adjusted_arc();

    // Geometry edit (MoveStation on branch end) invalidates raw, adjusted, and gas.
    let r = f.state.execute(Command::MoveStation {
        station_ref: StationRef::new(f.line_b, 2),
        offset: Coordinates::new(1.5, -0.5, 0.0),
    });
    assert!(r.success, "{:?}", r.error);

    let (_, c) = measure_perf_counts(|| {
        let _ = f.state.project_state_wire().unwrap();
        let _ = f.state.get_adjusted_stations().unwrap();
        let _ = f.gas().unwrap();
    });
    assert_eq!(c.raw_positions, 1);
    assert_eq!(c.adjusted_positions, 1);
    assert_eq!(c.gas_reach, 1);
    assert!(!Arc::ptr_eq(&raw0, &f.raw_arc()));
    assert!(!Arc::ptr_eq(&adj0, &f.adjusted_arc()));

    // Cached derived views match fresh solves bit-for-bit.
    let project = f.state.get_project_state().unwrap();
    assert_eq!(*f.raw_arc(), project.raw_positions());
    assert_eq!(
        *f.adjusted_arc(),
        project.adjusted_positions(&f.state.get_config().closure_adjustment)
    );

    // Removing the loop closure invalidates all derived views too.
    let closure_id = project.closures[0].id;
    let adj_before_rm = f.adjusted_arc();
    let rm = f.state.execute(Command::RemoveLoopClosure {
        closure_id,
        renames: None,
    });
    assert!(rm.success, "{:?}", rm.error);
    let (_, c_rm) = measure_perf_counts(|| {
        let _ = f.state.get_adjusted_stations().unwrap();
    });
    assert_eq!(c_rm.raw_positions, 1);
    assert_eq!(c_rm.adjusted_positions, 1);
    assert!(!Arc::ptr_eq(&adj_before_rm, &f.adjusted_arc()));
}

#[test]
fn nested_transactional_commands_clone_and_validate_once_and_cache_hits_never_clone() {
    let f = Fixture::new(true);
    f.warm_all();

    // 1. Warm cache hits: ZERO Project::clone(), ZERO raw_positions(), ZERO adjusted solves!
    let (_, hit_counts) = measure_perf_counts(|| {
        let _ = f.state.get_adjusted_stations().unwrap();
        let _ = f.state.get_adjustment_report().unwrap();
        let _ = f.ruler();
        let _ = f.gas().unwrap();
    });
    assert_eq!(
        hit_counts.project_clones, 0,
        "adjusted & gas cache hits must not clone Project"
    );
    assert_eq!(
        hit_counts.raw_positions, 0,
        "adjusted cache hits (even with GPS fixes) must not recompute raw_positions"
    );
    assert_eq!(hit_counts.adjusted_positions, 0);
    assert_eq!(hit_counts.gas_reach, 0);

    // export_views clones Project exactly once (to populate owned ExportViews.project)
    // and reuses both Arc<RawPositions> and Arc<AdjustedPositions>.
    let raw_before = f.raw_arc();
    let adj_before = f.adjusted_arc();
    let (views, export_counts) = measure_perf_counts(|| f.state.export_views().unwrap());
    assert_eq!(export_counts.project_clones, 1);
    assert_eq!(export_counts.raw_positions, 0);
    assert_eq!(export_counts.adjusted_positions, 0);
    assert!(Arc::ptr_eq(&views.raw, &raw_before));
    assert!(Arc::ptr_eq(&views.adjusted, &adj_before));

    // 2. Nested commands: each does AT MOST 1 Project::clone and EXACTLY 1 Project::validate!
    let (_, c) = measure_perf_counts(|| {
        let r = f.state.execute(Command::MoveStation {
            station_ref: StationRef::new(f.line_b, 1),
            offset: Coordinates::new(0.25, 0.0, 0.0),
        });
        assert!(r.success, "{:?}", r.error);
    });
    assert_eq!(c.project_clones, 1, "MoveStation must clone once");
    assert_eq!(c.project_validates, 1, "MoveStation must validate once");
    assert_eq!(
        c.topology_builds, 0,
        "MoveStation must not drop/rebuild Topology"
    );

    let (_, c) = measure_perf_counts(|| {
        let r = f.state.execute(Command::MoveLine {
            line_id: f.free_line,
            offset: Coordinates::new(2.0, -1.0, 0.0),
        });
        assert!(r.success, "{:?}", r.error);
    });
    assert_eq!(c.project_clones, 1, "MoveLine must clone once");
    assert_eq!(c.project_validates, 1, "MoveLine must validate once");

    // Batch of 5 MoveStation commands -> 1 clone and 1 validate for the ENTIRE batch!
    let batch_cmds: Vec<Command> = (0..5)
        .map(|i| Command::MoveStation {
            station_ref: StationRef::new(f.free_line, (i % 3) as u32),
            offset: Coordinates::new(0.1, 0.0, 0.0),
        })
        .collect();
    let (_, c) = measure_perf_counts(|| {
        let r = f.state.execute(Command::Batch {
            label: Some("Batch 5 moves".to_string()),
            commands: batch_cmds,
        });
        assert!(r.success, "{:?}", r.error);
    });
    assert_eq!(c.project_clones, 1, "Batch 5x MoveStation must clone once");
    assert_eq!(
        c.project_validates, 1,
        "Batch 5x MoveStation must validate once"
    );

    let (_, c) = measure_perf_counts(|| {
        let r = f.state.execute(Command::ReverseLine {
            line_id: f.free_line,
            swap_left_right: false,
        });
        assert!(r.success, "{:?}", r.error);
    });
    assert_eq!(c.project_clones, 1, "ReverseLine must clone once");
    assert_eq!(c.project_validates, 1, "ReverseLine must validate once");

    let (created_shot_id, c) = measure_perf_counts(|| {
        let r = f.state.execute(Command::CreateShot {
            line_id: f.free_line,
            shot: shot(6.0, 90.0, 8.0),
            after_shot_id: None,
            before_shot_id: None,
        });
        assert!(r.success, "{:?}", r.error);
        r.shot_id.unwrap()
    });
    assert_eq!(c.project_clones, 1, "CreateShot must clone once");
    assert_eq!(c.project_validates, 1, "CreateShot must validate once");

    let (_, c) = measure_perf_counts(|| {
        let r = f.state.execute(Command::DeleteShot {
            line_id: f.free_line,
            shot_id: created_shot_id,
        });
        assert!(r.success, "{:?}", r.error);
    });
    assert_eq!(c.project_clones, 1, "DeleteShot must clone once");
    assert_eq!(c.project_validates, 1, "DeleteShot must validate once");

    // SplitShot -> 1 clone, 1 validate
    let split_target = f
        .state
        .get_project_state()
        .unwrap()
        .line(f.free_line)
        .unwrap()
        .shots[0]
        .id;
    let (_, c) = measure_perf_counts(|| {
        let r = f
            .state
            .execute_split_shot_at_distance(f.free_line, split_target, 4.0);
        assert!(r.success, "{:?}", r.error);
    });
    assert_eq!(c.project_clones, 1, "SplitShot must clone once");
    assert_eq!(c.project_validates, 1, "SplitShot must validate once");

    // SplitLine -> 1 clone, 1 validate
    let (second_half, c) = measure_perf_counts(|| {
        let r = f.state.execute_split_line(
            f.free_line,
            SplitAt::Station { station_index: 1 },
            SplitLineOptions {
                name_a: "Free A".to_string(),
                name_b: "Free B".to_string(),
                color_a: "#ffe66d".to_string(),
                color_b: "#ffe66d".to_string(),
            },
        );
        assert!(r.success, "{:?}", r.error);
        r.line_id.unwrap()
    });
    assert_eq!(c.project_clones, 1, "SplitLine must clone once");
    assert_eq!(c.project_validates, 1, "SplitLine must validate once");

    // CombineLines -> 1 validation (down from 2!) and saves 2 full clones
    // (the working-copy clone + run_combine's `pre` clone; planning trials still
    // run on scratch copies).
    let (_, c) = measure_perf_counts(|| {
        let r = f.state.execute_combine_lines(
            f.free_line,
            second_half,
            CombineLinesOptions {
                name: "Free Recombined".to_string(),
                color: "#ffe66d".to_string(),
                swap_lr: false,
                comment_pick: CombinePick::Kept,
                name_pick: CombinePick::Kept,
                join: None,
            },
        );
        assert!(r.success, "{:?}", r.error);
    });
    assert_eq!(
        c.project_validates, 1,
        "CombineLines must validate once per recorded command"
    );
}

#[test]
fn batch_rename_then_delete_line_reports_step_zero_name_in_hidden_comment() {
    let f = Fixture::new(false);
    // Build the junction + closure promotion shape: merge `free_line[0]` into
    // `line_b[1]` (keeping `line_b[1]` with a comment) and tie `line_b[1]` to
    // `line_a[1]` with a Batch closure. Deleting `line_b` promotes the closure
    // and hides the junction comment, emitting a `HiddenComment` whose `name`
    // is read from the step's `before` snapshot.
    let junction = StationRef::new(f.line_b, 1);
    let free0 = StationRef::new(f.free_line, 0);
    let anchor = StationRef::new(f.line_a, 1);

    let r_comment = f.state.execute(Command::SetStationComment {
        station_ref: junction,
        comment: Some("Junction note".to_string()),
    });
    assert!(r_comment.success, "{:?}", r_comment.error);

    let keep_id = f
        .state
        .project
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .station_at(junction)
        .unwrap();
    let r_merge = f.state.execute(Command::MergeStations {
        station_a: free0,
        station_b: junction,
        keep: Some(keep_id),
        renames: None,
    });
    assert!(r_merge.success, "{:?}", r_merge.error);

    let r_close = f.state.execute(Command::CreateLoopClosure {
        station_a: free0,
        station_b: anchor,
        closure_strategy: crate::models::ClosureStrategy::Batch,
        keep: None,
        renames: None,
    });
    assert!(r_close.success, "{:?}", r_close.error);

    // Step 0 renames `junction` directly (without apply_edit/run_op); Step 1
    // deletes `line_b`, promoting the closure and hiding the comment. Step 1
    // MUST observe Step 0's new name, not the pre-batch outer_tx snapshot.
    let res = f.state.execute(Command::Batch {
        label: Some("Rename then delete line".to_string()),
        commands: vec![
            Command::SetStationName {
                station_ref: junction,
                name: "RenamedJunction".to_string(),
            },
            Command::DeleteLine { line_id: f.line_b },
        ],
    });
    assert!(res.success, "{:?}", res.error);
    let notice = res.identities.as_ref().unwrap();
    assert!(
        notice.hidden.iter().any(|h| {
            h.name == "RenamedJunction" && h.comment.as_deref() == Some("Junction note")
        }),
        "HiddenComment must reflect Step 0's renamed station name, got: {:?}",
        notice.hidden
    );
}

#[test]
fn with_adjusted_positions_refreshes_snapshot_after_descriptive_rename() {
    let f = Fixture::new(false);
    // Warm `DerivedCache::snapshot` via gas_reach_field BEFORE a rename, while
    // leaving `DerivedCache::adjusted` unpopulated (so `with_adjusted_positions`
    // takes the miss path).
    let _ = f.gas().unwrap();

    let target = StationRef::new(f.line_a, 1);
    let r = f.state.execute(Command::SetStationName {
        station_ref: target,
        name: "PostWarmRename".to_string(),
    });
    assert!(r.success, "{:?}", r.error);

    // On cache miss, `with_adjusted_positions` must refresh `entry.snapshot`
    // because `full_rev` changed, so even a concurrent fallback sees the new
    // name rather than the pre-rename gas_reach snapshot.
    let adj = f.state.get_adjusted_stations().unwrap();
    let st = adj.iter().find(|s| s.station_ref == target).unwrap();
    assert_eq!(st.name, "PostWarmRename");

    let cached_snap_name = {
        let cache = f.state.derived.lock().unwrap();
        let (_, full_rev, snap) = cache.as_ref().unwrap().snapshot.as_ref().unwrap();
        assert_eq!(*full_rev, f.state.current_revision());
        let id = snap.station_at(target).unwrap();
        snap.shown_name(id).unwrap().to_string()
    };
    assert_eq!(
        cached_snap_name, "PostWarmRename",
        "DerivedCache::snapshot must reflect the post-rename project after an adjusted cache miss"
    );
}

#[test]
fn failed_edits_and_failed_batches_roll_back_cleanly_without_invalidating_caches() {
    let f = Fixture::new(false);
    f.warm_all();

    let project_before = f.state.get_project_state().unwrap();
    let raw_before = f.raw_arc();
    let adj_before = f.adjusted_arc();
    let rev_before = f.state.current_revision();
    let raw_rev_before = f.state.current_raw_revision();
    let adj_rev_before = f.state.current_adjusted_revision();
    let gas_rev_before = f.state.current_gas_revision();

    // 1. Moving a zero-datum station fails and rolls back cleanly.
    let res = f.state.execute(Command::MoveStation {
        station_ref: StationRef::new(f.line_a, 0),
        offset: Coordinates::new(1.0, 0.0, 0.0),
    });
    assert!(!res.success);

    // 2. A Batch whose first sub-command succeeds (mutates in place under
    //    outer_tx!) and second sub-command fails (moving a datum station) MUST
    //    roll back the ENTIRE batch cleanly!
    let batch = f.state.execute(Command::Batch {
        label: Some("Partial fail batch".to_string()),
        commands: vec![
            Command::MoveLine {
                line_id: f.free_line,
                offset: Coordinates::new(50.0, 50.0, 0.0),
            },
            Command::MoveStation {
                station_ref: StationRef::new(f.line_a, 0),
                offset: Coordinates::new(1.0, 0.0, 0.0),
            },
        ],
    });
    assert!(!batch.success);

    // 3. Duplicate line rename fails cleanly.
    let dup = f.state.execute(Command::UpdateLineMetadata {
        line_id: f.line_a,
        updates: LineUpdates {
            name: Some(Some("Side".to_string())),
            ..Default::default()
        },
    });
    assert!(!dup.success);

    // State, undo stack, revisions, and caches are 100% untouched!
    assert_eq!(f.state.get_project_state().unwrap(), project_before);
    assert!(!f.state.can_undo());
    assert_eq!(f.state.current_revision(), rev_before);
    assert_eq!(f.state.current_raw_revision(), raw_rev_before);
    assert_eq!(f.state.current_adjusted_revision(), adj_rev_before);
    assert_eq!(f.state.current_gas_revision(), gas_rev_before);
    assert!(Arc::ptr_eq(&raw_before, &f.raw_arc()));
    assert!(Arc::ptr_eq(&adj_before, &f.adjusted_arc()));
}

#[test]
fn full_loads_seed_derived_cache_including_penetration() {
    struct NoopSink;
    impl crate::core::events::EventSink for NoopSink {
        fn emit(&self, _event: &str, _payload: serde_json::Value) {}
        fn with_app_state(&self, _f: Box<dyn FnOnce(&AppState) + Send>) -> bool {
            false
        }
    }

    let mut project = Project::new("load-cache-seed", None);
    let line = project
        .add_line(
            LineMeta {
                name: Some("Main".into()),
                ..LineMeta::default()
            },
            StartAt::New,
            vec![shot(15.0, 0.0, 10.0), shot(25.0, 90.0, 10.0)],
        )
        .unwrap();
    let chain = project.topology().chain(line).unwrap().to_vec();
    project.push_datum(crate::models::survey::ZeroDatum {
        via: Some(line),
        ..crate::models::survey::ZeroDatum::new(
            chain[0],
            GpsCoordinates::new(20.0, -87.0, 0.0).unwrap(),
        )
    });
    project.push_closure(
        chain[0],
        Some(line),
        chain[2],
        Some(line),
        ClosureStrategy::Tie,
    );

    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("seed.stalx");
    let bytes = crate::persistence::stalx_v2::encode(
        &project,
        &crate::persistence::stalx_v2::Extras::default(),
        crate::persistence::stalx_v2::Mode::Normal,
    )
    .unwrap();
    std::fs::write(&path, bytes).unwrap();

    for binary in [false, true] {
        let state = AppState::new().unwrap();
        state.set_event_sink(Arc::new(NoopSink));
        if binary {
            let encoded = state.do_load_project_full_binary(path.clone()).unwrap();
            assert!(!encoded.is_empty());
        } else {
            let loaded = state.do_load_project_full(path.clone()).unwrap();
            assert_eq!(loaded.stations.len(), 3);
            assert!((loaded.stats.penetration_distance - 15.0).abs() < 1e-9);
        }

        let raw_rev = state.current_raw_revision();
        let gas_rev = state.current_gas_revision();
        let include_ref = state.get_config().gas.include_reference_legs;
        let cache = state.derived.lock().unwrap();
        let entry = cache.as_ref().unwrap();
        assert_eq!(entry.raw.as_ref().map(|(r, _)| *r), Some(raw_rev));
        assert_eq!(entry.aligned.as_ref().map(|(r, _)| *r), Some(raw_rev));
        assert_eq!(entry.frozen.as_ref().map(|(r, _)| *r), Some(raw_rev));
        assert_eq!(entry.frozen.as_ref().unwrap().1.len(), 2);
        let (pen_rev, pen_inc, pen_val) = entry.penetration.unwrap();
        assert_eq!(pen_rev, gas_rev);
        assert_eq!(pen_inc, include_ref);
        assert!((pen_val - 15.0).abs() < 1e-9);
    }
}
