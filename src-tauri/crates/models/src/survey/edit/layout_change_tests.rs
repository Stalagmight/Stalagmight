//! What the delete previews say about where the stations go: the two ways of
//! deleting shots, checked against the delete itself.

use crate::{DeleteOutcome, LineId, ShotId, StationMove, StationRef, StationRun};

use super::super::ops_test_helpers::{gps_at, origin};
use super::super::test_helpers::gps;
use super::super::{ClosureStrategy, Project};
use super::edit_test_helpers::{
    add_datum, assert_change_is, empty, flat_u, line, line_from, near, ok, run, shot_id, shot_u, st,
};
use super::{DeleteRangePreview, RangeDeleteMode};

/// `line`'s stations `first..=last`.
fn stations(line_id: LineId, first: u32, last: u32) -> StationRun {
    StationRun {
        line_id,
        first,
        last,
    }
}

/// The only vector of `moves`, with what it moves.
fn one_move(moves: &[StationMove]) -> ([f64; 2], &[StationRun]) {
    assert_eq!(moves.len(), 1, "one vector expected: {moves:?}");
    let only = &moves[0];
    ([only.east_m, only.north_m], &only.stations)
}

/// The range preview of shots `first..=last` of `l`, after checking that
/// each delete it offers leaves the stations where the preview says.
fn checked(p: &Project, l: LineId, first: usize, last: usize) -> DeleteRangePreview {
    let ids: [ShotId; 2] = [shot_id(p, l, first), shot_id(p, l, last)];
    let preview = p.preview_delete_shot_range(l, ids[0], ids[1]).unwrap();
    if !preview.shift_blocked {
        let mut q = p.clone();
        ok(q.delete_shot_range(l, ids[0], ids[1], &RangeDeleteMode::Shift));
        assert_change_is(p, &q, preview.shift_layout.as_ref().unwrap());
    }
    if let Some(split) = &preview.split {
        let mut q = p.clone();
        let mode = RangeDeleteMode::Split {
            name_a: "Half A".to_string(),
            name_b: "Half B".to_string(),
        };
        ok(q.delete_shot_range(l, ids[0], ids[1], &mode));
        assert_change_is(p, &q, &split.layout);
    }
    preview
}

/// Main `0..=5` east by 10 m, a branch at station 3 (the deleted shot's end)
/// and one at station 4 (past it).
fn main_with_branches() -> (Project, [LineId; 3]) {
    let mut p = empty();
    let main = line(&mut p, "Main", run("m", 90.0, 10.0, 5));
    let (at3, at4) = (st(&p, main, 3), st(&p, main, 4));
    let near_branch = line_from(&mut p, "Near", at3, run("n", 180.0, 5.0, 2));
    let far_branch = line_from(&mut p, "Far", at4, run("f", 0.0, 5.0, 2));
    (p, [main, near_branch, far_branch])
}

#[test]
fn closing_the_gap_moves_what_hangs_past_the_shot_and_splitting_moves_nothing() {
    let (p, [main, near_branch, far_branch]) = main_with_branches();
    let preview = checked(&p, main, 2, 2);
    let impact = p.delete_range_impact(&preview);

    let shift = impact.shift.unwrap();
    let (by, moved) = one_move(&shift.moves);
    near(by, [-10.0, 0.0], 1e-9, "back by the shot");
    // Station 3 leaves Main, so its branch stays where it is; the branch at
    // station 4 goes along.
    assert_eq!(moved, [stations(main, 4, 5), stations(far_branch, 0, 2)]);
    assert_eq!(shift.removed_stations, [StationRef::new(main, 3)]);
    let left: Vec<StationRef> = shift.removed_merges.iter().map(|m| m.station_b).collect();
    assert_eq!(left, [StationRef::new(near_branch, 0)]);
    assert!(shift.depth_changes.is_empty(), "{:?}", shift.depth_changes);

    let split = impact.split.unwrap();
    assert!(split.moves.is_empty(), "{:?}", split.moves);
    assert!(split.removed_stations.is_empty());
    assert!(split.removed_merges.is_empty(), "the branch stays at 3");
}

/// The single-shot preview says the same as a range of that one shot.
#[test]
fn one_shot_reads_the_same_as_a_range_of_one() {
    let (p, [main, _, _]) = main_with_branches();
    let of = |outcome: Option<DeleteOutcome>| serde_json::to_value(outcome.unwrap()).unwrap();
    let shot = shot_id(&p, main, 2);
    let one = p.delete_shot_impact(&p.preview_delete_shot(main, shot).unwrap());
    let range = p.delete_range_impact(&checked(&p, main, 2, 2));
    assert_eq!(of(one.shift), of(range.shift));
    assert_eq!(of(one.split), of(range.split));
}

/// The row order says "later stations move"; with the only zero datum past
/// the shot it is the earlier ones.
#[test]
fn with_the_datum_past_the_shot_the_earlier_stations_move() {
    let (mut p, [main, _, far_branch]) = main_with_branches();
    let end = st(&p, far_branch, 2);
    add_datum(&mut p, end, gps(20.0, -87.0));
    let shift = p
        .delete_range_impact(&checked(&p, main, 2, 2))
        .shift
        .unwrap();
    let (by, moved) = one_move(&shift.moves);
    near(by, [10.0, 0.0], 1e-6, "forward by the shot");
    assert_eq!(moved, [stations(main, 0, 2)]);
}

/// In a loop the two sides stay connected without the shot, so there is no
/// gap to close: only the split is left, and the preview gives no outcome
/// for the other.
#[test]
fn a_blocked_gap_close_has_no_outcome() {
    let mut p = empty();
    let main = line(&mut p, "Main", run("m", 90.0, 10.0, 5));
    let (at1, at4) = (st(&p, main, 1), st(&p, main, 4));
    let around = line_from(
        &mut p,
        "Loop",
        at1,
        vec![flat_u(0.0, 10.0, "l0"), flat_u(90.0, 30.0, "l1")],
    );
    let tip = st(&p, around, 2);
    p.push_closure(tip, Some(around), at4, Some(main), ClosureStrategy::Tie);
    let shot = shot_id(&p, main, 2);
    let one = p.delete_shot_impact(&p.preview_delete_shot(main, shot).unwrap());
    assert!(one.shift_blocked && one.shift.is_none() && one.split.is_some());
    // A range is blocked once both of its sides hang on the one datum.
    let start = st(&p, main, 0);
    add_datum(&mut p, start, gps(20.0, -87.0));
    let range = p.delete_range_impact(&checked(&p, main, 2, 2));
    assert!(range.shift_blocked && range.shift.is_none() && range.split.is_some());
}

/// A depth is the mean of the readings at a station, so joining two stations
/// whose readings differ changes it, in either choice only where it does.
#[test]
fn a_depth_that_changes_at_the_seam_is_named() {
    let mut p = empty();
    let main = line(
        &mut p,
        "Main",
        vec![
            shot_u(90.0, 10.0, 0.0, 5.0, "d0"),
            shot_u(90.0, 10.0, 5.0, 8.0, "d1"),
            shot_u(90.0, 10.0, 8.0, 9.0, "d2"),
        ],
    );
    let impact = p.delete_range_impact(&checked(&p, main, 1, 1));
    let shift = impact.shift.unwrap();
    assert_eq!(shift.depth_changes.len(), 1, "{:?}", shift.depth_changes);
    let seam = &shift.depth_changes[0];
    assert_eq!(seam.station, StationRef::new(main, 1));
    near(
        [seam.from_m, seam.to_m],
        [5.0, 6.5],
        1e-9,
        "the mean of 5 and 8",
    );
    let split = impact.split.unwrap();
    assert!(split.depth_changes.is_empty(), "{:?}", split.depth_changes);
}

/// A range takes the stations inside it either way; closing the gap also
/// takes the one it ends at.
#[test]
fn a_range_names_what_each_choice_takes() {
    let (mut p, [main, near_branch, _]) = main_with_branches();
    for index in [2, 3] {
        let station = st(&p, main, index);
        p.station_mut(station).unwrap().comment = Some(format!("note {index}"));
    }
    let impact = p.delete_range_impact(&checked(&p, main, 1, 2));
    let shift = impact.shift.unwrap();
    let (by, _) = one_move(&shift.moves);
    near(by, [-20.0, 0.0], 1e-9, "back by both shots");
    let slot = |i| StationRef::new(main, i);
    assert_eq!(shift.removed_stations, [slot(2), slot(3)]);
    // Station 3 is Near's too: it keeps the station and its comment.
    assert_eq!(shift.removed_comments, [slot(2)]);
    assert_eq!(shift.removed_merges.len(), 1);
    assert_eq!(
        shift.removed_merges[0].station_b,
        StationRef::new(near_branch, 0)
    );
    let split = impact.split.unwrap();
    assert_eq!(split.removed_stations, [slot(2)]);
    assert_eq!(split.removed_comments, [slot(2)]);
    assert!(split.removed_merges.is_empty());
}

/// An end shot has one way out, which moves nothing; what goes with its end
/// station (a zero datum, a comment) is named.
#[test]
fn an_end_shot_names_the_datum_and_comment_it_takes() {
    let (mut p, [main, _, _]) = main_with_branches();
    let start = st(&p, main, 0);
    add_datum(&mut p, start, gps(20.0, -87.0));
    p.station_mut(start).unwrap().comment = Some("entrance".to_string());
    let first = shot_id(&p, main, 0);
    let impact = p.delete_shot_impact(&p.preview_delete_shot(main, first).unwrap());
    assert!(impact.split.is_none());
    let shift = impact.shift.unwrap();
    let gone = [StationRef::new(main, 0)];
    assert_eq!(shift.removed_stations, gone);
    assert_eq!(shift.removed_datums, gone);
    assert_eq!(shift.removed_comments, gone);
    assert!(shift.moves.is_empty(), "{:?}", shift.moves);

    // As a range the datum blocks it, and the preview says which.
    let range = p.delete_range_impact(&checked(&p, main, 0, 1));
    assert!(range.shift_blocked && range.shift.is_none() && range.split.is_none());
    assert_eq!(range.blocking_datums, gone);
}

/// A split that leaves a loop closure as the only connection joins its two
/// stations: the piece past it moves by the misclosure, and says so.
#[test]
fn a_split_that_welds_a_closure_says_what_moves() {
    let mut p = empty();
    let main = line(&mut p, "Main", run("m", 90.0, 10.0, 4));
    let at1 = st(&p, main, 1);
    let around = line_from(
        &mut p,
        "Loop",
        at1,
        vec![
            flat_u(0.0, 10.0, "l0"),
            flat_u(90.0, 20.0, "l1"),
            flat_u(180.0, 9.0, "l2"),
        ],
    );
    let (start, tip, at3) = (st(&p, main, 0), st(&p, around, 3), st(&p, main, 3));
    add_datum(&mut p, start, gps(20.0, -87.0));
    p.push_closure(tip, Some(around), at3, Some(main), ClosureStrategy::Batch);
    let split = p
        .delete_range_impact(&checked(&p, main, 2, 2))
        .split
        .unwrap();
    assert_eq!(split.closure_to_merge.len(), 1);
    assert!(split.removed_closures.is_empty());
    let (by, moved) = one_move(&split.moves);
    near(by, [0.0, 1.0], 1e-9, "onto the closure's end");
    assert_eq!(moved, [stations(main, 3, 4)]);
}

/// Main `0..=5` with the survey's first zero datum at station `at`, and an
/// unconnected line on its own GPS fix, 300 m east and 100 m north of it and
/// held `off` metres east of that fix.
fn two_placed_pieces(at: usize, off: f64) -> (Project, LineId, LineId) {
    let mut p = empty();
    let main = line(&mut p, "Main", run("m", 90.0, 10.0, 5));
    let other = line(&mut p, "Other", run("o", 0.0, 10.0, 2));
    let (first, second) = (st(&p, main, at), st(&p, other, 0));
    add_datum(&mut p, first, origin());
    add_datum(&mut p, second, gps_at(300.0, 100.0));
    if off != 0.0 {
        p.datums[1].correction = Some([off, 0.0]);
    }
    assert_eq!(p.frame_datum(), Some(0));
    (p, main, other)
}

/// Every position is relative to the first zero datum. A delete that takes
/// that datum changes all the numbers, but no station on the map.
#[test]
fn losing_the_first_datum_is_not_a_move() {
    // With an end shot.
    let (p, main, _) = two_placed_pieces(0, 0.0);
    let shot = shot_id(&p, main, 0);
    let preview = p.preview_delete_shot(main, shot).unwrap();
    assert_eq!(preview.removed_datums.len(), 1);
    let layout = &preview.shift_layout;
    assert!(layout.moves.is_empty(), "{:?}", layout.moves);
    let mut q = p.clone();
    ok(q.delete_shot(main, shot));
    assert_change_is(&p, &q, layout);

    // Strictly inside a range that is split out.
    let (p, main, _) = two_placed_pieces(2, 0.0);
    let split = checked(&p, main, 1, 2).split.unwrap();
    assert_eq!(split.removed_datums.len(), 1);
    assert!(split.layout.moves.is_empty(), "{:?}", split.layout.moves);

    // With the station a closed gap takes: only what the gap moves is named.
    let shot = shot_id(&p, main, 1);
    let preview = p.preview_delete_shot(main, shot).unwrap();
    assert!(!preview.shift_blocked && preview.removed_datums.len() == 1);
    let (by, moved) = one_move(&preview.shift_layout.moves);
    near(by, [-10.0, 0.0], 1e-6, "back by the shot");
    assert_eq!(moved, [stations(main, 3, 5)]);
    let mut q = p.clone();
    ok(q.delete_shot(main, shot));
    assert_change_is(&p, &q, &preview.shift_layout);
}

/// The next datum becomes the one the map is placed by, so a piece held off
/// its GPS fix goes onto it, and the whole survey with it.
#[test]
fn losing_the_first_datum_moves_what_was_held_off_its_gps() {
    let (p, main, other) = two_placed_pieces(0, 4.0);
    let preview = p
        .preview_delete_shot(main, shot_id(&p, main, 0))
        .unwrap()
        .shift_layout;
    let (by, moved) = one_move(&preview.moves);
    near(by, [-4.0, 0.0], 1e-6, "back onto its GPS");
    assert_eq!(moved, [stations(main, 1, 5), stations(other, 0, 2)]);
}
