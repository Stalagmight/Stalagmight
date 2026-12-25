//! Regression tests for undo byte ceilings, direct history encoding,
//! borrowed read-only previews, placement suggestions, and streaming file opens.

use chrono::Utc;
use tempfile::TempDir;

use super::legacy_fixture_kit::{old, write_legacy_file, Legacy};
use super::AppState;
use crate::core::undo::{
    DepthLimit, UndoEntry, UndoStack, LOCAL_UNDO_BYTE_BUDGET_BYTES, UNDO_BYTE_BUDGET_BYTES,
};
use crate::models::placement_suggest::ImportLineForSuggestion;
use crate::models::survey::changeset::{
    capture, encode_entry, testkit, EntryLimits, HistoryEntry, HistoryRefs, RecordedPreview,
};
use crate::models::survey::{LineMeta, Project, StartAt};
use crate::models::{LineRelationships, ShotUpdates};
use crate::persistence::stalx_v2::{encode, Extras, Fingerprint, Mode, RawJson};
use crate::test_helpers::with_isolated_config;

fn make_entry(label_pad: usize, tag: &str) -> HistoryEntry {
    let mut before = Project::new("P", None);
    let line_id = before
        .create_line(
            LineMeta {
                name: Some("Main".to_string()),
                color: "#ff0000".to_string(),
                ..LineMeta::default()
            },
            StartAt::New,
            vec![testkit::gate_shot(0, 0)],
            None,
        )
        .unwrap()
        .value;
    let shot_id = before.line(line_id).unwrap().shots[0].id;
    let mut after = before.clone();
    after
        .update_shot(
            line_id,
            shot_id,
            &ShotUpdates {
                comment: Some(Some(format!("{tag}:{}", "x".repeat(label_pad)))),
                ..ShotUpdates::default()
            },
        )
        .unwrap();
    HistoryEntry {
        timestamp: Utc::now(),
        kind: "update_shot".to_string(),
        label: format!("Edit {tag}"),
        label_parts: Vec::new(),
        refs: HistoryRefs::default(),
        preview: RecordedPreview::default(),
        changes: capture(&before, &after),
    }
}

#[test]
fn local_count_limit_defaults_to_32_mib_and_keeps_small_entries() {
    let mut stack = UndoStack::new_with_limit(100);
    assert_eq!(stack.depth_limit(), DepthLimit::Count(100));
    assert_eq!(stack.count_byte_budget(), LOCAL_UNDO_BYTE_BUDGET_BYTES);
    assert_eq!(LOCAL_UNDO_BYTE_BUDGET_BYTES, 32 * 1024 * 1024);

    for i in 0..100 {
        stack.record(make_entry(32, &format!("s{i}"))).unwrap();
    }
    assert_eq!(stack.len(), 100);
    assert!(stack.bytes() < LOCAL_UNDO_BYTE_BUDGET_BYTES);
}

#[test]
fn local_count_limit_evicts_oldest_past_byte_budget_but_keeps_newest_undo_and_redo() {
    let mut stack = UndoStack::new_with_limit(100);
    // Use a small custom ceiling in unit tests so we exercise the exact
    // eviction rules without allocating 32+ MiB in every test run.
    let one = UndoEntry::new(make_entry(2_000, "e0")).unwrap();
    let entry_bytes = one.bytes();
    assert!(entry_bytes > 2_000);

    // Budget fits 3 entries comfortably, not 4.
    let budget = entry_bytes * 3 + 128;
    stack.set_count_byte_budget(budget);

    for i in 0..10 {
        stack.record(make_entry(2_000, &format!("e{i}"))).unwrap();
    }
    assert_eq!(stack.len(), 3, "count=100 must still cap by byte budget");
    assert!(stack.bytes() <= budget);
    let labels: Vec<&str> = stack
        .undo_entries()
        .map(|e| e.entry().label.as_str())
        .collect();
    assert_eq!(labels, vec!["Edit e9", "Edit e8", "Edit e7"]);

    // Promise: a SINGLE entry larger than the budget MUST remain undoable.
    let huge_budget = entry_bytes / 2;
    stack.set_count_byte_budget(huge_budget);
    assert_eq!(
        stack.len(),
        1,
        "newest undo entry must survive even when larger than byte budget"
    );
    assert_eq!(stack.peek_undo().unwrap().entry().label, "Edit e9");

    // Moving that oversized entry to redo keeps it redoable too.
    let popped = stack.pop_undo().unwrap();
    stack.push_redo(popped);
    assert_eq!(stack.len(), 0);
    assert_eq!(stack.redo_len(), 1);
    assert!(stack.can_redo());

    // Pushing a new oversized undo entry while an oversized redo entry exists
    // keeps BOTH the newest undo and the newest redo (neither stack drops its
    // last remaining entry).
    stack.push_undo(UndoEntry::new(make_entry(2_000, "new_undo")).unwrap());
    assert_eq!(stack.len(), 1);
    assert_eq!(stack.redo_len(), 1);

    // Adding a second undo entry evicts the older undo entry while keeping the
    // newest operation undoable.
    stack.push_undo(UndoEntry::new(make_entry(2_000, "newest")).unwrap());
    assert_eq!(stack.len(), 1);
    assert_eq!(stack.peek_undo().unwrap().entry().label, "Edit newest");

    // Explicit history_limit == 0 still drops everything.
    stack.set_history_limit(0);
    assert_eq!(stack.len(), 0);
    assert_eq!(stack.redo_len(), 0);
}

#[test]
fn local_byte_ceiling_applies_on_load_persisted_and_mode_switch() {
    let mut stack = UndoStack::new_with_limit(50);
    let sample = UndoEntry::new(make_entry(1_500, "x")).unwrap();
    let entry_bytes = sample.bytes();
    let budget = entry_bytes * 2 + 128;
    stack.set_count_byte_budget(budget);

    // Build a persisted History with 6 undo entries and 3 redo entries.
    let history = crate::persistence::stalx_v2::History {
        undo: (0..6)
            .map(|i| {
                UndoEntry::new(make_entry(1_500, &format!("u{i}")))
                    .unwrap()
                    .raw()
                    .clone()
            })
            .collect(),
        redo: (0..3)
            .map(|i| {
                UndoEntry::new(make_entry(1_500, &format!("r{i}")))
                    .unwrap()
                    .raw()
                    .clone()
            })
            .collect(),
    };
    stack
        .load_persisted(&history, &EntryLimits::default())
        .unwrap();
    assert!(
        stack.bytes() <= budget,
        "load_persisted must enforce local byte ceiling"
    );
    // Undo oldest evicted first, then furthest redo; newest of each survives.
    assert_eq!(stack.len(), 1);
    assert_eq!(stack.redo_len(), 1);
    assert_eq!(stack.peek_undo().unwrap().entry().label, "Edit u5");
    assert_eq!(stack.peek_redo().unwrap().entry().label, "Edit r2");

    // Switching from Full-mode Bytes(4 MiB) back to Count enforces count_byte_budget.
    stack.set_byte_budget(UNDO_BYTE_BUDGET_BYTES);
    for i in 0..5 {
        stack.record(make_entry(1_500, &format!("f{i}"))).unwrap();
    }
    assert_eq!(stack.len(), 6);
    stack.use_count_limit();
    assert_eq!(stack.len(), 2);
    assert!(stack.bytes() <= budget);
}

#[test]
fn undo_entry_new_matches_raw_json_parse_and_persisted_window_shares_buffers() {
    let mut stack = UndoStack::new_with_limit(10);
    let entry = make_entry(512, "shared");
    let expected = RawJson::parse(&encode_entry(&entry).unwrap()).unwrap();
    let built = UndoEntry::new(entry.clone()).unwrap();
    assert_eq!(built.raw().as_str(), expected.as_str());

    stack.record(entry).unwrap();
    let persisted = stack.persisted_window(None);
    assert_eq!(persisted.undo.len(), 1);
    let in_stack = stack.peek_undo().unwrap().raw().as_str().as_ptr();
    let in_snapshot = persisted.undo[0].as_str().as_ptr();
    assert!(
        std::ptr::eq(in_stack, in_snapshot),
        "persisted_window must share RawJson buffers without copying"
    );
}

#[test]
fn line_relationships_with_matches_naive_reference_on_branching_survey() {
    let gate = testkit::gate_survey(30, None);
    let project = &gate.project;
    let raw = project.raw_positions();
    let aligned = project.closure_alignment(&raw);
    let all_merges = project.station_merges_wire();
    let all_closures = project.loop_closures_wire(&raw, &aligned);
    let topology = project.topology();

    for line in project.lines() {
        let id = line.id;
        let only_here = |station| {
            let lines = topology.lines_of(station);
            lines.len() == 1 && lines.first() == Some(&id)
        };
        let expected = LineRelationships {
            merges: all_merges
                .iter()
                .filter(|m| m.station_a.line_id == id || m.station_b.line_id == id)
                .cloned()
                .collect(),
            closures: all_closures
                .iter()
                .filter(|wire| {
                    project
                        .closures
                        .iter()
                        .find(|c| c.id == wire.id)
                        .is_some_and(|c| only_here(c.a) || only_here(c.b))
                })
                .cloned()
                .collect(),
            has_line_offset: project
                .placements
                .iter()
                .any(|p| only_here(p.station) && (p.x != 0.0 || p.y != 0.0)),
            station_offset_count: line.hand_moves.len(),
            zero_datum_count: project
                .datums
                .iter()
                .filter(|d| only_here(d.station))
                .count(),
        };
        let actual = project.line_relationships_with(id, &raw);
        assert_eq!(actual.merges.len(), expected.merges.len());
        for (a, e) in actual.merges.iter().zip(&expected.merges) {
            assert_eq!(a.station_a, e.station_a);
            assert_eq!(a.station_b, e.station_b);
        }
        assert_eq!(actual.closures.len(), expected.closures.len());
        for (a, e) in actual.closures.iter().zip(&expected.closures) {
            assert_eq!(a.id, e.id);
            assert_eq!(a.station_a, e.station_a);
            assert_eq!(a.station_b, e.station_b);
            assert_eq!(a.is_aligned, e.is_aligned);
        }
        assert_eq!(actual.has_line_offset, expected.has_line_offset);
        assert_eq!(actual.station_offset_count, expected.station_offset_count);
        assert_eq!(actual.zero_datum_count, expected.zero_datum_count);
    }
}

#[test]
fn app_state_borrowed_previews_and_has_open_project_work_open_and_closed() {
    with_isolated_config(|| {
        let state = AppState::new().unwrap();
        assert!(!state.has_open_project());
        assert_eq!(
            state.get_line_relationships(1).unwrap_err(),
            "No project open"
        );
        assert_eq!(
            state.preview_delete_shot(1, 1).unwrap_err(),
            "No project open"
        );
        assert_eq!(
            state.preview_delete_shot_range(1, 1, 2).unwrap_err(),
            "No project open"
        );

        let gate = testkit::gate_survey(8, None);
        let first_line = gate.project.lines()[0].id;
        let first_shot = gate.project.lines()[0].shots[0].id;
        let mid_shot = gate.project.lines()[0].shots[10].id;
        let mid_end = gate.project.lines()[0].shots[15].id;
        let last_shot = gate.project.lines()[0].shots.last().unwrap().id;
        let expected_rel = gate.project.line_relationships(first_line);
        let expected_shot = {
            let p = gate
                .project
                .preview_delete_shot(first_line, mid_shot)
                .unwrap();
            gate.project.delete_shot_impact(&p)
        };
        let expected_range = {
            let p = gate
                .project
                .preview_delete_shot_range(first_line, mid_shot, mid_end)
                .unwrap();
            gate.project.delete_range_impact(&p)
        };
        let expected_whole = {
            let p = gate
                .project
                .preview_delete_shot_range(first_line, first_shot, last_shot)
                .unwrap();
            gate.project.delete_range_impact(&p)
        };

        state.set_project_for_tests(gate.project);
        let rev_before = state.current_revision();
        assert!(state.has_open_project());

        let rel = state.get_line_relationships(first_line).unwrap();
        assert_eq!(rel.merges.len(), expected_rel.merges.len());
        assert_eq!(rel.closures.len(), expected_rel.closures.len());
        assert_eq!(rel.zero_datum_count, expected_rel.zero_datum_count);

        let shot_impact = state.preview_delete_shot(first_line, mid_shot).unwrap();
        assert_eq!(shot_impact.removed_station, expected_shot.removed_station);
        assert_eq!(shot_impact.shift_blocked, expected_shot.shift_blocked);
        assert_eq!(
            shot_impact.removed_merges.len(),
            expected_shot.removed_merges.len()
        );

        let range_impact = state
            .preview_delete_shot_range(first_line, mid_shot, mid_end)
            .unwrap();
        assert_eq!(range_impact.kind, expected_range.kind);
        assert_eq!(
            range_impact.removed_stations,
            expected_range.removed_stations
        );

        let whole_impact = state
            .preview_delete_shot_range(first_line, first_shot, last_shot)
            .unwrap();
        assert_eq!(whole_impact.kind, expected_whole.kind);
        assert_eq!(
            whole_impact.removed_stations,
            expected_whole.removed_stations
        );

        // Placement suggestions against the open project must find the exact
        // overlapping shots on `first_line` without cloning the full project.
        let matching_shots: Vec<_> = state
            .get_project_state()
            .unwrap()
            .line(first_line)
            .unwrap()
            .shots
            .iter()
            .take(5)
            .map(crate::models::survey::Shot::to_shot_data)
            .collect();
        let all_suggestions = state.suggest_all_import_placements(vec![ImportLineForSuggestion {
            index: 0,
            name: "Imported".to_string(),
            shots: matching_shots.clone(),
            azimuth_reference: None,
        }]);
        assert!(
            all_suggestions
                .iter()
                .any(|s| s.existing_line_id.is_some() && s.matched_shots >= 5),
            "suggest_all_import_placements must match an existing line in the open project: {all_suggestions:?}"
        );

        assert_eq!(
            state.current_revision(),
            rev_before,
            "read-only previews must not mutate the open project"
        );
    });
}

#[test]
fn suggest_orphan_placements_and_closed_import_matching_return_expected_matches() {
    with_isolated_config(|| {
        let state = AppState::new().unwrap();
        let leaf_shots: Vec<_> = (0..5).map(|i| testkit::gate_shot(0, i)).collect();

        // Closed project: import-to-import matching still finds identical lines.
        let closed_matches = state.suggest_all_import_placements(vec![
            ImportLineForSuggestion {
                index: 0,
                name: "Imp A".to_string(),
                shots: leaf_shots.clone(),
                azimuth_reference: None,
            },
            ImportLineForSuggestion {
                index: 1,
                name: "Imp B".to_string(),
                shots: leaf_shots.clone(),
                azimuth_reference: None,
            },
        ]);
        assert!(
            !closed_matches.is_empty(),
            "closed-project import-to-import matching must find overlapping import lines"
        );

        // Open project with one datum-anchored line and one unanchored orphan
        // piece whose 5-shot leaf matches the anchored line.
        let mut project = Project::new("Orphan Match", None);
        let anchored_id = project
            .create_line(
                LineMeta {
                    name: Some("Anchored".to_string()),
                    color: "#ff0000".to_string(),
                    ..LineMeta::default()
                },
                StartAt::New,
                leaf_shots.clone(),
                None,
            )
            .unwrap()
            .value;
        let start_station = project.line(anchored_id).unwrap().start;
        project
            .set_datum(start_station, None, testkit::gps(20.0, -87.0), None)
            .unwrap();
        let orphan_shots: Vec<_> = leaf_shots
            .into_iter()
            .map(|mut s| {
                s.uuid = None;
                s
            })
            .collect();
        let orphan_id = project
            .create_line(
                LineMeta {
                    name: Some("Orphan".to_string()),
                    color: "#00ff00".to_string(),
                    ..LineMeta::default()
                },
                StartAt::New,
                orphan_shots,
                Some([100.0, 100.0]),
            )
            .unwrap()
            .value;

        state.set_project_for_tests(project);
        let orphan_matches = state.suggest_orphan_placements(&[orphan_id]).unwrap();
        assert!(
            orphan_matches
                .iter()
                .any(|m| m.orphan_line_id == orphan_id && m.target_line_id == anchored_id),
            "suggest_orphan_placements must match orphan {orphan_id} against anchored {anchored_id}: {orphan_matches:?}"
        );
    });
}

#[test]
fn read_project_file_streams_legacy_and_v2_and_checks_still_on_disk() {
    with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let state = AppState::new().unwrap();

        // 1. Real legacy SQLite .stalx opened via streaming sniff + fingerprint
        let mut legacy = Legacy::new("Legacy P9".to_string(), None);
        legacy.add_line(old::LineData {
            name: Some("Main".to_string()),
            surveyor: None,
            date: None,
            color: "#ff0000".to_string(),
            direction: None,
            quality: 1.0,
            shots: vec![
                old::ShotData {
                    azimuth_in: 90.0,
                    azimuth_out: 90.0,
                    length: 10.0,
                    depth_in: 5.0,
                    depth_out: 6.0,
                    ..old::ShotData::default()
                },
                old::ShotData {
                    azimuth_in: 95.0,
                    azimuth_out: 95.0,
                    length: 8.0,
                    depth_in: 6.0,
                    depth_out: 7.0,
                    ..old::ShotData::default()
                },
            ],
        });
        let legacy_path = dir.path().join("legacy.stalx");
        write_legacy_file(&legacy_path, &legacy);

        let opened_legacy = state.read_project_file(&legacy_path).unwrap();
        assert_eq!(opened_legacy.project.name, "Legacy P9");
        let expected_fp = Fingerprint::hash_file(&legacy_path, 64 * 1024 * 1024).unwrap();
        assert!(opened_legacy
            .file
            .fingerprint
            .as_ref()
            .unwrap()
            .same_content(&expected_fp));
        assert!(opened_legacy.still_on_disk());
        // Mutating the file on disk makes still_on_disk() return false.
        let mut bytes = std::fs::read(&legacy_path).unwrap();
        bytes.push(0);
        std::fs::write(&legacy_path, &bytes).unwrap();
        assert!(!opened_legacy.still_on_disk());

        // 2. V2 .stalx opened via open_sniffed
        let v2_path = dir.path().join("v2.stalx");
        let v2_project = Project::new("V2 P9", None);
        let v2_bytes = encode(&v2_project, &Extras::default(), Mode::Normal).unwrap();
        std::fs::write(&v2_path, &v2_bytes).unwrap();
        let opened_v2 = state.read_project_file(&v2_path).unwrap();
        assert_eq!(opened_v2.project.name, "V2 P9");
        assert!(opened_v2.still_on_disk());

        // 3. Unknown file rejected immediately without full-file read
        let unknown_path = dir.path().join("not_a_project.stalx");
        std::fs::write(&unknown_path, b"not a stalagmight file at all").unwrap();
        let err = state.read_project_file(&unknown_path).err().unwrap();
        assert_eq!(err.code, "CORRUPT");
    });
}
