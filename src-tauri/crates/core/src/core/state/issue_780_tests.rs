//! Topology edits (Merge Stations, Unmerge, Remove Zero Datum, Delete Line,
//! Delete Shot & Split) must remove any loop closure they newly leave spanning
//! a single shot, inside the same undo unit, and report each one as a
//! `CLOSURE_REMOVED_ACROSS_ONE_SHOT` warning named by its pre-edit stations.
//!
//! All data is synthetic: projects built in memory, no fixture read or written.

use super::topology_kit::{
    add_datum, assert_undo_redo_exact, close, empty, gps, hold, line_at, line_from, open, project,
    shot, slot, snapshot, st,
};
use super::AppState;
use crate::core::{Command, CommandResult, WarningSeverity};
use crate::models::survey::{ClosureId, ClosureStrategy, Project};
use crate::models::{
    Coordinates, LineId, StationRef, StationRename, CLOSURE_ACROSS_ONE_SHOT,
    CLOSURE_REMOVED_ACROSS_ONE_SHOT, CLOSURE_REMOVED_MERGED_ENDS,
};

fn across_messages(result: &CommandResult) -> Vec<String> {
    result
        .warnings
        .iter()
        .filter(|w| w.code == CLOSURE_REMOVED_ACROSS_ONE_SHOT)
        .map(|w| {
            assert_eq!(w.severity, WarningSeverity::Warning);
            w.message.clone()
        })
        .collect()
}

fn merged_ends_messages(result: &CommandResult) -> Vec<String> {
    result
        .warnings
        .iter()
        .filter(|w| w.code == CLOSURE_REMOVED_MERGED_ENDS)
        .map(|w| {
            assert_eq!(w.severity, WarningSeverity::Warning);
            w.message.clone()
        })
        .collect()
}

fn merge_cmd(state: &AppState, a: StationRef, b: StationRef, batched: bool) -> CommandResult {
    let cmd = Command::MergeStations {
        station_a: a,
        station_b: b,
        keep: None,
        renames: None,
    };
    state.execute(if batched {
        Command::Batch {
            commands: vec![cmd],
            label: None,
        }
    } else {
        cmd
    })
}

/// Two separately placed lines A and B with loop closures `B:1 - A:0` and
/// `B:2 - A:3`. Merging `B:0` with `A:0` (plain or batched) removes `B:1 - A:0`
/// (which would span shot `B:0-B:1`), keeps `B:2 - A:3`, reports the removal
/// with pre-edit names and prose parts, lets the Computed View solve cleanly,
/// and restores everything in one Undo.
#[test]
fn merge_stations_removes_and_reports_a_closure_it_leaves_across_one_shot() {
    for batched in [false, true] {
        let what = format!("batched={batched}");
        let mut p = empty("780-merge");
        let a = line_at(
            &mut p,
            "Line A",
            [0.0, 0.0],
            vec![shot(90.0, 10.0), shot(90.0, 10.0), shot(90.0, 10.0)],
        );
        let b = line_at(
            &mut p,
            "Line B",
            [0.0, 12.0],
            vec![shot(35.0, 12.0), shot(105.0, 16.0)],
        );
        let (a0, b0) = (st(&p, a, 0), st(&p, b, 0));
        add_datum(&mut p, a0, gps(20.5, -87.4));
        hold(&mut p, b0, gps(20.5001, -87.4));
        let across = close(&mut p, slot(b, 1), slot(a, 0), ClosureStrategy::Batch);
        let kept = close(&mut p, slot(b, 2), slot(a, 3), ClosureStrategy::Batch);

        let opened = open(&p);
        let state = &opened.state;
        let before = snapshot(state);

        let result = merge_cmd(state, slot(b, 0), slot(a, 0), batched);
        assert!(result.success, "{what}: {:?}", result.error);
        assert_eq!(
            across_messages(&result),
            ["Removed loop closure Line B / 1 to Line A / 0: the merge left its two stations at \
              the two ends of one shot."],
            "{what}"
        );
        let warn = result
            .warnings
            .iter()
            .find(|w| w.code == CLOSURE_REMOVED_ACROSS_ONE_SHOT)
            .unwrap();
        assert!(
            warn.parts.is_some(),
            "{what}: removed closure toast carries prose parts"
        );

        let after_project = project(state);
        assert!(after_project.validate().is_empty(), "{what}");
        let remaining: Vec<ClosureId> = after_project.closures.iter().map(|c| c.id).collect();
        assert_eq!(remaining, [kept], "{what}: {across} removed, {kept} kept");
        assert!(
            after_project.closures_across_one_shot().is_empty(),
            "{what}"
        );
        let warnings = state.compute_project_warnings(&after_project);
        assert!(
            warnings.iter().all(|w| w.code != CLOSURE_ACROSS_ONE_SHOT),
            "{what}: {warnings:?}"
        );
        state.get_adjusted_stations().unwrap();
        let report = state.get_adjustment_report().unwrap();
        assert!(
            report.skipped_closures.is_empty() && report.failures.is_empty(),
            "{what}: {report:?}"
        );

        let after = snapshot(state);
        assert_undo_redo_exact(state, &before, &after, &what);
    }
}

/// A single merge can fold one closure's ends into one station AND leave
/// another closure across one shot: both are removed, both are reported, and
/// one Undo restores both.
#[test]
fn merge_stations_removes_both_merged_ends_and_across_one_shot_closures() {
    let mut p = empty("780-both");
    let a = line_at(
        &mut p,
        "Line A",
        [0.0, 0.0],
        vec![shot(90.0, 10.0), shot(90.0, 10.0)],
    );
    let b = line_at(
        &mut p,
        "Line B",
        [0.0, 15.0],
        vec![shot(45.0, 10.0), shot(110.0, 10.0)],
    );
    let (a0, b0) = (st(&p, a, 0), st(&p, b, 0));
    add_datum(&mut p, a0, gps(20.5, -87.4));
    hold(&mut p, b0, gps(20.5001, -87.4));
    // Unaligned Move closure between B:0 and A:0 is not in solve knots, so
    // Batch closure B:1 - A:0 is allowed at creation.
    close(&mut p, slot(b, 0), slot(a, 0), ClosureStrategy::Move);
    close(&mut p, slot(b, 1), slot(a, 0), ClosureStrategy::Batch);

    let opened = open(&p);
    let state = &opened.state;
    let before = snapshot(state);

    let result = merge_cmd(state, slot(b, 0), slot(a, 0), false);
    assert!(result.success, "{:?}", result.error);
    assert_eq!(
        across_messages(&result),
        ["Removed loop closure Line B / 1 to Line A / 0: the merge left its two stations at the \
          two ends of one shot."]
    );
    assert_eq!(
        merged_ends_messages(&result),
        [
            "Removed loop closure Line B / 0 to Line A / 0: the merge made its two stations one \
          point."
        ]
    );
    let after_project = project(state);
    assert!(after_project.closures.is_empty());
    assert!(after_project.validate().is_empty());

    let after = snapshot(state);
    assert_undo_redo_exact(state, &before, &after, "merge both");
}

/// When the closure removed as newly across one shot archived one of its ends,
/// removing it restores that station's own identity; a name collision exposed
/// on that line is lettered under automatic naming, while a colliding custom
/// rename supplied by the caller is refused with `NameTaken`.
#[test]
fn merge_removing_an_archiving_closure_settles_identities_and_names() {
    let mut p = empty("780-archive");
    let a = line_at(
        &mut p,
        "Line A",
        [0.0, 0.0],
        vec![shot(90.0, 10.0), shot(90.0, 10.0)],
    );
    let b = line_at(
        &mut p,
        "Line B",
        [0.0, 12.0],
        vec![shot(45.0, 10.0), shot(100.0, 10.0)],
    );
    let (a0, b0, b1, b2) = (st(&p, a, 0), st(&p, b, 0), st(&p, b, 1), st(&p, b, 2));
    add_datum(&mut p, a0, gps(20.5, -87.4));
    hold(&mut p, b0, gps(20.5001, -87.4));
    // Closure B:1 - A:0 archives B:1 (keeping A:0), freeing the name "1" on
    // Line B so B:2 can take "1" before the merge.
    p.create_closure_at(
        slot(b, 1),
        slot(a, 0),
        ClosureStrategy::Batch,
        Some(a0),
        &[],
    )
    .unwrap();
    p.set_shown_name(b2, "1".to_string());
    assert_eq!(p.shown(b1), a0);

    // A caller-supplied colliding rename on the unarchived station must be
    // refused rather than silently lettered.
    let opened_refuse = open(&p);
    let bad = opened_refuse.state.execute(Command::MergeStations {
        station_a: slot(b, 0),
        station_b: slot(a, 0),
        keep: Some(b0),
        renames: Some(vec![StationRename {
            station_id: b1,
            name: "1".to_string(),
        }]),
    });
    assert!(!bad.success, "colliding custom rename should be refused");
    assert!(
        bad.error
            .as_deref()
            .unwrap_or_default()
            .contains("would show two stations named \"1\""),
        "expected NameTaken refusal, got {:?}",
        bad.error
    );

    // Without dialog renames, automatic lettering resolves the exposed
    // collision between B:1 ("1") and B:2 ("1").
    let opened = open(&p);
    let state = &opened.state;
    let before = snapshot(state);

    let result = state.execute(Command::MergeStations {
        station_a: slot(b, 0),
        station_b: slot(a, 0),
        keep: Some(b0),
        renames: None,
    });
    assert!(result.success, "{:?}", result.error);
    assert_eq!(
        across_messages(&result),
        ["Removed loop closure Line A / 0 (loop end on Line B) to Line A / 0: the merge left its \
          two stations at the two ends of one shot."]
    );
    let after_project = project(state);
    assert!(after_project.closures.is_empty());
    assert!(after_project.validate().is_empty());
    assert_eq!(
        after_project.shown(b1),
        b1,
        "B:1 shows its own identity again"
    );
    assert_ne!(
        after_project.shown_name(b1),
        after_project.shown_name(b2),
        "exposed duplicate name on Line B must be lettered apart"
    );

    let after = snapshot(state);
    assert_undo_redo_exact(state, &before, &after, "merge archiving closure");
}

/// Remove Zero Datum: removing B's datum lets the orphan-closure sweep promote
/// an unaligned `Move` closure `B:0 - A:0` to a merge, leaving `Batch` closure
/// `B:1 - A:0` across shot `B:0-B:1`. The epilogue removes and reports it, and
/// one Undo restores both the datum and both closures.
#[test]
fn remove_zero_datum_removes_and_reports_a_closure_left_across_one_shot() {
    let mut p = empty("780-datum");
    let a = line_at(
        &mut p,
        "Line A",
        [0.0, 0.0],
        vec![shot(90.0, 10.0), shot(90.0, 10.0)],
    );
    let b = line_at(
        &mut p,
        "Line B",
        [0.0, 12.0],
        vec![shot(35.0, 12.0), shot(105.0, 12.0)],
    );
    let (a0, b0) = (st(&p, a, 0), st(&p, b, 0));
    add_datum(&mut p, a0, gps(20.5, -87.4));
    hold(&mut p, b0, gps(20.5001, -87.4));
    close(&mut p, slot(b, 0), slot(a, 0), ClosureStrategy::Move);
    close(&mut p, slot(b, 1), slot(a, 0), ClosureStrategy::Batch);

    let opened = open(&p);
    let state = &opened.state;
    let before = snapshot(state);

    let result = state.execute(Command::RemoveZeroDatum {
        station_ref: slot(b, 0),
    });
    assert!(result.success, "{:?}", result.error);
    assert_eq!(
        across_messages(&result),
        [
            "Removed loop closure Line B / 1 to Line A / 0: removing the zero datum left its two \
          stations at the two ends of one shot."
        ]
    );
    let after_project = project(state);
    assert!(after_project.closures.is_empty());
    assert!(after_project.closures_across_one_shot().is_empty());
    assert!(after_project.validate().is_empty());

    let after = snapshot(state);
    assert_undo_redo_exact(state, &before, &after, "remove zero datum");
}

/// Shared fixture where detaching `X` from `Y:1`, deleting bridge line `Y`, or
/// deleting `Y`'s only shot disconnects `X` from `A`, causing the sweep to
/// promote an unaligned `Move` closure `X:2 - A:2` to a merge and putting
/// `Batch` closure `X:1 - A:2` across single shot `X:1-X:2`.
fn bridge_promotion_survey() -> (Project, LineId, LineId, LineId) {
    let mut p = empty("780-bridge");
    let a = line_at(
        &mut p,
        "A",
        [0.0, 0.0],
        vec![shot(90.0, 10.0), shot(90.0, 10.0)],
    );
    let a0 = st(&p, a, 0);
    let y = line_from(&mut p, "Y", a0, vec![shot(0.0, 4.0)]);
    let y1 = st(&p, y, 1);
    let x = line_from(&mut p, "X", y1, vec![shot(90.0, 10.0), shot(90.0, 10.0)]);
    // Unaligned Move closure (X:2 is 4 m north of A:2, so not aligned and not
    // in solve knots) followed by Batch closure X:1 - A:2.
    close(&mut p, slot(x, 2), slot(a, 2), ClosureStrategy::Move);
    close(&mut p, slot(x, 1), slot(a, 2), ClosureStrategy::Batch);
    (p, a, y, x)
}

/// UnmergeStations, UnmergeStationPair, DeleteLine, and DeleteLastShotAndLine
/// all remove and report the closure left across one shot when their sweep
/// promotes an unaligned `Move` closure to a merge.
#[test]
fn unmerge_and_delete_line_remove_and_report_closures_left_across_one_shot() {
    for what in [
        "unmerge",
        "unmerge_pair",
        "delete_line",
        "delete_last_shot_and_line",
    ] {
        let (p, _, y, x) = bridge_promotion_survey();
        let only_of_y = p.line(y).unwrap().shots[0].id;
        let opened = open(&p);
        let state = &opened.state;
        let before = snapshot(state);

        let result = match what {
            "unmerge" => state.execute(Command::UnmergeStations {
                station_ref: slot(x, 0),
                renames: None,
                rest_keep: None,
            }),
            "unmerge_pair" => state.execute(Command::UnmergeStationPair {
                station_a: slot(y, 1),
                station_b: slot(x, 0),
                renames: None,
                rest_keep: None,
            }),
            "delete_line" => state.execute(Command::DeleteLine { line_id: y }),
            _ => state.execute_delete_last_shot_and_line(y, only_of_y),
        };
        assert!(result.success, "{what}: {:?}", result.error);
        let cause = match what {
            "unmerge" | "unmerge_pair" => "detaching the line",
            _ => "deleting the line",
        };
        assert_eq!(
            across_messages(&result),
            [format!(
                "Removed loop closure X / 1a to A / 2: {cause} left its two stations at the two \
                 ends of one shot."
            )],
            "{what}"
        );
        let after_project = project(state);
        assert!(after_project.closures.is_empty(), "{what}");
        assert!(
            after_project.closures_across_one_shot().is_empty(),
            "{what}"
        );
        assert!(after_project.validate().is_empty(), "{what}");

        let after = snapshot(state);
        assert_undo_redo_exact(state, &before, &after, what);
    }
}

/// Un-skipping cascade on Unmerge: a pre-existing across-one-shot closure `c1`
/// (`B:1 - A:0` while `B:0 == A:0`, both placed) is un-skipped when `B:0` is
/// detached from `A:0`, uniting `{B:1, A:0}` and putting a later closure `c2`
/// (`B:1 - A:1`) newly across shot `A:0 - A:1`. The epilogue keeps `c1` (now
/// valid), removes and reports `c2`, and one Undo restores both.
#[test]
fn unmerge_unskipping_an_earlier_closure_removes_a_later_newly_across_one_shot() {
    let mut p = empty("780-unskip");
    let a = line_at(
        &mut p,
        "A",
        [0.0, 0.0],
        vec![shot(90.0, 10.0), shot(90.0, 10.0)],
    );
    let a0 = st(&p, a, 0);
    let b = line_from(&mut p, "B", a0, vec![shot(0.0, 10.0), shot(90.0, 10.0)]);
    let (a1, b1) = (st(&p, a, 1), st(&p, b, 1));
    // Give both pieces their own datum so detaching B from A:0 keeps B placed
    // (no sweep promotion of c1).
    add_datum(&mut p, a0, gps(20.5, -87.4));
    add_datum(&mut p, b1, gps(20.5001, -87.4));
    // Plant c1 (B:1 - A:0, skipped while B:0 == A:0 spans shot B:0-B:1), then
    // c2 (B:1 - A:1, active while c1 is skipped).
    let c1 = p.push_closure(b1, Some(b), a0, Some(a), ClosureStrategy::Batch);
    let c2 = p.push_closure(b1, Some(b), a1, Some(a), ClosureStrategy::Batch);
    let skipped_before: Vec<ClosureId> = p
        .closures_across_one_shot()
        .into_iter()
        .map(|c| c.closure_id)
        .collect();
    assert_eq!(skipped_before, [c1], "setup: c1 skipped, c2 active");

    let opened = open(&p);
    let state = &opened.state;
    let before = snapshot(state);

    let result = state.execute(Command::UnmergeStations {
        station_ref: slot(b, 0),
        renames: None,
        rest_keep: None,
    });
    assert!(result.success, "{:?}", result.error);
    assert_eq!(
        across_messages(&result),
        [
            "Removed loop closure B / 1 to A / 1: detaching the line left its two stations at the \
          two ends of one shot."
        ]
    );
    let after_project = project(state);
    let remaining: Vec<ClosureId> = after_project.closures.iter().map(|c| c.id).collect();
    assert_eq!(remaining, [c1], "c1 is now valid, c2 was removed ({c2})");
    assert!(after_project.closures_across_one_shot().is_empty());
    assert!(after_project.validate().is_empty());

    let after = snapshot(state);
    assert_undo_redo_exact(state, &before, &after, "unmerge unskip cascade");
}

/// Delete Shot & Split (and Delete Shot Range & Split): deleting an interior
/// shot splits the line so the sweep promotes an unaligned `Move` closure to a
/// merge, putting another closure across one shot. Both the split preview (with
/// exact pre-edit endpoint slots) and execution report it, and one Undo
/// restores everything.
#[test]
fn delete_shot_and_split_previews_and_removes_a_closure_left_across_one_shot() {
    // Line Main: 0 -> 1 -> 2 -> 3 -> 4. Deleting shot 1->2 splits into [0->1]
    // and [2->3->4]. Move closure M:4 -> M:0 (unaligned) is promoted to a
    // merge, leaving Batch closure M:3 -> M:0 across shot M:3-M:4.
    let mut p = empty("780-split");
    let m = line_at(
        &mut p,
        "Main",
        [0.0, 0.0],
        vec![
            shot(90.0, 10.0),
            shot(0.0, 10.0),
            shot(270.0, 5.0),
            shot(180.0, 6.0),
        ],
    );
    close(&mut p, slot(m, 4), slot(m, 0), ClosureStrategy::Move);
    let across = close(&mut p, slot(m, 3), slot(m, 0), ClosureStrategy::Batch);
    let cut = p.line(m).unwrap().shots[1].id;

    let shot_preview = p.preview_delete_shot(m, cut).unwrap();
    let shot_impact = p.delete_shot_impact(&shot_preview);
    let split_outcome = shot_impact.split.expect("interior shot offers split");
    assert_eq!(split_outcome.closures_across_one_shot.len(), 1);
    let pair = &split_outcome.closures_across_one_shot[0];
    assert_eq!(pair.closure_id, across);
    assert_eq!((pair.station_a, pair.station_b), (slot(m, 3), slot(m, 0)));

    let range_preview = p.preview_delete_shot_range(m, cut, cut).unwrap();
    let range_impact = p.delete_range_impact(&range_preview);
    let range_split = range_impact.split.expect("interior range offers split");
    assert_eq!(range_split.closures_across_one_shot.len(), 1);
    assert_eq!(range_split.closures_across_one_shot[0].closure_id, across);
    assert_eq!(
        (
            range_split.closures_across_one_shot[0].station_a,
            range_split.closures_across_one_shot[0].station_b
        ),
        (slot(m, 3), slot(m, 0))
    );

    let opened = open(&p);
    let state = &opened.state;
    let before = snapshot(state);

    let result =
        state.execute_delete_shot_and_split(m, cut, "Main-A".to_string(), "Main-B".to_string());
    assert!(result.success, "{:?}", result.error);
    assert_eq!(
        across_messages(&result),
        ["Removed loop closure Main / 3 to Main / 0: splitting the line left its two stations at \
          the two ends of one shot."]
    );
    let after_project = project(state);
    assert!(after_project.closures.is_empty());
    assert!(after_project.closures_across_one_shot().is_empty());
    assert!(after_project.validate().is_empty());

    let after = snapshot(state);
    assert_undo_redo_exact(state, &before, &after, "delete shot and split");
}

/// Split preview must name removed across-one-shot closures by their pre-edit
/// stations even when sweep promotion retires one of the closure's ends into
/// another station and `repoint_vias` moves a tail junction's `via` onto the
/// split second half.
#[test]
fn delete_shot_and_split_preview_names_pre_edit_stations_when_promotion_retires_an_end() {
    let mut p = empty("780-split-pre-edit");
    // Earlier line L0 shares a junction with Main's tail at M:4, so falling
    // back to `first_slot` after a stale repointed `via` would misreport L0.
    let l0 = line_at(&mut p, "L0", [0.0, 0.0], vec![shot(270.0, 5.0)]);
    let m = line_at(
        &mut p,
        "Main",
        [0.0, 0.0],
        vec![
            shot(90.0, 10.0),
            shot(0.0, 10.0),
            shot(270.0, 5.0),
            shot(180.0, 6.0),
        ],
    );
    let (l0_end, m4) = (st(&p, l0, 1), st(&p, m, 4));
    p.merge_keeping_stationary(m4, l0_end).unwrap();
    // Move closure M:4 -> M:0 (unaligned) promotes on split, retiring M:4 into
    // M:0. Batch closure M:1 -> M:4 (via Main on both ends) then spans M:0-M:1.
    close(&mut p, slot(m, 4), slot(m, 0), ClosureStrategy::Move);
    let across = close(&mut p, slot(m, 1), slot(m, 4), ClosureStrategy::Batch);
    let cut = p.line(m).unwrap().shots[1].id;

    let preview = p.preview_delete_shot(m, cut).unwrap();
    let split = p
        .delete_shot_impact(&preview)
        .split
        .expect("interior shot offers split");
    assert_eq!(split.closures_across_one_shot.len(), 1);
    let pair = &split.closures_across_one_shot[0];
    assert_eq!(pair.closure_id, across);
    assert_eq!(
        (pair.station_a, pair.station_b),
        (slot(m, 1), slot(m, 4)),
        "preview must report pre-edit slots (Main/1 to Main/4), not retired/fallback slots"
    );
}

/// Snap-to-merge batch (`[MoveStation, MergeStations]`): if the leading move
/// aligns a `Move` closure and puts a later `Batch` closure across one shot,
/// the following `MergeStations` reads `skipped_before` from the pre-batch
/// snapshot so the newly across-one-shot closure is removed and reported inside
/// the same undo unit.
#[test]
fn snap_to_merge_batch_removes_closure_put_across_one_shot_by_leading_move() {
    let mut p = empty("780-snap-batch");
    let a = line_at(
        &mut p,
        "Line A",
        [0.0, 0.0],
        vec![shot(90.0, 10.0), shot(90.0, 10.0)],
    );
    let b = line_at(
        &mut p,
        "Line B",
        [0.0, 10.0],
        vec![
            shot(90.0, 10.0),
            shot(0.0, 10.0),
            shot(270.0, 5.0),
            shot(180.0, 6.0),
        ],
    );
    // B:1 is at (10.0, 10.0), B:4 is at (5.0, 14.0). Move closure B:4 -> B:1
    // is unaligned (~6.4 m apart), so Batch closure B:4 -> B:2 (spanning two
    // shots B:2-B:3-B:4) is valid until B:4 moves onto B:1.
    close(&mut p, slot(b, 4), slot(b, 1), ClosureStrategy::Move);
    let batch_closure = close(&mut p, slot(b, 4), slot(b, 2), ClosureStrategy::Batch);

    let opened = open(&p);
    let state = &opened.state;
    let before = snapshot(state);

    // Step 0 moves B:4 right onto B:1 (dx=+5.0, dy=-4.0), aligning Move
    // closure B:4 -> B:1 and putting Batch closure B:4 -> B:2 across shot
    // B:1-B:2. Step 1 merges B:0 onto A:0 in the same batch.
    let result = state.execute(Command::Batch {
        commands: vec![
            Command::MoveStation {
                station_ref: slot(b, 4),
                offset: Coordinates {
                    x: 5.0,
                    y: -4.0,
                    z: 0.0,
                },
            },
            Command::MergeStations {
                station_a: slot(b, 0),
                station_b: slot(a, 0),
                keep: None,
                renames: None,
            },
        ],
        label: None,
    });
    assert!(result.success, "{:?}", result.error);
    assert_eq!(
        across_messages(&result),
        ["Removed loop closure Line B / 4 to Line B / 2: the merge left its two stations at the \
          two ends of one shot."]
    );
    let after_project = project(state);
    assert!(
        after_project.closures.iter().all(|c| c.id != batch_closure),
        "newly across-one-shot closure must be removed"
    );
    assert!(after_project.closures_across_one_shot().is_empty());
    assert!(after_project.validate().is_empty());

    let after = snapshot(state);
    assert_undo_redo_exact(state, &before, &after, "snap-to-merge batch");
}

/// Batched `[MoveStation, DeleteLine]`: when step 0 aligns a `Move` closure
/// and puts a `Batch` closure across one shot, step 1 (`DeleteLine`) reads the
/// pre-batch skipped set so the newly across-one-shot closure is removed and
/// reported in the same undo unit.
#[test]
fn move_then_delete_line_batch_removes_closure_put_across_one_shot_by_leading_move() {
    let mut p = empty("780-move-delete-batch");
    let a = line_at(
        &mut p,
        "Line A",
        [0.0, 0.0],
        vec![shot(90.0, 10.0), shot(90.0, 10.0)],
    );
    let b = line_at(
        &mut p,
        "Line B",
        [0.0, 10.0],
        vec![
            shot(90.0, 10.0),
            shot(0.0, 10.0),
            shot(270.0, 5.0),
            shot(180.0, 6.0),
        ],
    );
    close(&mut p, slot(b, 4), slot(b, 1), ClosureStrategy::Move);
    let batch_closure = close(&mut p, slot(b, 4), slot(b, 2), ClosureStrategy::Batch);

    let opened = open(&p);
    let state = &opened.state;
    let before = snapshot(state);

    let result = state.execute(Command::Batch {
        commands: vec![
            Command::MoveStation {
                station_ref: slot(b, 4),
                offset: Coordinates {
                    x: 5.0,
                    y: -4.0,
                    z: 0.0,
                },
            },
            Command::DeleteLine { line_id: a },
        ],
        label: None,
    });
    assert!(result.success, "{:?}", result.error);
    assert_eq!(
        across_messages(&result),
        ["Removed loop closure Line B / 4 to Line B / 2: deleting the line left its two stations \
          at the two ends of one shot."]
    );
    let after_project = project(state);
    assert!(after_project.closures.iter().all(|c| c.id != batch_closure));
    assert!(after_project.closures_across_one_shot().is_empty());
    assert!(after_project.validate().is_empty());

    let after = snapshot(state);
    assert_undo_redo_exact(state, &before, &after, "move-then-delete-line batch");
}

/// A closure that ALREADY spanned one shot before a merge is left alone with
/// its own warning: the edit only removes closures it newly put across one
/// shot.
#[test]
fn merge_leaves_a_preexisting_across_one_shot_closure_alone() {
    let mut p = empty("780-preexisting");
    let a = line_at(
        &mut p,
        "Line A",
        [0.0, 0.0],
        vec![shot(90.0, 10.0), shot(90.0, 10.0)],
    );
    let b = line_at(&mut p, "Line B", [0.0, 12.0], vec![shot(90.0, 10.0)]);
    let (a1, a2) = (st(&p, a, 1), st(&p, a, 2));
    let old = p.push_closure(a1, Some(a), a2, Some(a), ClosureStrategy::Batch);

    let opened = open(&p);
    let state = &opened.state;
    let result = merge_cmd(state, slot(b, 0), slot(a, 0), false);
    assert!(result.success, "{:?}", result.error);
    assert!(across_messages(&result).is_empty());
    assert!(project(state).closures.iter().any(|c| c.id == old));
}
