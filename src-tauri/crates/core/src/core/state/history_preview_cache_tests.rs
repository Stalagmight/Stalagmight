//! Regression and invariant tests for cached history previews and direct
//! reversed-line iteration:
//! - repeated history listings cache bounded preview rows on immutable
//!   `UndoEntry` instances instead of recomputing previews;
//! - stepping through history (`undo`, `redo`, `undo_to`, `redo_to`) extracts
//!   reversed lines directly without constructing a full `Changeset::digest()`;
//! - cached previews carry across undo/redo stack moves, match before and
//!   after file reopen, retain bounded heap bytes even on hostile entries, and
//!   release memory on eviction/clear.

use std::path::PathBuf;

use chrono::NaiveDate;
use tempfile::TempDir;

use super::AppState;
use crate::core::undo::history_item::{preview_compute_count, reset_preview_compute_count};
use crate::core::{Command, ReversedLine, UndoHistoryItem};
use crate::models::survey::changeset::{
    capture, digest_call_count, reset_digest_call_count, HistoryRefs, RecordedPreview,
};
use crate::models::survey::{HistoryEntry, LineMeta, Project, StartAt};
use crate::models::{
    CreditEdit, CreditTargets, LineId, LineUpdates, Person, ShotData, ShotKind, ShotUpdates,
    StationRef,
};
use crate::persistence::stalx_v2::{self, Extras, Mode};

fn shot(i: usize) -> ShotData {
    let az = ((i * 19) % 360) as f64 + 0.5;
    ShotData {
        length: 4.0 + (i % 5) as f64 * 0.5,
        azimuth_in: az,
        azimuth_out: az,
        depth_in: 6.0 + i as f64 * 0.1,
        depth_out: 6.1 + i as f64 * 0.1,
        left: Some(1.0),
        right: Some(1.1),
        up: Some(0.8),
        down: Some(0.9),
        ..ShotData::default()
    }
}

fn named(name: &str) -> LineMeta {
    LineMeta {
        name: Some(name.to_string()),
        color: "#4ecdc4".to_string(),
        ..LineMeta::default()
    }
}

fn open_survey(shots: usize) -> (TempDir, PathBuf, AppState, LineId, LineId) {
    let mut p = Project::new("P8 Cache Test", None);
    let main = p
        .add_line(named("Main"), StartAt::New, (0..shots).map(shot).collect())
        .unwrap();
    let start = p.line(main).unwrap().start;
    p.set_placement(start, 0.0, 0.0).unwrap();

    let side = p
        .add_line(named("Side"), StartAt::New, (0..shots).map(shot).collect())
        .unwrap();
    let side_start = p.line(side).unwrap().start;
    p.set_placement(side_start, 200.0, 0.0).unwrap();

    let dir = TempDir::new().unwrap();
    let path = dir.path().join("p8-cache.stalx");
    std::fs::write(
        &path,
        stalx_v2::encode(&p, &Extras::default(), Mode::Normal).unwrap(),
    )
    .unwrap();
    let state = AppState::new().unwrap();
    let r = state.execute(Command::OpenProject { path: path.clone() });
    assert!(r.success, "{:?}", r.error);
    (dir, path, state, main, side)
}

fn exec(state: &AppState, cmd: Command) {
    let r = state.execute(cmd);
    assert!(r.success, "command failed: {:?}", r.error);
}

fn item_json_without_index(item: &UndoHistoryItem) -> serde_json::Value {
    let mut v = serde_json::to_value(item).unwrap();
    v.as_object_mut().unwrap().remove("index");
    v
}

#[test]
fn p8_repeated_lists_and_stepping_reuse_cached_previews_and_skip_digest() {
    let (_dir, path, state, main, side) = open_survey(40);
    let shot_ids: Vec<u32> = state
        .get_project_state()
        .unwrap()
        .line(main)
        .unwrap()
        .shots
        .iter()
        .map(|s| s.id)
        .collect();

    // Populate 20 eligible entries (none with pre-recorded preview rows),
    // covering every digest-backed command kind.
    for i in 0..5 {
        exec(
            &state,
            Command::SetStationComment {
                station_ref: StationRef::new(main, (i * 4 + 1) as u32),
                comment: Some(format!("Note {i}")),
            },
        );
    }
    for i in 0..5 {
        exec(
            &state,
            Command::UpdateShot {
                line_id: main,
                shot_id: shot_ids[i * 4 + 2],
                updates: ShotUpdates {
                    length: Some(8.5 + i as f64),
                    azimuth_in: Some(110.5 + i as f64),
                    left: Some(Some(2.0)),
                    right: Some(Some(2.5)),
                    up: Some(Some(1.5)),
                    down: Some(Some(1.75)),
                    ..Default::default()
                },
            },
        );
    }
    for i in 0..2 {
        exec(
            &state,
            Command::SetShotKind {
                line_id: main,
                shot_id: shot_ids[i * 4 + 3],
                kind: ShotKind::Reference,
            },
        );
    }
    for i in 0..2 {
        exec(
            &state,
            Command::CreateShot {
                line_id: main,
                shot: shot(500 + i),
                after_shot_id: Some(shot_ids[i * 4 + 4]),
                before_shot_id: None,
            },
        );
    }
    for i in 0..2 {
        exec(
            &state,
            Command::CreateLine {
                name: Some(format!("Extra {i}")),
                color: "#ff9900".to_string(),
                direction: None,
                surveyor: None,
                date: None,
                shots: vec![shot(1), shot(2)],
                cave_section_id: None,
                placement: None,
            },
        );
    }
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
    exec(
        &state,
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
    exec(
        &state,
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
    exec(&state, Command::DeleteLine { line_id: side });

    // Before first list: zero cached bytes and no entries cached yet.
    {
        let stack = state.undo_stack.lock().unwrap();
        assert_eq!(stack.len(), 20);
        assert_eq!(stack.cached_preview_bytes(), 0);
        assert!(stack.undo_entries().all(|e| !e.has_cached_preview()));
        assert!(stack
            .undo_entries()
            .all(|e| e.entry().preview.rows.is_empty()));
    }

    // 1st list: computes each of the 20 eligible previews once, with 0 full digests.
    reset_digest_call_count();
    reset_preview_compute_count();
    let list1 = state.get_undo_stack();
    assert_eq!(list1.len(), 20);
    assert_eq!(digest_call_count(), 0);
    assert_eq!(preview_compute_count(), 20);
    let cache_bytes = state.undo_stack.lock().unwrap().cached_preview_bytes();
    assert!(
        cache_bytes > 0,
        "cached previews should occupy nonzero bytes"
    );
    assert!(
        cache_bytes < 16 * 1024,
        "20 bounded previews must stay small, got {cache_bytes} bytes"
    );

    // 2nd and 3rd lists of the same 20 entries: 0 additional computations, 0 digests.
    reset_digest_call_count();
    reset_preview_compute_count();
    let list2 = state.get_undo_stack();
    let list3 = state.get_undo_stack();
    assert_eq!(digest_call_count(), 0);
    assert_eq!(preview_compute_count(), 0);
    assert_eq!(
        serde_json::to_value(&list2).unwrap(),
        serde_json::to_value(&list1).unwrap()
    );
    assert_eq!(
        serde_json::to_value(&list3).unwrap(),
        serde_json::to_value(&list1).unwrap()
    );

    // Step through all 20 entries: 0 digests, 0 preview computations.
    reset_digest_call_count();
    reset_preview_compute_count();
    for _ in 0..20 {
        let r = state.undo();
        assert!(r.success, "{:?}", r.error);
    }
    assert_eq!(digest_call_count(), 0);
    assert_eq!(preview_compute_count(), 0);
    let mut after_undo_proj = state.get_project_state().unwrap();
    after_undo_proj.modified_at = after_undo_proj.created_at;
    let state_after_all_undo =
        stalx_v2::encode(&after_undo_proj, &Extras::default(), Mode::Normal).unwrap();

    // Listing redo stack reuses the cached previews that moved with each UndoEntry.
    reset_digest_call_count();
    reset_preview_compute_count();
    let redo_list = state.get_redo_stack();
    assert_eq!(redo_list.len(), 20);
    assert_eq!(digest_call_count(), 0);
    assert_eq!(preview_compute_count(), 0);
    for (redo_idx, redo_item) in redo_list.iter().enumerate() {
        let undo_item = &list1[19 - redo_idx];
        assert_eq!(
            item_json_without_index(redo_item),
            item_json_without_index(undo_item),
            "redo item {redo_idx} must match its undo item"
        );
    }

    // Redo all 20 entries: 0 digests, 0 preview computations; listing undo stack hits cache.
    reset_digest_call_count();
    reset_preview_compute_count();
    let r = state.redo_to(19);
    assert!(r.success, "{:?}", r.error);
    let list_after_redo = state.get_undo_stack();
    assert_eq!(digest_call_count(), 0);
    assert_eq!(preview_compute_count(), 0);
    assert_eq!(
        serde_json::to_value(&list_after_redo).unwrap(),
        serde_json::to_value(&list1).unwrap()
    );

    // Save and reopen: compare order, truncated counts, descriptions, and undo results.
    exec(&state, Command::SaveProject { path: None });
    let reopened = AppState::new().unwrap();
    exec(&reopened, Command::OpenProject { path });
    assert_eq!(
        reopened.undo_stack.lock().unwrap().cached_preview_bytes(),
        0
    );

    reset_digest_call_count();
    reset_preview_compute_count();
    let reopened_list1 = reopened.get_undo_stack();
    assert_eq!(digest_call_count(), 0);
    assert_eq!(preview_compute_count(), 20);
    assert_eq!(
        serde_json::to_value(&reopened_list1).unwrap(),
        serde_json::to_value(&list1).unwrap(),
        "reopened history items (order, truncated counts, descriptions, previews) must match"
    );

    // Repeated lists on reopened state hit the cache with 0 additional computations.
    reset_preview_compute_count();
    let reopened_list2 = reopened.get_undo_stack();
    let reopened_list3 = reopened.get_undo_stack();
    assert_eq!(preview_compute_count(), 0);
    assert_eq!(
        serde_json::to_value(&reopened_list2).unwrap(),
        serde_json::to_value(&reopened_list1).unwrap()
    );
    assert_eq!(
        serde_json::to_value(&reopened_list3).unwrap(),
        serde_json::to_value(&reopened_list1).unwrap()
    );

    // Undo all 20 after reopen produces the exact same survey state.
    reset_digest_call_count();
    let r = reopened.undo_to(19);
    assert!(r.success, "{:?}", r.error);
    assert_eq!(digest_call_count(), 0);
    let mut reopened_undo_proj = reopened.get_project_state().unwrap();
    reopened_undo_proj.modified_at = reopened_undo_proj.created_at;
    let reopened_after_all_undo =
        stalx_v2::encode(&reopened_undo_proj, &Extras::default(), Mode::Normal).unwrap();
    assert_eq!(reopened_after_all_undo, state_after_all_undo);
}

#[test]
fn recorded_non_digest_and_empty_digest_entries_retain_zero_cache_bytes() {
    let (_dir, _path, state, main, side) = open_survey(5);

    // Recorded preview rows: MergeStations.
    exec(
        &state,
        Command::MergeStations {
            station_a: StationRef::new(side, 0),
            station_b: StationRef::new(main, 2),
            keep: None,
            renames: None,
        },
    );
    // Non-digest fallback kind: ReverseLine.
    exec(
        &state,
        Command::ReverseLine {
            line_id: main,
            swap_left_right: false,
        },
    );

    // Synthetic digest-backed kind (`set_shot_kind`) whose changeset has no Kind cell:
    // computes once, caches `None`, falls back to Action, retains 0 heap bytes.
    let project = state.get_project_state().unwrap();
    let empty_kind_entry = HistoryEntry {
        timestamp: chrono::Utc::now(),
        kind: "set_shot_kind".to_string(),
        label: "Set shot kind fallback".to_string(),
        label_parts: Vec::new(),
        refs: HistoryRefs::default(),
        preview: RecordedPreview::default(),
        changes: capture(&project, &project),
    };
    state
        .undo_stack
        .lock()
        .unwrap()
        .record(empty_kind_entry)
        .unwrap();

    reset_digest_call_count();
    reset_preview_compute_count();
    let first = state.get_undo_stack();
    assert_eq!(first.len(), 3);
    assert_eq!(digest_call_count(), 0);
    assert_eq!(
        preview_compute_count(),
        1,
        "only the empty set_shot_kind ran digest_preview"
    );
    assert_eq!(
        first[0].preview_data.as_ref().unwrap().changes[0].field,
        "Action"
    );
    assert_eq!(
        state.undo_stack.lock().unwrap().cached_preview_bytes(),
        0,
        "recorded, non-digest, and empty-digest entries must retain 0 cache bytes"
    );

    // Second list must NOT recompute the empty-digest entry.
    reset_preview_compute_count();
    let second = state.get_undo_stack();
    assert_eq!(preview_compute_count(), 0);
    assert_eq!(
        serde_json::to_value(&second).unwrap(),
        serde_json::to_value(&first).unwrap()
    );
}

#[test]
fn reversed_lines_reported_without_digest_on_undo_redo_and_jumps() {
    let (_dir, _path, state, main, side) = open_survey(10);
    exec(
        &state,
        Command::ReverseLine {
            line_id: main,
            swap_left_right: false,
        },
    );
    exec(
        &state,
        Command::SetStationComment {
            station_ref: StationRef::new(main, 1),
            comment: Some("between reverses".to_string()),
        },
    );
    exec(
        &state,
        Command::Batch {
            commands: vec![
                Command::ReverseLine {
                    line_id: side,
                    swap_left_right: true,
                },
                Command::ReverseLine {
                    line_id: main,
                    swap_left_right: false,
                },
            ],
            label: None,
        },
    );

    reset_digest_call_count();
    let u1 = state.undo();
    assert!(u1.success);
    assert_eq!(
        u1.reversed_lines,
        Some(vec![
            ReversedLine {
                line_id: main,
                shot_count: 10
            },
            ReversedLine {
                line_id: side,
                shot_count: 10
            },
        ])
    );
    assert_eq!(digest_call_count(), 0);

    let r1 = state.redo();
    assert!(r1.success);
    assert_eq!(r1.reversed_lines, u1.reversed_lines);
    assert_eq!(digest_call_count(), 0);

    let u_all = state.undo_to(2);
    assert!(u_all.success);
    assert_eq!(
        u_all.reversed_lines,
        Some(vec![
            ReversedLine {
                line_id: main,
                shot_count: 10
            },
            ReversedLine {
                line_id: side,
                shot_count: 10
            },
            ReversedLine {
                line_id: main,
                shot_count: 10
            },
        ])
    );
    assert_eq!(digest_call_count(), 0);

    let r_all = state.redo_to(2);
    assert!(r_all.success);
    assert_eq!(
        r_all.reversed_lines,
        Some(vec![
            ReversedLine {
                line_id: main,
                shot_count: 10
            },
            ReversedLine {
                line_id: main,
                shot_count: 10
            },
            ReversedLine {
                line_id: side,
                shot_count: 10
            },
        ])
    );
    assert_eq!(digest_call_count(), 0);
}

#[test]
fn eviction_and_clear_drop_cached_preview_bytes_and_persisted_bytes_stay_invariant() {
    let (_dir, _path, state, main, _side) = open_survey(15);
    for i in 0..10 {
        exec(
            &state,
            Command::SetStationComment {
                station_ref: StationRef::new(main, (i + 1) as u32),
                comment: Some(format!("Evict note {i}")),
            },
        );
    }

    let persisted_before = state.undo_stack.lock().unwrap().bytes();
    let rev_before = state.current_revision();
    let items = state.get_undo_stack();
    assert_eq!(items.len(), 10);
    let persisted_after = state.undo_stack.lock().unwrap().bytes();
    assert_eq!(
        persisted_after, persisted_before,
        "preview caching must never change persisted entry byte count"
    );
    assert_eq!(
        state.current_revision(),
        rev_before,
        "listing history must not bump project revision"
    );

    let bytes_10 = state.undo_stack.lock().unwrap().cached_preview_bytes();
    assert!(bytes_10 > 0);

    state.undo_stack.lock().unwrap().set_history_limit(3);
    let bytes_3 = state.undo_stack.lock().unwrap().cached_preview_bytes();
    assert!(bytes_3 > 0 && bytes_3 < bytes_10);

    state.undo_stack.lock().unwrap().clear();
    assert_eq!(state.undo_stack.lock().unwrap().cached_preview_bytes(), 0);
}

#[test]
fn add_project_file_fallback_preview_caches_totals_without_digest() {
    let (_dir, _path, state, _main, _side) = open_survey(10);
    let before = state.get_project_state().unwrap();
    let mut after = before.clone();
    after
        .add_line(
            named("Imported A"),
            StartAt::New,
            (0..15).map(shot).collect(),
        )
        .unwrap();
    after
        .add_line(
            named("Imported B"),
            StartAt::New,
            (0..25).map(shot).collect(),
        )
        .unwrap();

    // An `add_project_file` entry without recorded preview rows reads its
    // line/shot counts from the changeset and caches them once.
    let entry = HistoryEntry {
        timestamp: chrono::Utc::now(),
        kind: "add_project_file".to_string(),
        label: "Add 'cave.stalx' to project".to_string(),
        label_parts: Vec::new(),
        refs: HistoryRefs::default(),
        preview: RecordedPreview::default(),
        changes: capture(&before, &after),
    };
    state.undo_stack.lock().unwrap().record(entry).unwrap();

    reset_digest_call_count();
    reset_preview_compute_count();
    let first = state.get_undo_stack();
    assert_eq!(digest_call_count(), 0);
    assert_eq!(preview_compute_count(), 1);
    let preview = first[0].preview_data.as_ref().unwrap();
    assert_eq!(preview.additional_changes, 0);
    assert_eq!(preview.changes.len(), 2);
    assert_eq!(preview.changes[0].field, "Lines added");
    assert_eq!(preview.changes[0].new_value, "2");
    assert_eq!(preview.changes[1].field, "Shots added");
    assert_eq!(preview.changes[1].new_value, "40");

    // Second list hits the cache with 0 recomputations.
    reset_preview_compute_count();
    let second = state.get_undo_stack();
    assert_eq!(preview_compute_count(), 0);
    assert_eq!(
        serde_json::to_value(&second).unwrap(),
        serde_json::to_value(&first).unwrap()
    );
}

#[test]
fn hostile_oversized_repeat_comment_keeps_cached_preview_bytes_strictly_bounded() {
    use crate::core::undo::UndoEntry;
    use crate::models::survey::changeset::EntryLimits;
    use crate::persistence::stalx_v2::RawJson;

    // A crafted persisted `update_shot` entry with a 512 KiB string repeated
    // across 5 shots on both sides would amplify 10x (~5 MiB) in the preview
    // cache if derived preview values were not truncated before caching.
    let huge = "X".repeat(512 * 1024);
    let json = format!(
        r#"{{"v":2,"t":"2026-06-15T00:00:00Z","k":"update_shot","label":"Update shot","ops":{{"lines":[{{"id":0,"before":{{"n":5,"h":1,"s":[[0,0,5,0,null,{{"c":[[0,5,"{huge}"]]}}]]}},"after":{{"n":5,"h":2,"s":[[0,0,5,0,null,{{"c":[[0,5,"{huge}Y"]]}}]]}}}}]}}}}"#
    );
    let raw = RawJson::parse(&json).unwrap();
    let entry = UndoEntry::decode(&raw, &EntryLimits::default()).unwrap();
    assert_eq!(entry.cached_preview_bytes(), 0);

    let item = entry.history_item(0);
    let preview = item.preview_data.as_ref().unwrap();
    assert_eq!(preview.changes.len(), 5);
    assert!(
        preview.changes[0].old_value.ends_with('\u{2026}'),
        "oversized old value must be truncated"
    );
    assert!(
        preview.changes[0].new_value.ends_with('\u{2026}'),
        "oversized new value must be truncated"
    );
    let retained = entry.cached_preview_bytes();
    assert!(
        retained > 0 && retained < 8 * 1024,
        "cached preview must stay strictly bounded, got {retained} bytes"
    );
}
