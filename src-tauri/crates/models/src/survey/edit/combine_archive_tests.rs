//! Combine Lines with kept and archived stations (plan 2026-11-23, RS
//! 4.4): the join archives the other join station with its other lines, a
//! closure between the joins forces the kept end (4.1 step 4), tears are
//! restoring detaches behind a tear closure that changes nothing visible
//! (all three detach cases), a deduplicated closure passes its archive on,
//! a shared join keeps a record naming the kept line when neither line was
//! native, and rule L letters on third lines. Fully synthetic data.

use crate::{CombineJoinEnds, CombineLinesOptions, CombinePick, LineEnd, StationRef};

use super::super::archive_tests::{shown, undo_is_exact};
use super::super::{ArchivedStation, ClosureEnd, ClosureId, ClosureStrategy, LineId, Project};
use super::edit_test_helpers::{
    assert_valid, empty, flat_u, line, line_at, line_from, merge, ok, run, st,
};

fn opts(pick: CombinePick, kept: LineEnd, other: LineEnd) -> CombineLinesOptions {
    CombineLinesOptions {
        name: "Joined".to_string(),
        color: "#abcdef".to_string(),
        swap_lr: false,
        comment_pick: pick,
        name_pick: CombinePick::Kept,
        join: Some(CombineJoinEnds { kept, other }),
    }
}

/// Name the stations of `line` `{prefix}{index}`, from chain index `from`.
fn name_line(p: &mut Project, line: LineId, prefix: &str, from: usize) {
    let chain = p.line_stations(line).unwrap().to_vec();
    for (i, s) in chain.into_iter().enumerate().skip(from) {
        p.station_mut(s).unwrap().name = format!("{prefix}{i}");
    }
}

/// K runs 10 m east (K0, K1); O runs 9.6 m west from 0.4 m short of K's
/// end (O0, O1) and ends on K's start, merged there with K's start kept (O1
/// is a record of it, naming O); a Batch closure ties K1 to O0.
fn loop_of_two() -> (Project, LineId, LineId, ClosureId) {
    let mut p = empty();
    let k = line_at(&mut p, "K", [100.0, -40.0], run("k", 90.0, 10.0, 1));
    let o = line_at(&mut p, "O", [109.6, -40.0], run("o", 270.0, 9.6, 1));
    name_line(&mut p, k, "K", 0);
    name_line(&mut p, o, "O", 0);
    let (k0, o1) = (st(&p, k, 0), st(&p, o, 1));
    merge(&mut p, o1, k0);
    let (k1, o0) = (st(&p, k, 1), st(&p, o, 0));
    let id = p.push_closure(k1, Some(k), o0, Some(o), ClosureStrategy::Batch);
    assert_valid(&p);
    assert_eq!(shown(&p, k), ["K0", "K1"]);
    assert_eq!(shown(&p, o), ["O0", "K0"]);
    (p, k, o, id)
}

/// The tear closure of a combine: the one tying `x` and `y` (either way).
fn closure_between(p: &Project, x: u32, y: u32) -> super::super::LoopClosure {
    *p.closures
        .iter()
        .find(|c| (c.a, c.b) == (x, y) || (c.a, c.b) == (y, x))
        .unwrap()
}

/// RS 4.4 tear, a record names the torn line (case 1): keeping K, O moves
/// and is torn off K's start; O's end takes its own station back, and the
/// tear closure shows it as K's start, so the combined line shows what both
/// lines showed. Remove Closure gives O's end its own name back.
#[test]
fn a_tear_restores_the_torn_lines_station_behind_its_closure() {
    let (mut p, k, o, _) = loop_of_two();
    let k0 = st(&p, k, 0);
    let o1 = p.stations[&k0].archived[0].id;
    let before = p.clone();
    let report = ok(p.combine_lines(k, o, &opts(CombinePick::Kept, LineEnd::End, LineEnd::Start)));
    assert_valid(&p);
    assert_eq!(report.moving_line, Some(o));
    let combined = p.line_stations(k).unwrap().to_vec();
    assert_eq!(combined[0], k0);
    assert_eq!(*combined.last().unwrap(), o1, "O's end is its own station");
    assert_eq!(shown(&p, k), ["K0", "K1", "K0"], "nothing visible changes");
    let tear = closure_between(&p, k0, o1);
    assert_eq!(tear.archive(), Some((o1, k0)));
    assert!(p.stations[&k0].archived.is_empty());
    undo_is_exact(&before, &p);
    ok_op(p.remove_closure(tear.id, &[]));
    assert_eq!(shown(&p, k), ["K0", "K1", "O1"]);
    assert_valid(&p);
}

/// RS 4.4 tear, the torn line is the junction's only native line (case 2):
/// keeping O, K moves and is torn off its start; K keeps its start, O's end
/// takes its own station back, and the tear closure shows O's end as K's
/// start: nothing visible changes.
#[test]
fn a_tear_of_the_only_native_line_keeps_the_junction_on_it() {
    let (mut p, k, o, _) = loop_of_two();
    let k0 = st(&p, k, 0);
    let o1 = p.stations[&k0].archived[0].id;
    let before = p.clone();
    let report = ok(p.combine_lines(o, k, &opts(CombinePick::Kept, LineEnd::Start, LineEnd::End)));
    assert_valid(&p);
    assert_eq!(report.moving_line, Some(k));
    let combined = p.line_stations(o).unwrap().to_vec();
    assert_eq!(combined[0], k0, "K keeps its start");
    assert_eq!(*combined.last().unwrap(), o1);
    assert_eq!(shown(&p, o), ["K0", "O0", "K0"]);
    assert_eq!(closure_between(&p, k0, o1).archive(), Some((o1, k0)));
    undo_is_exact(&before, &p);
}

/// RS 4.4 tear, the junction is native on both lines (case 3): the torn
/// line gets a new station, and the tear closure shows it as the junction,
/// so B's end still shows A0 on the combined line; Remove Closure shows the
/// new station's own name.
#[test]
fn a_tear_of_a_shared_native_junction_hides_its_copy() {
    let mut p = empty();
    let a = line(&mut p, "A", run("a", 90.0, 10.0, 2));
    let s0 = st(&p, a, 0);
    let b = line_from(
        &mut p,
        "B",
        s0,
        vec![
            flat_u(0.0, 10.0, "b0"),
            flat_u(90.0, 20.0, "b1"),
            flat_u(180.0, 9.5, "b2"),
        ],
    );
    name_line(&mut p, a, "A", 0);
    name_line(&mut p, b, "B", 1);
    let (s2, b3) = (st(&p, a, 2), st(&p, b, 3));
    p.push_closure(s2, Some(a), b3, Some(b), ClosureStrategy::Batch);
    assert_valid(&p);
    let mut options = opts(CombinePick::Kept, LineEnd::End, LineEnd::End);
    options.name = "AB".to_string();
    let report = ok(p.combine_lines(a, b, &options));
    assert_valid(&p);
    assert!(
        report.station_renames.is_none(),
        "tearing the shared start leaves disjoint native names: {:?}",
        report.station_renames
    );
    let fresh = *p.line_stations(a).unwrap().last().unwrap();
    assert_ne!(fresh, s0);
    let tear = closure_between(&p, s0, fresh);
    assert_eq!(tear.archive(), Some((fresh, s0)));
    let combined = shown(&p, a);
    assert_eq!(combined.first(), combined.last(), "B's end still shows A0");
    assert_eq!(p.shown(fresh), s0);
    // Archiving `fresh` before prefix planning keeps the junction's original
    // name ("A0") on the hidden copy; Remove Closure detects the collision
    // with `s0` and suffixes it ("A0a").
    let removal = p.closure_removal(tear.id).unwrap();
    assert_eq!(p.stations[&fresh].name, "A0");
    assert_eq!(removal.collisions.len(), 1);
    assert_eq!(removal.collisions[0].station, fresh);
    assert_eq!(removal.collisions[0].from, "A0");
    assert_eq!(removal.identity, Some((fresh, "A0a".to_string(), None)));
    ok_op(p.remove_closure_auto(tear.id));
    assert_eq!(p.shown(fresh), fresh);
    assert_eq!(shown(&p, a).last(), Some(&"A0a".to_string()));
    assert_valid(&p);
}

/// RS 4.4 join: the other join station is archived in the kept one with its
/// native lines but the absorbed one (here a third line X), so it is not
/// history: the comment pick does not apply (its comment stays in its
/// record), X shows the joined station with a dot, and Detach gives X its
/// own station back.
#[test]
fn a_join_archives_the_other_join_station_with_its_other_lines() {
    let mut p = empty();
    let k = line(&mut p, "K", run("k", 90.0, 10.0, 2));
    let o = line_at(&mut p, "O", [20.0, 0.0], run("o", 0.0, 10.0, 2));
    let o0 = st(&p, o, 0);
    let x = line_from(&mut p, "X", o0, run("x", 90.0, 5.0, 1));
    name_line(&mut p, k, "K", 0);
    name_line(&mut p, o, "O", 0);
    name_line(&mut p, x, "X", 1);
    let k2 = st(&p, k, 2);
    p.station_mut(k2).unwrap().comment = Some("kept".to_string());
    p.station_mut(o0).unwrap().comment = Some("other".to_string());
    assert_valid(&p);
    ok(p.combine_lines(
        k,
        o,
        &opts(CombinePick::Other, LineEnd::End, LineEnd::Start),
    ));
    assert_valid(&p);
    assert_eq!(st(&p, k, 2), k2);
    assert_eq!(p.stations[&k2].comment.as_deref(), Some("kept"));
    assert_eq!(
        p.stations[&k2].archived,
        vec![ArchivedStation {
            id: o0,
            name: "O0".to_string(),
            comment: Some("other".to_string()),
            external: None,
            into: None,
            lines: vec![x],
        }]
    );
    assert_eq!(shown(&p, x), ["K2", "X1"]);
    assert!(p.is_foreign_slot(StationRef::new(x, 0)));
    let out = ok_op(p.detach_line(k2, x, &[], None));
    assert!(out.value.restored);
    assert_eq!(shown(&p, x), ["O0", "X1"]);
    assert_eq!(p.stations[&o0].comment.as_deref(), Some("other"));
    assert_valid(&p);
}

/// RS 4.1 step 4 on the Combine join: a closure between the two join
/// stations that archives the kept line's keeps the other's identity on the
/// joined node (the kept one becomes history, the absorbed line was its
/// only native line), and the report names the closure.
#[test]
fn a_closure_archiving_the_kept_join_keeps_the_other_join() {
    let (mut p, k, o, join) = loop_of_two();
    let (k1, o0) = (st(&p, k, 1), st(&p, o, 0));
    let c = p.closures.iter_mut().find(|c| c.id == join).unwrap();
    c.archived = Some(ClosureEnd::A);
    assert_valid(&p);
    assert_eq!(shown(&p, k), ["K0", "O0"]);
    let report = ok(p.combine_lines(k, o, &opts(CombinePick::Kept, LineEnd::End, LineEnd::Start)));
    assert_valid(&p);
    assert_eq!(report.join_keep_forced_by, Some(join));
    assert_eq!(st(&p, k, 1), o0, "the joined node is O's start");
    assert!(p.station(k1).is_none());
    let record = p.stations[&o0]
        .archived
        .iter()
        .find(|r| r.id == k1)
        .unwrap();
    assert!(record.is_history());
    assert_eq!(shown(&p, k), ["K0", "O0", "K0"]);
    assert!(report.reidentified.contains(&(k1, o0)));
}

/// RS 4.4 dedupe (#749): when the combine leaves two closures on one pair
/// and drops the one that archived an end, its archive moves to the one
/// that stays, so the end still shows what it showed.
#[test]
fn a_deduplicated_closure_passes_its_archive_on() {
    let mut p = empty();
    let k = line(&mut p, "K", run("k", 90.0, 10.0, 1));
    let (k0, k1) = (st(&p, k, 0), st(&p, k, 1));
    let y = line_from(
        &mut p,
        "Y",
        k0,
        vec![
            flat_u(0.0, 5.0, "y-0"),
            flat_u(90.0, 10.0, "y-1"),
            flat_u(180.0, 5.0, "y-2"),
        ],
    );
    let (y2, y3) = (st(&p, y, 2), st(&p, y, 3));
    let at = super::edit_test_helpers::xy(&p.raw_positions(), k1);
    let o = line_at(&mut p, "O", at, run("o", 0.0, 5.0, 1));
    name_line(&mut p, k, "K", 0);
    name_line(&mut p, y, "Y", 1);
    name_line(&mut p, o, "O", 0);
    let o1 = st(&p, o, 1);
    merge(&mut p, o1, y2);
    let o0 = st(&p, o, 0);
    let legacy = p.push_closure(
        y3,
        Some(y),
        k1,
        Some(k),
        ClosureStrategy::ProportionalByLength,
    );
    let solved = p.push_closure(y3, Some(y), o0, Some(o), ClosureStrategy::Batch);
    p.closures[0].archived = Some(ClosureEnd::A);
    assert_valid(&p);
    assert_eq!(shown(&p, y)[3], "K1");
    let report = ok(p.combine_lines(k, o, &opts(CombinePick::Kept, LineEnd::End, LineEnd::Start)));
    assert_valid(&p);
    assert_eq!(report.closures_replaced.len(), 1);
    assert_eq!(report.closures_replaced[0].dropped.id, legacy);
    assert!(p.closures.iter().all(|c| c.id != legacy));
    let stays = p.closures.iter().find(|c| c.id == solved).unwrap();
    assert_eq!(stays.archive(), Some((y3, k1)));
    assert_eq!(shown(&p, y)[3], "K1");
}

/// RS 4.4 shared join where neither line is native (a third line X is):
/// the record naming the kept line keeps naming the combined line (it
/// still shows the junction through it, and Detach still gives that
/// station back), the record naming the absorbed line becomes history, and
/// A3 and A4 hold.
#[test]
fn a_shared_join_named_by_two_records_keeps_the_kept_lines() {
    let mut p = empty();
    let x = line(&mut p, "X", run("x", 0.0, 10.0, 2));
    let k = line_at(&mut p, "K", [-20.0, 10.0], run("k", 90.0, 10.0, 2));
    let o = line_at(&mut p, "O", [5.0, 30.0], run("o", 90.0, 10.0, 2));
    name_line(&mut p, x, "X", 0);
    name_line(&mut p, k, "K", 0);
    name_line(&mut p, o, "O", 0);
    let (j, k2) = (st(&p, x, 1), st(&p, k, 2));
    ok_op(p.merge_stations_auto(k2, j, j));
    let o0 = st(&p, o, 0);
    ok_op(p.merge_stations_auto(o0, j, j));
    assert_valid(&p);
    assert!(!p.is_native(j, k) && !p.is_native(j, o) && p.is_native(j, x));
    ok(p.combine_lines(k, o, &opts(CombinePick::Kept, LineEnd::End, LineEnd::Start)));
    assert_valid(&p);
    let records = &p.stations[&j].archived;
    let of = |id: u32| records.iter().find(|r| r.id == id).unwrap();
    assert_eq!(of(k2).lines, vec![k]);
    assert!(of(o0).is_history());
    assert_eq!(shown(&p, k)[2], "X1");
}

/// RS 4.4: the prefix plan renames a junction of the kept line, and its new
/// name repeats on a third line; rule L letters the station shown on fewer
/// lines (the third line's own), never the junction, and the report says
/// so.
#[test]
fn a_renamed_junction_letters_the_third_lines_station_by_rule_l() {
    let mut p = empty();
    let k = line(&mut p, "K", run("k", 90.0, 10.0, 2));
    let o = line_at(&mut p, "O", [20.0, 0.0], run("o", 0.0, 10.0, 2));
    let k1 = st(&p, k, 1);
    let x = line_from(&mut p, "X", k1, run("x", 180.0, 5.0, 1));
    let x1 = st(&p, x, 1);
    p.station_mut(x1).unwrap().name = "A1".to_string();
    assert_valid(&p);
    let report = ok(p.combine_lines(k, o, &opts(CombinePick::Kept, LineEnd::End, LineEnd::Start)));
    assert_valid(&p);
    assert_eq!(p.stations[&k1].name, "A1", "the prefix plan's name");
    assert_eq!(shown(&p, x), ["A1", "A1a"]);
    let lettered = &report.identities.lettered;
    assert_eq!(lettered.len(), 1);
    assert_eq!((lettered[0].station, lettered[0].other), (x1, k1));
}

fn ok_op<T>(
    result: Result<super::super::OpOutcome<T>, super::super::OpError>,
) -> super::super::OpOutcome<T> {
    match result {
        Ok(outcome) => outcome,
        Err(error) => panic!("op refused: {error}"),
    }
}

/// M-P1-2 on the Combine join: each join station is archived by a closure
/// of its own line, so the joined node would be archived twice (C1); the
/// normalisation keeps the earlier closure's archive and reports the other.
#[test]
fn a_join_of_two_archived_ends_keeps_the_earlier_archive() {
    let mut p = empty();
    let k = line(&mut p, "K", run("k", 90.0, 10.0, 2));
    let o = line_at(&mut p, "O", [20.0, 0.0], run("o", 0.0, 10.0, 2));
    name_line(&mut p, k, "K", 0);
    name_line(&mut p, o, "O", 0);
    let (k0, k2, o0, o2) = (st(&p, k, 0), st(&p, k, 2), st(&p, o, 0), st(&p, o, 2));
    let first = ok_op(p.create_closure(
        k2,
        Some(k),
        k0,
        Some(k),
        ClosureStrategy::Batch,
        Some(k0),
        &[],
    ))
    .value
    .closure
    .id;
    let second = ok_op(p.create_closure(
        o0,
        Some(o),
        o2,
        Some(o),
        ClosureStrategy::Batch,
        Some(o2),
        &[],
    ))
    .value
    .closure
    .id;
    assert_eq!(shown(&p, k), ["K0", "K1", "K0"]);
    assert_eq!(shown(&p, o), ["O2", "O1", "O2"]);
    let report = ok(p.combine_lines(k, o, &opts(CombinePick::Kept, LineEnd::End, LineEnd::Start)));
    assert_valid(&p);
    assert_eq!(report.identities.unarchived, vec![second]);
    assert_eq!(p.shown(k2), k0);
    assert!(p
        .closures
        .iter()
        .any(|c| c.id == first && c.archive() == Some((k2, k0))));
    assert_eq!(shown(&p, k), ["K0", "K1", "K0", "O1", "O2"]);
}

/// Model review finding 3: at a co-located join whose other join station
/// O1 is also on a third line T, the join archives O1 with T (RS 4.4: its
/// native lines but the absorbed one), so T shows K2 from then on and O1's
/// comment is hidden with it; the comment pick (here Other) does not apply,
/// since O1 does not become history. Nothing said so. The report now names
/// O1's record (`join_archived`, on the wire too) and its hidden comment.
/// Injection: set `join_archived` to `None` in `run_combine`.
#[test]
fn a_join_station_kept_for_a_third_line_is_reported() {
    let mut p = empty();
    let k = line_at(&mut p, "K", [0.0, 0.0], run("k", 90.0, 10.0, 2));
    let o = line_at(&mut p, "O", [30.0, 0.0], run("o", 270.0, 10.0, 1));
    name_line(&mut p, k, "K", 0);
    name_line(&mut p, o, "O", 0);
    let (k2, o1) = (st(&p, k, 2), st(&p, o, 1));
    let t = line_from(&mut p, "T", o1, run("t", 0.0, 5.0, 1));
    name_line(&mut p, t, "T", 1);
    p.station_mut(k2).unwrap().comment = Some("kept note".to_string());
    p.station_mut(o1).unwrap().comment = Some("other note".to_string());
    assert_valid(&p);
    let before = p.clone();
    let report = ok(p.combine_lines(k, o, &opts(CombinePick::Other, LineEnd::End, LineEnd::End)));
    assert_valid(&p);
    let archived = report.join_archived.clone().unwrap();
    assert_eq!((archived.id, archived.lines.clone()), (o1, vec![t]));
    assert_eq!(archived.comment.as_deref(), Some("other note"));
    assert_eq!(
        p.stations[&k2].comment.as_deref(),
        Some("kept note"),
        "the pick does not apply"
    );
    assert_eq!(shown(&p, t)[0], "K2");
    let hidden: Vec<(u32, &str)> = report
        .identities
        .hidden
        .iter()
        .map(|h| (h.station, h.comment.as_str()))
        .collect();
    assert_eq!(hidden, [(o1, "other note")]);
    let plan = before.combine_plan_wire(&report);
    assert_eq!(plan.join_archived.map(|r| r.lines), Some(vec![t]));
}

/// Model review finding 1 at a Combine join: the other line's join station
/// O2 is a loop end (its closure shows O0), and the kept K2 is kept. The
/// fold moved the closure's archive onto the joined node, which then showed
/// O0 on both lines, so K2 was shown nowhere. The closure now drops its
/// archive (RS 1.3) and the report names it. Injection: drop the
/// `unarchive_for_keep` call in `run_combine`.
#[test]
fn a_join_shows_the_kept_join_station_over_a_loop_end() {
    let mut p = empty();
    let k = line_at(&mut p, "K", [0.0, 0.0], run("k", 90.0, 10.0, 2));
    let o = line_at(&mut p, "O", [40.0, 0.0], run("o", 270.0, 10.0, 2));
    name_line(&mut p, k, "K", 0);
    name_line(&mut p, o, "O", 0);
    let (k2, o0, o2) = (st(&p, k, 2), st(&p, o, 0), st(&p, o, 2));
    let id = p.push_closure(o2, Some(o), o0, Some(o), ClosureStrategy::Batch);
    p.closures[0].archived = Some(ClosureEnd::A);
    assert_valid(&p);
    assert_eq!(p.shown(o2), o0);
    let report = ok(p.combine_lines(k, o, &opts(CombinePick::Kept, LineEnd::End, LineEnd::End)));
    assert_valid(&p);
    assert_eq!(p.shown(k2), k2, "the kept join station is shown");
    assert!(report.identities.unarchived.contains(&id));
    assert!(p.closures.iter().all(|c| c.archived.is_none()));
}

/// RS-FX5 ("dotted slots don't collide") in Combine's prefix plan: K's start
/// is merged onto Main's 12, kept, so K shows a dotted "12" there; O ends
/// at its own native "12". Combining K and O end to start, the combined line
/// shows both "12"s (one dotted), so the plan sees no collision and renames
/// nothing; before RS-FX5 the dotted name counted and both lines were
/// prefixed (`A0`.., `B12`). A native repeat still prefixes: O's "1" against
/// K's "1" once K's own 1 is there. Injection: build the plan's name lists
/// from every slot and the first combine prefixes again.
#[test]
fn a_dotted_name_causes_no_combine_prefix() {
    let mut p = empty();
    let main = line_at(&mut p, "Main", [0.0, 0.0], run("m", 90.0, 10.0, 13));
    let k = line_at(&mut p, "K", [300.0, 300.0], run("k", 0.0, 5.0, 2));
    let k2 = st(&p, k, 2);
    let o = line_from(&mut p, "O", k2, run("o", 0.0, 5.0, 2));
    name_line(&mut p, main, "", 0);
    name_line(&mut p, k, "", 0);
    for (i, name) in ["y", "12"].into_iter().enumerate() {
        let s = st(&p, o, i + 1);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    let (k0, m12) = (st(&p, k, 0), st(&p, main, 12));
    merge(&mut p, k0, m12);
    assert_valid(&p);
    assert_eq!(shown(&p, k), ["12", "1", "2"]);
    assert!(!p.is_native_slot_of(m12, k), "K's start is dotted");
    let before = p.clone();
    let report = ok(p.combine_lines(k, o, &opts(CombinePick::Kept, LineEnd::End, LineEnd::Start)));
    assert_valid(&p);
    assert!(
        report.station_renames.is_none(),
        "{:?}",
        report.station_renames
    );
    assert_eq!(shown(&p, k), ["12", "1", "2", "y", "12"]);
    assert!(p.line(o).is_none(), "O is combined into K");
    assert!(report.identities.lettered.is_empty());
    assert_eq!(shown(&p, main)[12], "12", "Main's 12 is untouched");
    undo_is_exact(&before, &p);

    // A native repeat still prefixes: O's middle station named like K's 1.
    let mut q = before;
    let o1 = st(&q, o, 1);
    q.station_mut(o1).unwrap().name = "1".to_string();
    let report = ok(q.combine_lines(k, o, &opts(CombinePick::Kept, LineEnd::End, LineEnd::Start)));
    assert_valid(&q);
    assert!(report.station_renames.is_some());
    let names = shown(&q, k);
    assert_eq!(names[0], "12", "the dotted join keeps its name");
    assert_ne!(names[1], names[3], "{names:?}");
}

/// Main (0, 1, 2) and Side (1, 3, 4) with starts merged keeping Main's 0 and
/// co-located ends: combining tears the shared start, restores Side's archived
/// 1 and hides it behind the tear closure before prefix planning, so preview
/// and execution both report no renames and the hidden end keeps "1".
#[test]
fn combine_tear_does_not_prefix_hidden_end_or_disagree_with_preview() {
    let mut p = empty();
    // Main runs 20 m east: (0,0) -> (10,0) -> (20,0), named 0, 1, 2.
    let main = line_at(&mut p, "Main", [0.0, 0.0], run("m", 90.0, 10.0, 2));
    // Side starts at (0,0), goes north 10 m, then SE to (20,0), named 1, 3, 4.
    let side = line_at(
        &mut p,
        "Side",
        [0.0, 0.0],
        vec![
            flat_u(0.0, 10.0, "s0"),
            flat_u(
                (20.0_f64).atan2(-10.0).to_degrees().rem_euclid(360.0),
                20.0_f64.hypot(10.0),
                "s1",
            ),
        ],
    );
    for (idx, name) in ["0", "1", "2"].into_iter().enumerate() {
        let s = st(&p, main, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    for (idx, name) in ["1", "3", "4"].into_iter().enumerate() {
        let s = st(&p, side, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    let (m0, s0) = (st(&p, main, 0), st(&p, side, 0));
    merge(&mut p, s0, m0);
    assert_valid(&p);

    let candidate = p
        .combine_candidate_joining(
            main,
            side,
            Some(CombineJoinEnds {
                kept: LineEnd::End,
                other: LineEnd::End,
            }),
        )
        .unwrap();
    assert_eq!(candidate.blocked_reason, None);
    assert!(
        candidate.plan_keeping_a.station_renames.is_none(),
        "preview promises no renames: {:?}",
        candidate.plan_keeping_a.station_renames
    );

    let before = p.clone();
    let report = ok(p.combine_lines(
        main,
        side,
        &opts(CombinePick::Kept, LineEnd::End, LineEnd::End),
    ));
    assert_valid(&p);
    assert_eq!(report.station_renames, None);
    assert_eq!(shown(&p, main), ["0", "1", "2", "3", "0"]);

    let hidden_end = *p.line_stations(main).unwrap().last().unwrap();
    assert_eq!(hidden_end, s0, "Side's archived start station was restored");
    assert_eq!(
        p.stations[&hidden_end].name, "1",
        "hidden loop end keeps its original name instead of B1"
    );
    let tear = closure_between(&p, m0, hidden_end);
    assert_eq!(tear.archive(), Some((hidden_end, m0)));
    let removal = p.closure_removal(tear.id).unwrap();
    assert_eq!(removal.collisions.len(), 1);
    assert_eq!(removal.collisions[0].station, hidden_end);
    assert_eq!(removal.collisions[0].from, "1");
    assert_eq!(removal.identity, Some((hidden_end, "1a".to_string(), None)));
    undo_is_exact(&before, &p);

    // When the remaining native names do not include "1", removing the tear
    // closure directly restores "1" with no conflicts.
    let mut disjoint = before;
    let m1 = st(&disjoint, main, 1);
    disjoint.station_mut(m1).unwrap().name = "5".to_string();
    let report = ok(disjoint.combine_lines(
        main,
        side,
        &opts(CombinePick::Kept, LineEnd::End, LineEnd::End),
    ));
    assert_valid(&disjoint);
    assert_eq!(report.station_renames, None);
    assert_eq!(shown(&disjoint, main), ["0", "5", "2", "3", "0"]);
    let tear = closure_between(&disjoint, m0, s0);
    let disjoint_removal = disjoint.closure_removal(tear.id).unwrap();
    assert!(disjoint_removal.collisions.is_empty());
    assert_eq!(disjoint_removal.identity, Some((s0, "1".to_string(), None)));
    ok_op(disjoint.remove_closure(tear.id, &[]));
    assert_valid(&disjoint);
    assert_eq!(shown(&disjoint, main), ["0", "5", "2", "3", "1"]);
}

/// Main (0, 1, 2) and Side (1, 2, 4) with starts merged keeping Main's 0:
/// Side's visible native "2" collides with Main's "2", so preview and
/// execution prefix only the visible native stations (Main 0..2 -> A0..A2,
/// Side 2 -> B2) while the hidden loop end keeps "1" for Remove Closure.
#[test]
fn real_collision_prefixes_visible_only_and_preserves_hidden_name() {
    let mut p = empty();
    let main = line_at(&mut p, "Main", [0.0, 0.0], run("m", 90.0, 10.0, 2));
    let side = line_at(
        &mut p,
        "Side",
        [0.0, 0.0],
        vec![
            flat_u(0.0, 10.0, "s0"),
            flat_u(
                (20.0_f64).atan2(-10.0).to_degrees().rem_euclid(360.0),
                20.0_f64.hypot(10.0),
                "s1",
            ),
        ],
    );
    for (idx, name) in ["0", "1", "2"].into_iter().enumerate() {
        let s = st(&p, main, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    for (idx, name) in ["1", "2", "4"].into_iter().enumerate() {
        let s = st(&p, side, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    let (m0, s0) = (st(&p, main, 0), st(&p, side, 0));
    merge(&mut p, s0, m0);
    assert_valid(&p);

    let candidate = p
        .combine_candidate_joining(
            main,
            side,
            Some(CombineJoinEnds {
                kept: LineEnd::End,
                other: LineEnd::End,
            }),
        )
        .unwrap();
    let preview = candidate.plan_keeping_a.station_renames.clone().unwrap();
    let other_preview = preview.other.as_ref().unwrap();
    assert_eq!(other_preview.count, 1);
    assert_eq!(other_preview.first_from, "2");
    assert_eq!(other_preview.first_to, "B2");

    let report = ok(p.combine_lines(
        main,
        side,
        &opts(CombinePick::Kept, LineEnd::End, LineEnd::End),
    ));
    assert_valid(&p);
    assert_eq!(
        report.station_renames,
        candidate.plan_keeping_a.station_renames
    );
    assert_eq!(shown(&p, main), ["A0", "A1", "A2", "B2", "A0"]);
    assert_eq!(
        p.stations[&s0].name, "1",
        "archived loop end keeps original name 1"
    );

    let tear = closure_between(&p, m0, s0);
    ok_op(p.remove_closure(tear.id, &[]));
    assert_valid(&p);
    assert_eq!(shown(&p, main), ["A0", "A1", "A2", "B2", "1"]);
}

/// When the torn line is the junction's only native line, tearing keeps S0 on
/// Side and restores Main's archived "0" behind the tear closure. Archiving
/// Main's "0" before prefix planning stops it from colliding with Side's
/// native "0", so preview and execution leave names unprefixed and Remove
/// Closure sees "0" colliding with Side's "0" ("0a").
#[test]
fn case2_tear_hides_kept_lines_restored_end_before_prefixing() {
    let mut p = empty();
    let main = line_at(&mut p, "Main", [0.0, 0.0], run("m", 90.0, 10.0, 2));
    let side = line_at(
        &mut p,
        "Side",
        [0.0, 0.0],
        vec![
            flat_u(0.0, 10.0, "s0"),
            flat_u(
                (20.0_f64).atan2(-10.0).to_degrees().rem_euclid(360.0),
                20.0_f64.hypot(10.0),
                "s1",
            ),
        ],
    );
    for (idx, name) in ["0", "1", "2"].into_iter().enumerate() {
        let s = st(&p, main, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    for (idx, name) in ["S0", "0", "4"].into_iter().enumerate() {
        let s = st(&p, side, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    let (m0, s0) = (st(&p, main, 0), st(&p, side, 0));
    merge(&mut p, m0, s0);
    assert_valid(&p);

    let candidate = p
        .combine_candidate_joining(
            main,
            side,
            Some(CombineJoinEnds {
                kept: LineEnd::End,
                other: LineEnd::End,
            }),
        )
        .unwrap();
    assert_eq!(candidate.plan_keeping_a.station_renames, None);

    let report = ok(p.combine_lines(
        main,
        side,
        &opts(CombinePick::Kept, LineEnd::End, LineEnd::End),
    ));
    assert_valid(&p);
    assert_eq!(report.station_renames, None);
    assert_eq!(shown(&p, main), ["S0", "1", "2", "0", "S0"]);
    assert_eq!(p.stations[&m0].name, "0");
    let tear = closure_between(&p, m0, s0);
    assert_eq!(tear.archive(), Some((m0, s0)));
    let removal = p.closure_removal(tear.id).unwrap();
    assert_eq!(removal.collisions.len(), 1);
    assert_eq!(removal.collisions[0].station, m0);
    assert_eq!(removal.collisions[0].from, "0");
    assert_eq!(removal.identity, Some((m0, "0a".to_string(), None)));
}

/// Reversing the other line on an end-to-end combine reports its rename span
/// in the line's pre-combine chain order.
#[test]
fn reversed_other_line_reports_pre_reversal_order() {
    let mut p = empty();
    let main = line_at(&mut p, "Main", [0.0, 0.0], run("m", 90.0, 10.0, 2));
    let side = line_at(&mut p, "Side", [20.0, 20.0], run("s", 180.0, 10.0, 2));
    for (idx, name) in ["0", "1", "2"].into_iter().enumerate() {
        let s = st(&p, main, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    for (idx, name) in ["0", "3", "4"].into_iter().enumerate() {
        let s = st(&p, side, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    assert_valid(&p);

    let candidate = p
        .combine_candidate_joining(
            main,
            side,
            Some(CombineJoinEnds {
                kept: LineEnd::End,
                other: LineEnd::End,
            }),
        )
        .unwrap();
    let other = candidate
        .plan_keeping_a
        .station_renames
        .as_ref()
        .and_then(|r| r.other.as_ref())
        .unwrap();
    assert_eq!(
        (
            other.first_from.as_str(),
            other.first_to.as_str(),
            other.last_from.as_str(),
            other.last_to.as_str(),
        ),
        ("0", "B0", "3", "B3")
    );

    let report = ok(p.combine_lines(
        main,
        side,
        &opts(CombinePick::Kept, LineEnd::End, LineEnd::End),
    ));
    assert_valid(&p);
    assert_eq!(
        report.station_renames,
        candidate.plan_keeping_a.station_renames
    );
    assert_eq!(shown(&p, main), ["A0", "A1", "A2", "B3", "B0"]);
}

/// Shared native junction (branched line): Main (0, 1, 2) and Side branched
/// from Main's 0 with stations (0, 3, 4) and co-located ends. Archiving the
/// fresh tear copy before prefix planning avoids false A/B prefixes and keeps
/// "0" on the hidden copy.
#[test]
fn case3_shared_native_start_keeps_disjoint_names() {
    let mut p = empty();
    let main = line_at(&mut p, "Main", [0.0, 0.0], run("m", 90.0, 10.0, 2));
    let m0 = st(&p, main, 0);
    let side = line_from(
        &mut p,
        "Side",
        m0,
        vec![
            flat_u(0.0, 10.0, "s0"),
            flat_u(
                (20.0_f64).atan2(-10.0).to_degrees().rem_euclid(360.0),
                20.0_f64.hypot(10.0),
                "s1",
            ),
        ],
    );
    for (idx, name) in ["0", "1", "2"].into_iter().enumerate() {
        let s = st(&p, main, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    for (idx, name) in [(1, "3"), (2, "4")] {
        let s = st(&p, side, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    assert_valid(&p);

    let candidate = p
        .combine_candidate_joining(
            main,
            side,
            Some(CombineJoinEnds {
                kept: LineEnd::End,
                other: LineEnd::End,
            }),
        )
        .unwrap();
    assert_eq!(candidate.plan_keeping_a.station_renames, None);

    let report = ok(p.combine_lines(
        main,
        side,
        &opts(CombinePick::Kept, LineEnd::End, LineEnd::End),
    ));
    assert_valid(&p);
    assert_eq!(report.station_renames, None);
    assert_eq!(shown(&p, main), ["0", "1", "2", "3", "0"]);

    let fresh = *p.line_stations(main).unwrap().last().unwrap();
    assert_ne!(fresh, m0);
    assert_eq!(
        p.stations[&fresh].name, "0",
        "hidden copy keeps original name 0 instead of B0"
    );
    let tear = closure_between(&p, m0, fresh);
    assert_eq!(tear.archive(), Some((fresh, m0)));
}

/// A torn foreign join station restores an archived station `jo` whose name
/// ("3") matches a surviving native station on `other`. Because `jo` is
/// excluded by station id (not by name string), both the prefix plan and the
/// rename report still include the surviving "3" and prefix it to "B3".
#[test]
fn torn_foreign_join_name_does_not_mask_surviving_station_with_same_name() {
    let mut p = empty();
    // Main runs east (0,0) -> (10,0) -> (20,0), named 0, 1, 3.
    let main = line_at(&mut p, "Main", [0.0, 0.0], run("m", 90.0, 10.0, 2));
    let m0 = st(&p, main, 0);
    // Bridge connects Main's start north to (0,10) -> east to (20,10) -> south
    // to (20,0), so its end X is co-located with Main's end (20,0).
    let bridge = line_from(
        &mut p,
        "Bridge",
        m0,
        vec![
            flat_u(0.0, 10.0, "br0"),
            flat_u(90.0, 20.0, "br1"),
            flat_u(180.0, 10.0, "br2"),
        ],
    );
    name_line(&mut p, bridge, "X", 1);
    let x = st(&p, bridge, 3);
    // Side starts at (20,0) and runs east to (30,0), with start "3" and end "5".
    let side = line_at(&mut p, "Side", [20.0, 0.0], run("s", 90.0, 10.0, 1));
    let (s0, s1) = (st(&p, side, 0), st(&p, side, 1));
    p.station_mut(s0).unwrap().name = "3".to_string();
    // Merge Side's start onto Bridge's X keeping X: Side's archived start is "3".
    merge(&mut p, s0, x);
    // Now Side's slot 0 is foreign (shows X3), so naming slot 1 "3" is valid.
    p.station_mut(s1).unwrap().name = "3".to_string();
    for (idx, name) in ["0", "1", "3"].into_iter().enumerate() {
        let s = st(&p, main, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    assert_valid(&p);

    // Combining Main::End and Side::Start tears Side off X (restoring s0 "3"
    // as Side's join station `jo`). Surviving s1 ("3") collides with Main's "3".
    let candidate = p
        .combine_candidate_joining(
            main,
            side,
            Some(CombineJoinEnds {
                kept: LineEnd::End,
                other: LineEnd::Start,
            }),
        )
        .unwrap();
    let preview = candidate.plan_keeping_a.station_renames.clone().unwrap();
    let other_preview = preview.other.as_ref().unwrap();
    assert_eq!(other_preview.count, 1);
    assert_eq!(other_preview.first_from, "3");
    assert_eq!(other_preview.first_to, "B3");

    let report = ok(p.combine_lines(
        main,
        side,
        &opts(CombinePick::Kept, LineEnd::End, LineEnd::Start),
    ));
    assert_valid(&p);
    assert_eq!(
        report.station_renames,
        candidate.plan_keeping_a.station_renames
    );
    assert_eq!(shown(&p, main), ["A0", "A1", "A3", "B3"]);
}

/// When a one-shot side line's tear closure is later dropped because another
/// closure puts it across one shot, preview and execution still match: the
/// dropped closure is reported and the newly visible station is suffixed so
/// the combined line stays valid.
#[test]
fn tear_closure_removed_across_one_shot_matches_preview_and_stays_valid() {
    let mut p = empty();
    let main = line_at(&mut p, "Main", [0.0, 0.0], run("m", 90.0, 10.0, 2));
    let side = line_at(&mut p, "Side", [0.0, 0.0], run("s", 90.0, 20.0, 1));
    for (idx, name) in ["0", "1", "2"].into_iter().enumerate() {
        let s = st(&p, main, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    for (idx, name) in ["1", "4"].into_iter().enumerate() {
        let s = st(&p, side, idx);
        p.station_mut(s).unwrap().name = name.to_string();
    }
    let (m0, m2) = (st(&p, main, 0), st(&p, main, 2));
    let s0 = st(&p, side, 0);
    merge(&mut p, s0, m0);
    p.push_closure(m0, Some(main), m2, Some(main), ClosureStrategy::Batch);
    assert_valid(&p);

    let candidate = p
        .combine_candidate_joining(
            main,
            side,
            Some(CombineJoinEnds {
                kept: LineEnd::End,
                other: LineEnd::End,
            }),
        )
        .unwrap();
    assert_eq!(candidate.plan_keeping_a.station_renames, None);
    assert_eq!(
        candidate
            .plan_keeping_a
            .closures_removed_across_one_shot
            .len(),
        1
    );

    let report = ok(p.combine_lines(
        main,
        side,
        &opts(CombinePick::Kept, LineEnd::End, LineEnd::End),
    ));
    assert_valid(&p);
    assert_eq!(report, candidate.plan_keeping_a);
    assert_eq!(shown(&p, main), ["0", "1", "2", "1a"]);
}
