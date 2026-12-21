//! Release-build benchmark for P8 (#844): history preview listing and
//! reversed-line extraction during history stepping on synthetic surveys
//! scaled to 500, 3,000, and 12,000 shots.
//!
//! Run with:
//! ```text
//! cargo test --release --manifest-path src-tauri/Cargo.toml -p stalagmight-core --lib \
//!   history_preview_bench -- --ignored --nocapture --test-threads=1
//! ```

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    reason = "benchmark module: panics on setup failure and prints the measurement table"
)]

use std::hint::black_box;
use std::time::Instant;

use chrono::NaiveDate;
use tempfile::TempDir;

use super::AppState;
use crate::core::Command;
use crate::models::survey::{LineMeta, Project, StartAt};
use crate::models::{
    CreditEdit, CreditTargets, LineId, LineUpdates, Person, ShotData, ShotKind, ShotUpdates,
    StationRef,
};
use crate::persistence::stalx_v2::{self, Extras, Mode};

fn synthetic_shot(i: usize) -> ShotData {
    let az = ((i * 17) % 360) as f64 + 0.5;
    ShotData {
        length: 4.0 + (i % 7) as f64 * 0.5,
        azimuth_in: az,
        azimuth_out: az,
        depth_in: 10.0 + (i as f64) * 0.01,
        depth_out: 10.01 + (i as f64) * 0.01,
        left: Some(1.2),
        right: Some(1.4),
        up: Some(0.8),
        down: Some(1.1),
        ..ShotData::default()
    }
}

fn named_line(name: &str) -> LineMeta {
    LineMeta {
        name: Some(name.to_string()),
        color: "#4ecdc4".to_string(),
        ..LineMeta::default()
    }
}

fn build_survey(shots: usize) -> (Project, LineId, LineId) {
    let mut p = Project::new("P8 Bench", None);
    let main = p
        .add_line(
            named_line("Main"),
            StartAt::New,
            (0..shots).map(synthetic_shot).collect(),
        )
        .unwrap();
    let start = p.line(main).unwrap().start;
    p.set_placement(start, 0.0, 0.0).unwrap();

    let side = p
        .add_line(
            named_line("Disposable"),
            StartAt::New,
            (0..shots).map(synthetic_shot).collect(),
        )
        .unwrap();
    let side_start = p.line(side).unwrap().start;
    p.set_placement(side_start, 500.0, 0.0).unwrap();
    (p, main, side)
}

fn open_project(project: &Project) -> (TempDir, std::path::PathBuf, AppState) {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("p8-bench.stalx");
    std::fs::write(
        &path,
        stalx_v2::encode(project, &Extras::default(), Mode::Normal).unwrap(),
    )
    .unwrap();
    let state = AppState::new().unwrap();
    let r = state.execute(Command::OpenProject { path: path.clone() });
    assert!(r.success, "{:?}", r.error);
    (dir, path, state)
}

fn exec(state: &AppState, cmd: Command) {
    let r = state.execute(cmd);
    assert!(r.success, "command failed: {:?}", r.error);
}

fn median_us(mut samples: Vec<f64>) -> f64 {
    samples.sort_by(f64::total_cmp);
    samples[samples.len() / 2]
}

fn time_us<T>(f: impl FnOnce() -> T) -> (T, f64) {
    let t0 = Instant::now();
    let out = black_box(f());
    (out, t0.elapsed().as_secs_f64() * 1_000_000.0)
}

/// Record 20 eligible digest-backed entries (none with pre-recorded preview rows).
fn populate_20_eligible(state: &AppState, main: LineId, disposable: LineId) {
    let shot_ids: Vec<u32> = state
        .get_project_state()
        .unwrap()
        .line(main)
        .unwrap()
        .shots
        .iter()
        .map(|s| s.id)
        .collect();

    // 1-5: set_station_comment
    for i in 0..5 {
        exec(
            state,
            Command::SetStationComment {
                station_ref: StationRef::new(main, (i * 10 + 1) as u32),
                comment: Some(format!("Bench comment #{i}")),
            },
        );
    }
    // 6-10: update_shot (multi-cell edit)
    for i in 0..5 {
        exec(
            state,
            Command::UpdateShot {
                line_id: main,
                shot_id: shot_ids[i * 10 + 2],
                updates: ShotUpdates {
                    length: Some(7.25 + i as f64),
                    azimuth_in: Some(123.5 + i as f64),
                    left: Some(Some(2.1)),
                    right: Some(Some(2.2)),
                    up: Some(Some(1.5)),
                    down: Some(Some(1.6)),
                    ..Default::default()
                },
            },
        );
    }
    // 11-12: set_shot_kind
    for i in 0..2 {
        exec(
            state,
            Command::SetShotKind {
                line_id: main,
                shot_id: shot_ids[i * 10 + 3],
                kind: ShotKind::Reference,
            },
        );
    }
    // 13-14: create_shot
    for i in 0..2 {
        exec(
            state,
            Command::CreateShot {
                line_id: main,
                shot: synthetic_shot(9000 + i),
                after_shot_id: Some(shot_ids[i * 10 + 4]),
                before_shot_id: None,
            },
        );
    }
    // 15-16: create_line
    for i in 0..2 {
        exec(
            state,
            Command::CreateLine {
                name: Some(format!("New Branch {i}")),
                color: "#ff9900".to_string(),
                direction: None,
                surveyor: None,
                date: None,
                shots: vec![synthetic_shot(1), synthetic_shot(2)],
                cave_section_id: None,
            },
        );
    }
    // 17: edit_shot_credit across all shots of `main`
    exec(
        state,
        Command::EditShotCredit {
            targets: CreditTargets::Line { line_id: main },
            edit: CreditEdit {
                set_surveyors: Some(vec![Person::named("Alice").unwrap()]),
                set_explorers: Some(vec![Person::named("Bob").unwrap()]),
                set_date: Some(NaiveDate::from_ymd_opt(2026, 6, 15)),
                ..Default::default()
            },
        },
    );
    // 18: edit_shot_credit again across all shots of `main`
    exec(
        state,
        Command::EditShotCredit {
            targets: CreditTargets::Line { line_id: main },
            edit: CreditEdit {
                set_surveyors: Some(vec![
                    Person::named("Alice").unwrap(),
                    Person::named("Carol").unwrap(),
                ]),
                set_date: Some(NaiveDate::from_ymd_opt(2026, 6, 16)),
                ..Default::default()
            },
        },
    );
    // 19: update_line_metadata (name + surveyor + date + color) across all shots of `main`
    exec(
        state,
        Command::UpdateLineMetadata {
            line_id: main,
            updates: LineUpdates {
                name: Some(Some("Main Renamed".to_string())),
                color: Some("#2288ff".to_string()),
                surveyor: Some(Some("Dave".to_string())),
                date: Some(NaiveDate::from_ymd_opt(2026, 7, 1)),
                ..Default::default()
            },
        },
    );
    // 20: delete_line of the entire `disposable` N-shot line
    exec(
        state,
        Command::DeleteLine {
            line_id: disposable,
        },
    );

    let stack = state.undo_stack.lock().unwrap();
    assert_eq!(stack.len(), 20);
    assert!(
        stack
            .undo_entries()
            .all(|e| e.entry().preview.rows.is_empty()),
        "all 20 entries must be digest-backed (no recorded preview rows)"
    );
}

fn bench_20_mixed(shots: usize) {
    let (project, main, disposable) = build_survey(shots);
    let (_dir, path, state) = open_project(&project);
    populate_20_eligible(&state, main, disposable);

    let persisted_bytes = state.undo_stack.lock().unwrap().bytes();
    crate::models::survey::changeset::reset_digest_call_count();
    crate::core::undo::history_item::reset_preview_compute_count();
    let (first_items, first_us) = time_us(|| state.get_undo_stack());
    assert_eq!(first_items.len(), 20);
    let first_digests = crate::models::survey::changeset::digest_call_count();
    let first_computes = crate::core::undo::history_item::preview_compute_count();
    let cache_bytes = state.undo_stack.lock().unwrap().cached_preview_bytes();

    crate::models::survey::changeset::reset_digest_call_count();
    crate::core::undo::history_item::reset_preview_compute_count();
    let (_, two_more_us) = time_us(|| {
        let a = state.get_undo_stack();
        let b = state.get_undo_stack();
        (a.len(), b.len())
    });
    let repeat_digests = crate::models::survey::changeset::digest_call_count();
    let repeat_computes = crate::core::undo::history_item::preview_compute_count();

    let warm_samples: Vec<f64> = (0..25)
        .map(|_| time_us(|| state.get_undo_stack()).1)
        .collect();
    let warm_med_us = median_us(warm_samples);

    crate::models::survey::changeset::reset_digest_call_count();
    crate::core::undo::history_item::reset_preview_compute_count();
    let (undo_res, undo_20_us) = time_us(|| state.undo_to(19));
    assert!(undo_res.success, "{:?}", undo_res.error);
    let step_digests = crate::models::survey::changeset::digest_call_count();

    let (redo_items, redo_list_us) = time_us(|| state.get_redo_stack());
    assert_eq!(redo_items.len(), 20);
    let redo_list_computes = crate::core::undo::history_item::preview_compute_count();

    let (redo_res, redo_20_us) = time_us(|| state.redo_to(19));
    assert!(redo_res.success, "{:?}", redo_res.error);

    // Measure isolated reversed-line scan across all 20 entries:
    // direct iterator vs full digest.
    let (direct_rev_us, digest_rev_us) = {
        let stack = state.undo_stack.lock().unwrap();
        let direct = median_us(
            (0..25)
                .map(|_| {
                    time_us(|| {
                        stack
                            .undo_entries()
                            .flat_map(|e| e.entry().changes.reversed_lines())
                            .count()
                    })
                    .1
                })
                .collect(),
        );
        let via_digest = median_us(
            (0..9)
                .map(|_| {
                    time_us(|| {
                        stack
                            .undo_entries()
                            .map(|e| e.entry().changes.digest().reversed_lines.len())
                            .sum::<usize>()
                    })
                    .1
                })
                .collect(),
        );
        (direct, via_digest)
    };

    exec(&state, Command::SaveProject { path: None });
    let reopened = AppState::new().unwrap();
    exec(&reopened, Command::OpenProject { path });
    let (reopen_first, reopen_first_us) = time_us(|| reopened.get_undo_stack());
    assert_eq!(reopen_first.len(), 20);
    let (_, reopen_two_more_us) = time_us(|| {
        let a = reopened.get_undo_stack();
        let b = reopened.get_undo_stack();
        (a.len(), b.len())
    });

    println!(
        "20-mixed ({shots:>6} shots) | 1st list: {:>9.1} us | +2 lists: {:>9.1} us | warm med: {:>8.1} us | undo_to(19): {:>9.1} us | redo list: {:>8.1} us | redo_to(19): {:>9.1} us | reopen 1st: {:>9.1} us | reopen +2: {:>9.1} us | rev direct/digest: {:>6.2}/{:>8.1} us | cache: {} B / {} B ({:.2}%) | digests(1st/rep/step)={}/{}/{} computes(1st/rep/redo)={}/{}/{}",
        first_us,
        two_more_us,
        warm_med_us,
        undo_20_us,
        redo_list_us,
        redo_20_us,
        reopen_first_us,
        reopen_two_more_us,
        direct_rev_us,
        digest_rev_us,
        cache_bytes,
        persisted_bytes,
        (cache_bytes as f64 / persisted_bytes.max(1) as f64) * 100.0,
        first_digests,
        repeat_digests,
        step_digests,
        first_computes,
        repeat_computes,
        redo_list_computes,
    );
}

fn bench_single_kind(shots: usize) {
    // 1. edit_shot_credit on all N shots
    {
        let (project, main, _side) = build_survey(shots);
        let (_dir, _path, state) = open_project(&project);
        exec(
            &state,
            Command::EditShotCredit {
                targets: CreditTargets::Line { line_id: main },
                edit: CreditEdit {
                    set_surveyors: Some(vec![Person::named("Alice").unwrap()]),
                    set_explorers: Some(vec![Person::named("Bob").unwrap()]),
                    set_date: Some(NaiveDate::from_ymd_opt(2026, 6, 15)),
                    ..Default::default()
                },
            },
        );
        let (_, cold_us) = time_us(|| state.get_undo_stack());
        let warm_us = median_us(
            (0..25)
                .map(|_| time_us(|| state.get_undo_stack()).1)
                .collect(),
        );
        let (r, undo_us) = time_us(|| state.undo());
        assert!(r.success);
        let (r, redo_us) = time_us(|| state.redo());
        assert!(r.success);
        println!(
            "  edit_shot_credit ({shots:>6}) | cold list: {:>9.1} us | warm med: {:>8.1} us | undo: {:>9.1} us | redo: {:>9.1} us",
            cold_us, warm_us, undo_us, redo_us
        );
    }

    // 2. delete_line of an N-shot line
    {
        let (project, _main, side) = build_survey(shots);
        let (_dir, _path, state) = open_project(&project);
        exec(&state, Command::DeleteLine { line_id: side });
        let (_, cold_us) = time_us(|| state.get_undo_stack());
        let warm_us = median_us(
            (0..25)
                .map(|_| time_us(|| state.get_undo_stack()).1)
                .collect(),
        );
        let (r, undo_us) = time_us(|| state.undo());
        assert!(r.success);
        let (r, redo_us) = time_us(|| state.redo());
        assert!(r.success);
        println!(
            "  delete_line      ({shots:>6}) | cold list: {:>9.1} us | warm med: {:>8.1} us | undo: {:>9.1} us | redo: {:>9.1} us",
            cold_us, warm_us, undo_us, redo_us
        );
    }

    // 3. 20x set_station_comment on an N-shot line
    {
        let (project, main, _side) = build_survey(shots);
        let (_dir, _path, state) = open_project(&project);
        for i in 0..20 {
            exec(
                &state,
                Command::SetStationComment {
                    station_ref: StationRef::new(main, (i * 5 + 1) as u32),
                    comment: Some(format!("Comment {i}")),
                },
            );
        }
        let (_, cold_us) = time_us(|| state.get_undo_stack());
        let warm_us = median_us(
            (0..25)
                .map(|_| time_us(|| state.get_undo_stack()).1)
                .collect(),
        );
        let (r, undo_us) = time_us(|| state.undo_to(19));
        assert!(r.success);
        println!(
            "  20x comment      ({shots:>6}) | cold list: {:>9.1} us | warm med: {:>8.1} us | undo20: {:>7.1} us",
            cold_us, warm_us, undo_us
        );
    }
}

#[test]
#[ignore = "release-build P8 benchmark; run explicitly with --release -- --ignored --nocapture"]
fn history_preview_bench() {
    println!("=== P8 History Preview & Stepping Benchmark ===");
    for &shots in &[500, 3_000, 12_000] {
        bench_20_mixed(shots);
    }
    println!("--- Single-kind large-line breakdown ---");
    for &shots in &[500, 3_000, 12_000] {
        bench_single_kind(shots);
    }
}
