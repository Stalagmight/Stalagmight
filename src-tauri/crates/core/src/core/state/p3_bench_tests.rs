//! Reproducible benchmark for issue #844 report P3 (geometry cache
//! preservation on descriptive edits, single clone/validation on nested
//! transactional commands, and zero-clone adjusted-positions cache hits).
//!
//! Run in release mode (and/or debug mode for apples-to-apples desktop runs):
//! ```text
//! cargo test --release --manifest-path src-tauri/Cargo.toml -p stalagmight-core --lib p3_bench_tests -- --ignored --nocapture
//! ```
//! Fully synthetic surveys only (500 / 3,000 / 12,000 shots).

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    reason = "benchmark test module: prints tables and fails fast on setup errors"
)]

use std::sync::Arc;
use std::time::Instant;

use super::AppState;
use crate::config::GasConfig;
use crate::core::Command;
use crate::models::survey::{ClosureStrategy, LineMeta, Project, StartAt};
use crate::models::{
    Coordinates, CreditEdit, CreditTargets, CylRole, Cylinder, Diver, GpsCoordinates, LineId,
    LineUpdates, Person, RulerEndpoint, ShotData, ShotKind, ShotUpdates, StationRef, TankMaterial,
};

const SHOTS_PER_LINE: usize = 50;

fn synthetic_shot(line: usize, i: usize) -> ShotData {
    let azimuth = ((line * 37 + i * 11) % 360) as f64 + 0.25;
    ShotData {
        azimuth_in: azimuth,
        azimuth_out: azimuth,
        length: 3.0 + ((line + i * 7) % 9) as f64 * 1.125,
        depth_in: 5.0 + (i as f64) * 0.1,
        depth_out: 5.1 + (i as f64) * 0.1,
        left: Some(1.5),
        right: Some(2.0),
        up: Some(0.75),
        down: Some(1.25),
        comment: i.is_multiple_of(10).then(|| format!("note {line}-{i}")),
        marker_index: Some(i as u32),
        ..Default::default()
    }
}

/// Build a synthetic branching cave survey with `total_shots` shots (in 50-shot
/// lines), a GPS datum at the entrance, and Batch loop closures every 5 lines
/// so the least-squares closure adjustment actually solves loops.
struct BenchSurvey {
    state: AppState,
    lines: Vec<LineId>,
    mid_line: LineId,
    mid_shot_id: u32,
    leaf_line: LineId,
    free_line: LineId,
    diver: Diver,
    cylinders: Vec<Cylinder>,
    gas_config: GasConfig,
}

impl BenchSurvey {
    fn build(total_shots: usize) -> Self {
        let line_count = (total_shots / SHOTS_PER_LINE).max(4);
        let mut p = Project::new(format!("Synthetic {total_shots}"), None);
        let mut lines = Vec::with_capacity(line_count);

        for idx in 0..line_count {
            let shots: Vec<ShotData> = (0..SHOTS_PER_LINE)
                .map(|i| synthetic_shot(idx, i))
                .collect();
            let meta = LineMeta {
                name: Some(format!("Line {idx}")),
                color: "#4ecdc4".to_string(),
                ..Default::default()
            };
            let start = if idx == 0 {
                StartAt::New
            } else if idx + 1 == line_count {
                // Keep the last line as a free (unanchored) piece for MoveLine/MoveSegment.
                StartAt::New
            } else {
                let parent = lines[(idx - 1) / 2];
                let at = 1 + ((idx * 7) % (SHOTS_PER_LINE - 1));
                let station = p.line(parent).unwrap().station(at).unwrap();
                StartAt::Station(station)
            };
            let id = p.add_line(meta, start, shots).unwrap();
            if idx == 0 {
                let root = p.line(id).unwrap().start;
                p.set_placement(root, 0.0, 0.0).unwrap();
            } else if idx + 1 == line_count {
                let root = p.line(id).unwrap().start;
                p.set_placement(root, 500.0, 500.0).unwrap();
            }
            lines.push(id);
        }

        // Anchor the main tree with a GPS datum at station 0 of line 0.
        let root_station = p.line(lines[0]).unwrap().start;
        p.set_datum(
            root_station,
            Some(lines[0]),
            GpsCoordinates::new(20.2114, -87.4654, 0.0).unwrap(),
            None,
        )
        .unwrap();

        // Add Batch loop closures so Closures Computed View runs real least-squares solves.
        let main_count = line_count - 1;
        for idx in (4..main_count).step_by(5) {
            let a = p.line(lines[idx]).unwrap().stations().last().unwrap();
            let b = p.line(lines[idx - 3]).unwrap().station(2).unwrap();
            if a != b {
                p.push_closure(
                    a,
                    Some(lines[idx]),
                    b,
                    Some(lines[idx - 3]),
                    ClosureStrategy::Batch,
                );
            }
        }
        assert!(p.validate().is_empty(), "{:?}", p.validate());

        let mid_line = lines[main_count / 2];
        let mid_shot_id = p.line(mid_line).unwrap().shots[SHOTS_PER_LINE / 2].id;
        let leaf_line = lines[main_count - 1];
        let free_line = lines[line_count - 1];

        let state = AppState::new().unwrap();
        state.set_project_for_tests(p);

        let diver = Diver::new(15.0, Some("Diver".to_string())).unwrap();
        let cylinders = vec![Cylinder::new(
            24.0,
            200.0,
            200.0,
            TankMaterial::Steel,
            CylRole::BackGas,
            Some("Double 12".to_string()),
        )
        .unwrap()];
        let gas_config = GasConfig::default();

        Self {
            state,
            lines,
            mid_line,
            mid_shot_id,
            leaf_line,
            free_line,
            diver,
            cylinders,
            gas_config,
        }
    }

    fn warm_all_caches(&self) {
        let _ = self.state.project_state_wire().unwrap();
        let _ = self.state.get_adjusted_stations().unwrap();
        let _ = self.state.get_adjustment_report().unwrap();
        let _ = self
            .state
            .gas_reach_field(
                None,
                None,
                &[],
                &[],
                &self.diver,
                &self.cylinders,
                &self.gas_config,
                &[],
            )
            .unwrap();
    }

    fn raw_ptr(&self) -> *const crate::models::survey::RawPositions {
        let guard = self.state.project.lock().unwrap();
        let raw = self.state.raw_positions_of(guard.as_ref().unwrap());
        Arc::as_ptr(&raw)
    }

    fn adjusted_ptr(&self) -> Option<*const crate::models::survey::AdjustedPositions> {
        let cache = self.state.derived.lock().unwrap();
        let entry = cache.as_ref()?;
        let adj_rev = self.state.current_adjusted_revision();
        entry
            .adjusted
            .as_ref()
            .filter(|(rev, _, _)| *rev == adj_rev)
            .map(|(_, _, a)| Arc::as_ptr(a))
    }
}

fn median_ms(runs: usize, mut f: impl FnMut()) -> f64 {
    // 1 warmup
    f();
    let mut times = Vec::with_capacity(runs);
    for _ in 0..runs {
        let t0 = Instant::now();
        f();
        times.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    times.sort_by(f64::total_cmp);
    times[times.len() / 2]
}

#[test]
#[ignore = "reproducible P3 benchmark: cargo test --release ... p3_bench_tests -- --ignored --nocapture"]
fn p3_benchmark_suite() {
    let runs = 5usize;
    println!("\n=== P3 Benchmark Suite (median of {runs} runs after 1 warmup, ms) ===");
    for &shots in &[500usize, 3_000, 12_000] {
        let s = BenchSurvey::build(shots);
        s.warm_all_caches();
        let raw_before = s.raw_ptr();
        let adj_before = s.adjusted_ptr();

        println!(
            "\n--- Survey size: {shots} shots ({} lines) ---",
            s.lines.len()
        );

        // 1. SetStationComment + map refresh (project_state_wire + get_adjusted_stations + get_adjustment_report + gas)
        let mut toggle = 0usize;
        let t_comment_only = median_ms(runs, || {
            toggle += 1;
            let res = s.state.execute(Command::SetStationComment {
                station_ref: StationRef::new(s.mid_line, 5),
                comment: Some(format!("comment-{toggle}")),
            });
            assert!(res.success, "{:?}", res.error);
        });
        let raw_after_comment = s.raw_ptr();
        let adj_after_comment = s.adjusted_ptr();
        let raw_preserved_comment = raw_after_comment == raw_before;
        let adj_preserved_comment = adj_after_comment == adj_before && adj_before.is_some();

        let t_comment_plus_views = median_ms(runs, || {
            toggle += 1;
            let res = s.state.execute(Command::SetStationComment {
                station_ref: StationRef::new(s.mid_line, 5),
                comment: Some(format!("comment-view-{toggle}")),
            });
            assert!(res.success);
            let _ = s.state.project_state_wire().unwrap();
            let _ = s.state.get_adjusted_stations().unwrap();
            let _ = s.state.get_adjustment_report().unwrap();
            let _ = s
                .state
                .gas_reach_field(
                    None,
                    None,
                    &[],
                    &[],
                    &s.diver,
                    &s.cylinders,
                    &s.gas_config,
                    &[],
                )
                .unwrap();
        });

        // 2. Undo + Redo of comment edit + views
        let t_comment_undo_redo_views = median_ms(runs, || {
            assert!(s.state.undo().success);
            let _ = s.state.get_adjusted_stations().unwrap();
            assert!(s.state.redo().success);
            let _ = s.state.get_adjusted_stations().unwrap();
        });

        // 3. UpdateLineMetadata (color/name only) + adjusted view
        let mut color_i = 0usize;
        let t_line_meta_color = median_ms(runs, || {
            color_i += 1;
            let color = if color_i % 2 == 0 {
                "#ff6b6b"
            } else {
                "#4ecdc4"
            };
            let res = s.state.execute(Command::UpdateLineMetadata {
                line_id: s.mid_line,
                updates: LineUpdates {
                    color: Some(color.to_string()),
                    ..Default::default()
                },
            });
            assert!(res.success);
            let _ = s.state.get_adjusted_stations().unwrap();
        });

        // 4. EditShotCredit (single shot) + adjusted view
        let mut credit_i = 0usize;
        let t_shot_credit = median_ms(runs, || {
            credit_i += 1;
            let res = s.state.execute(Command::EditShotCredit {
                targets: CreditTargets::Shots {
                    shots: vec![(s.mid_line, s.mid_shot_id)],
                },
                edit: CreditEdit {
                    set_surveyors: Some(vec![
                        Person::new(&format!("Diver {credit_i}"), None).unwrap()
                    ]),
                    ..Default::default()
                },
            });
            assert!(res.success);
            let _ = s.state.get_adjusted_stations().unwrap();
        });

        // 5. UpdateShot (comment only) + adjusted view
        let mut shot_c = 0usize;
        let t_shot_comment = median_ms(runs, || {
            shot_c += 1;
            let res = s.state.execute(Command::UpdateShot {
                line_id: s.mid_line,
                shot_id: s.mid_shot_id,
                updates: ShotUpdates {
                    comment: Some(Some(format!("shot-c-{shot_c}"))),
                    ..Default::default()
                },
            });
            assert!(res.success);
            let _ = s.state.get_adjusted_stations().unwrap();
        });

        // 6. SetShotKind (Jump <-> Normal) + adjusted view (raw+adjusted should stay warm)
        let mut kind_i = 0usize;
        let t_shot_kind = median_ms(runs, || {
            kind_i += 1;
            let kind = if kind_i % 2 == 0 {
                ShotKind::Jump
            } else {
                ShotKind::Normal
            };
            let res = s.state.execute(Command::SetShotKind {
                line_id: s.mid_line,
                shot_id: s.mid_shot_id,
                kind,
            });
            assert!(res.success);
            let _ = s.state.get_adjusted_stations().unwrap();
        });

        // 7. Warm cache hits on adjusted derived views
        s.warm_all_caches();
        let t_adj_stations_hit = median_ms(runs, || {
            let _ = s.state.get_adjusted_stations().unwrap();
        });
        let t_adj_report_hit = median_ms(runs, || {
            let _ = s.state.get_adjustment_report().unwrap();
        });
        let t_ruler_hit = median_ms(runs, || {
            let _ = s
                .state
                .along_line_between(
                    RulerEndpoint {
                        line_id: s.lines[0],
                        station_index: Some(0),
                        shot_id: None,
                        t: None,
                    },
                    RulerEndpoint {
                        line_id: s.leaf_line,
                        station_index: Some(10),
                        shot_id: None,
                        t: None,
                    },
                )
                .unwrap();
        });

        // 8. Nested transactional geometry commands (double clone + double validate)
        let mut move_sign = 1.0_f64;
        let t_move_station = median_ms(runs, || {
            move_sign = -move_sign;
            let res = s.state.execute(Command::MoveStation {
                station_ref: StationRef::new(s.leaf_line, SHOTS_PER_LINE as u32),
                offset: Coordinates::new(0.1 * move_sign, 0.0, 0.0),
            });
            assert!(res.success, "{:?}", res.error);
        });

        let t_move_line = median_ms(runs, || {
            move_sign = -move_sign;
            let res = s.state.execute(Command::MoveLine {
                line_id: s.free_line,
                offset: Coordinates::new(0.5 * move_sign, 0.0, 0.0),
            });
            assert!(res.success, "{:?}", res.error);
        });

        let t_batch_5_moves = median_ms(runs, || {
            move_sign = -move_sign;
            let cmds: Vec<Command> = (1..=5)
                .map(|k| Command::MoveStation {
                    station_ref: StationRef::new(s.leaf_line, (SHOTS_PER_LINE - k) as u32),
                    offset: Coordinates::new(0.05 * move_sign, 0.0, 0.0),
                })
                .collect();
            let res = s.state.execute(Command::Batch {
                label: Some("Move 5 stations".to_string()),
                commands: cmds,
            });
            assert!(res.success, "{:?}", res.error);
        });

        let t_reverse_line = median_ms(runs, || {
            let res = s.state.execute(Command::ReverseLine {
                line_id: s.leaf_line,
                swap_left_right: false,
            });
            assert!(res.success, "{:?}", res.error);
        });

        let t_create_delete_shot = median_ms(runs, || {
            let res = s.state.execute(Command::CreateShot {
                line_id: s.leaf_line,
                shot: synthetic_shot(999, 1),
                after_shot_id: None,
                before_shot_id: None,
            });
            assert!(res.success, "{:?}", res.error);
            let shot_id = res.shot_id.unwrap();
            let del = s.state.execute(Command::DeleteShot {
                line_id: s.leaf_line,
                shot_id,
            });
            assert!(del.success, "{:?}", del.error);
        });

        println!("  cache preserved after SetStationComment: raw={raw_preserved_comment}, adjusted={adj_preserved_comment}");
        println!("  SetStationComment (command only)         : {t_comment_only:>8.2} ms");
        println!("  SetStationComment + all derived views    : {t_comment_plus_views:>8.2} ms");
        println!(
            "  Comment undo + redo + adjusted views     : {t_comment_undo_redo_views:>8.2} ms"
        );
        println!("  UpdateLineMetadata (color) + adjusted    : {t_line_meta_color:>8.2} ms");
        println!("  EditShotCredit (1 shot) + adjusted       : {t_shot_credit:>8.2} ms");
        println!("  UpdateShot (comment) + adjusted          : {t_shot_comment:>8.2} ms");
        println!("  SetShotKind + adjusted                   : {t_shot_kind:>8.2} ms");
        println!("  get_adjusted_stations (cache hit)        : {t_adj_stations_hit:>8.2} ms");
        println!("  get_adjustment_report (cache hit)        : {t_adj_report_hit:>8.2} ms");
        println!("  along_line_between (cache hit)           : {t_ruler_hit:>8.2} ms");
        println!("  MoveStation (nested run_op)              : {t_move_station:>8.2} ms");
        println!("  MoveLine (nested run_op)                 : {t_move_line:>8.2} ms");
        println!("  Batch 5x MoveStation                     : {t_batch_5_moves:>8.2} ms");
        println!("  ReverseLine (nested apply_edit)          : {t_reverse_line:>8.2} ms");
        println!("  CreateShot + DeleteShot (nested edit)    : {t_create_delete_shot:>8.2} ms");
    }
}

#[test]
#[ignore = "deterministic P3 work-count breakdown: cargo test ... p3_work_counts_table -- --ignored --nocapture"]
fn p3_work_counts_table() {
    use crate::models::survey::perf_counters::measure_perf_counts;

    let s = BenchSurvey::build(3_000);
    s.warm_all_caches();

    println!("\n=== P3 Deterministic Work Counts (3,000-shot branching survey with closures) ===");
    println!(
        "  {:<44} {:>6} {:>6} {:>6} {:>6} {:>6} {:>6}",
        "Operation", "clones", "valid", "raw", "adj", "topo", "gas"
    );

    let report = |label: &str, f: &mut dyn FnMut()| {
        let (_, c) = measure_perf_counts(f);
        println!(
            "  {:<44} {:>6} {:>6} {:>6} {:>6} {:>6} {:>6}",
            label,
            c.project_clones,
            c.project_validates,
            c.raw_positions,
            c.adjusted_positions,
            c.topology_builds,
            c.gas_reach,
        );
    };

    report("SetStationComment + all derived views", &mut || {
        assert!(
            s.state
                .execute(Command::SetStationComment {
                    station_ref: StationRef::new(s.mid_line, 5),
                    comment: Some("count-note".to_string()),
                })
                .success
        );
        let _ = s.state.project_state_wire().unwrap();
        let _ = s.state.get_adjusted_stations().unwrap();
        let _ = s.state.get_adjustment_report().unwrap();
        let _ = s
            .state
            .gas_reach_field(
                None,
                None,
                &[],
                &[],
                &s.diver,
                &s.cylinders,
                &s.gas_config,
                &[],
            )
            .unwrap();
    });
    report("Undo comment + all derived views", &mut || {
        assert!(s.state.undo().success);
        let _ = s.state.project_state_wire().unwrap();
        let _ = s.state.get_adjusted_stations().unwrap();
        let _ = s.state.get_adjustment_report().unwrap();
    });
    report("Redo comment + all derived views", &mut || {
        assert!(s.state.redo().success);
        let _ = s.state.project_state_wire().unwrap();
        let _ = s.state.get_adjusted_stations().unwrap();
        let _ = s.state.get_adjustment_report().unwrap();
    });
    report("UpdateLineMetadata (color) + adjusted", &mut || {
        assert!(
            s.state
                .execute(Command::UpdateLineMetadata {
                    line_id: s.mid_line,
                    updates: LineUpdates {
                        color: Some("#ff6b6b".to_string()),
                        ..Default::default()
                    },
                })
                .success
        );
        let _ = s.state.get_adjusted_stations().unwrap();
    });
    report("UpdateLineMetadata (quality) + raw+adj+gas", &mut || {
        assert!(
            s.state
                .execute(Command::UpdateLineMetadata {
                    line_id: s.mid_line,
                    updates: LineUpdates {
                        quality: Some(2.0),
                        ..Default::default()
                    },
                })
                .success
        );
        let _ = s.state.project_state_wire().unwrap();
        let _ = s.state.get_adjusted_stations().unwrap();
        let _ = s
            .state
            .gas_reach_field(
                None,
                None,
                &[],
                &[],
                &s.diver,
                &s.cylinders,
                &s.gas_config,
                &[],
            )
            .unwrap();
    });
    report("SetShotKind (Jump) + raw+adj+gas", &mut || {
        assert!(
            s.state
                .execute(Command::SetShotKind {
                    line_id: s.mid_line,
                    shot_id: s.mid_shot_id,
                    kind: ShotKind::Jump,
                })
                .success
        );
        let _ = s.state.project_state_wire().unwrap();
        let _ = s.state.get_adjusted_stations().unwrap();
        let _ = s
            .state
            .gas_reach_field(
                None,
                None,
                &[],
                &[],
                &s.diver,
                &s.cylinders,
                &s.gas_config,
                &[],
            )
            .unwrap();
    });
    report("get_adjusted_stations (cache hit)", &mut || {
        let _ = s.state.get_adjusted_stations().unwrap();
    });
    report("get_adjustment_report (cache hit)", &mut || {
        let _ = s.state.get_adjustment_report().unwrap();
    });
    report("along_line_between (cache hit)", &mut || {
        let _ = s
            .state
            .along_line_between(
                RulerEndpoint {
                    line_id: s.lines[0],
                    station_index: Some(0),
                    shot_id: None,
                    t: None,
                },
                RulerEndpoint {
                    line_id: s.leaf_line,
                    station_index: Some(10),
                    shot_id: None,
                    t: None,
                },
            )
            .unwrap();
    });
    report("MoveStation (nested run_op)", &mut || {
        assert!(
            s.state
                .execute(Command::MoveStation {
                    station_ref: StationRef::new(s.leaf_line, SHOTS_PER_LINE as u32),
                    offset: Coordinates::new(0.2, 0.0, 0.0),
                })
                .success
        );
    });
    report("MoveLine (nested run_op)", &mut || {
        assert!(
            s.state
                .execute(Command::MoveLine {
                    line_id: s.free_line,
                    offset: Coordinates::new(1.0, 0.0, 0.0),
                })
                .success
        );
    });
    report("Batch 5x MoveStation", &mut || {
        let cmds: Vec<Command> = (1..=5)
            .map(|k| Command::MoveStation {
                station_ref: StationRef::new(s.leaf_line, (SHOTS_PER_LINE - k) as u32),
                offset: Coordinates::new(0.05, 0.0, 0.0),
            })
            .collect();
        assert!(
            s.state
                .execute(Command::Batch {
                    label: Some("Move 5".to_string()),
                    commands: cmds,
                })
                .success
        );
    });
    report("ReverseLine (nested apply_edit)", &mut || {
        assert!(
            s.state
                .execute(Command::ReverseLine {
                    line_id: s.leaf_line,
                    swap_left_right: false,
                })
                .success
        );
    });
    let mut created_id = 0u32;
    report("CreateShot (nested apply_edit)", &mut || {
        let r = s.state.execute(Command::CreateShot {
            line_id: s.leaf_line,
            shot: synthetic_shot(999, 1),
            after_shot_id: None,
            before_shot_id: None,
        });
        assert!(r.success);
        created_id = r.shot_id.unwrap();
    });
    report("DeleteShot (nested apply_edit)", &mut || {
        assert!(
            s.state
                .execute(Command::DeleteShot {
                    line_id: s.leaf_line,
                    shot_id: created_id,
                })
                .success
        );
    });
}
