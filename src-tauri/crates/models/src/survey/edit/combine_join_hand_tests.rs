//! Whose hand move the joined station of a combine keeps. A zero datum, a GPS
//! fix or the piece's placement holds the station it is on as shown, so giving
//! that station the other line's hand move would carry everything placed from
//! it along by the difference of the two.
//!
//! K and O end side by side: their shots end on one point, and each line shows
//! its end away from that point by its own hand move. Joining them has nothing
//! to move but one of the two ends.

use crate::config::ClosureAdjustmentConfig;
use crate::{
    local_to_gps, CombineJoinEnds, CombineJoinKind, CombineLinesOptions, CombinePick,
    KeptMovesReason, LineEnd, LineId, ShotData, StationId, StationRef,
};

use super::super::test_helpers::gps;
use super::super::{ClosureStrategy, EditContext, Placement, Project, ZeroDatum};
use super::edit_test_helpers::{assert_valid, empty, flat_u, line_at, line_from, merge, near, ok};
use super::edit_test_helpers::{st, xy};
use super::{CombineReport, JoinOffsetHeld, TornTie, TornTieReason};

type Xy = [f64; 2];
type Hand = [f64; 3];

const START: LineEnd = LineEnd::Start;
const END: LineEnd = LineEnd::End;
const PAIRS: [(LineEnd, LineEnd); 4] = [(START, START), (START, END), (END, START), (END, END)];
const NONE: Hand = [0.0, 0.0, 0.0];
/// Positions agree within this: the float dust a combine may leave.
const TOL: f64 = 3e-6;
/// Hand moves under the side-by-side tolerance, well over it, and the most an
/// old version stored.
const SIZES: [(&str, Hand); 3] = [
    ("0.8 mm", [0.0005, -0.0006, 0.0]),
    ("0.3 m", [0.21, -0.2142, 0.1]),
    ("0.5 m", [-0.4, 0.3, -0.2]),
];

/// What holds the survey.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Held {
    /// A zero datum on K's join station, O a free piece.
    DatumOnK,
    /// A zero datum on O's join station, K a free piece.
    DatumOnO,
    /// A zero datum past O's far end, K a free piece.
    DatumPastO,
    /// The same, and a GPS fix on O's join station.
    FixOnO,
    /// No datum: K and O close a loop, one piece placed at O's join station,
    /// with nothing the Closures Computed View solves before the combine.
    PlacedOnO,
    /// The same, with a closure it solves.
    PlacedOnOSolved,
    /// The loop held by a zero datum past K's far end, and a GPS fix on O's
    /// join station.
    FixOnOPastK,
}

const HELD: [Held; 7] = [
    Held::DatumOnK,
    Held::DatumOnO,
    Held::DatumPastO,
    Held::FixOnO,
    Held::PlacedOnO,
    Held::PlacedOnOSolved,
    Held::FixOnOPastK,
];

impl Held {
    fn one_piece(self) -> bool {
        matches!(
            self,
            Self::PlacedOnO | Self::PlacedOnOSolved | Self::FixOnOPastK
        )
    }

    /// Does something hold O's (else K's) join station as shown?
    fn on(self, o: bool) -> Option<KeptMovesReason> {
        match self {
            Self::DatumOnK => (!o).then_some(KeptMovesReason::ZeroDatum),
            Self::DatumOnO | Self::FixOnO | Self::FixOnOPastK => {
                o.then_some(KeptMovesReason::ZeroDatum)
            }
            Self::PlacedOnO | Self::PlacedOnOSolved => {
                o.then_some(KeptMovesReason::AdjustmentAnchor)
            }
            Self::DatumPastO => None,
        }
    }
}

/// K (line 1) and O (line 0) side by side, N past K's far end, M past O's.
struct Beside {
    p: Project,
    k: LineId,
    o: LineId,
    k_end: LineEnd,
    o_end: LineEnd,
}

fn flat(tag: &str, legs: &[(f64, f64)]) -> Vec<ShotData> {
    let shot = |(i, &(a, l)): (usize, &(f64, f64))| flat_u(a, l, &format!("{tag}-{i}"));
    legs.iter().enumerate().map(shot).collect()
}

fn pos(p: &Project, s: StationId) -> Xy {
    xy(&p.raw_positions(), s)
}

fn dist(a: Xy, b: Xy) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

/// Where the shots of a line with hand move `hand` at `s` end.
fn shots_end(p: &Project, s: StationId, hand: Hand) -> Xy {
    let [x, y] = pos(p, s);
    [x - hand[0], y - hand[1]]
}

fn end_index(p: &Project, line: LineId, end: LineEnd) -> usize {
    match end {
        START => 0,
        END => p.line(line).unwrap().shots.len(),
    }
}

fn far(end: LineEnd) -> LineEnd {
    match end {
        START => END,
        END => START,
    }
}

fn hand_move(p: &mut Project, line: LineId, station: StationId, hand: Hand) {
    if hand != NONE {
        p.line_mut(line).unwrap().hand_moves.insert(station, hand);
    }
}

/// A one-shot line from `from` to where `to` is.
fn bridge(p: &mut Project, name: &str, from: StationId, to: StationId) -> LineId {
    let (a, b) = (pos(p, from), pos(p, to));
    let azimuth = (b[0] - a[0]).atan2(b[1] - a[1]).to_degrees();
    let shots = flat(name, &[(azimuth.rem_euclid(360.0), dist(a, b))]);
    line_from(p, name, from, shots)
}

/// Move the free piece of `s` by `by`.
fn shift_piece(p: &mut Project, s: StationId, by: Xy) {
    let topology = p.topology_arc();
    let piece = topology.component_of(s);
    let placement = p
        .placements
        .iter_mut()
        .find(|x| topology.component_of(x.station) == piece)
        .unwrap();
    placement.x += by[0];
    placement.y += by[1];
}

/// A zero datum on `s` whose GPS is where the station is: it places a free
/// piece without moving it, and is a GPS fix in a piece that has a datum.
fn set_datum(p: &mut Project, s: StationId) {
    let origin = gps(20.0, -87.0);
    let at = if p.datums.is_empty() {
        origin
    } else {
        let [x, y] = pos(p, s);
        let (latitude, longitude) = local_to_gps(x, y, &origin).unwrap();
        gps(latitude, longitude)
    };
    let before = p.anchor_snapshot();
    p.push_datum(ZeroDatum::new(s, at));
    p.settle_anchors(&before, &EditContext::none());
    assert_valid(p);
}

/// The survey of [`Held`]. K's shots end `residual` from where O's do; `TK`
/// and `TO` start on K's and O's join station where `branches` asks.
fn beside(
    (k_end, o_end): (LineEnd, LineEnd),
    [hand_k, hand_o]: [Hand; 2],
    held: Held,
    residual: Xy,
    branches: [bool; 2],
) -> Beside {
    let mut p = empty();
    let o_legs = [(20.0, 4.0), (80.0, 6.0)];
    let o = line_at(&mut p, "O", [7.0, 3.0], flat("o", &o_legs));
    let k_legs = [(90.0, 10.0), (70.0, 5.0)];
    let k = line_at(&mut p, "K", [0.0, 0.0], flat("k", &k_legs));
    let end = |p: &Project, line, end| st(p, line, end_index(p, line, end));
    let (jk, jo) = (end(&p, k, k_end), end(&p, o, o_end));
    hand_move(&mut p, k, jk, hand_k);
    hand_move(&mut p, o, jo, hand_o);
    let (from, to) = (shots_end(&p, jk, hand_k), shots_end(&p, jo, hand_o));
    let by = [0, 1].map(|i| to[i] - from[i] + residual[i]);
    shift_piece(&mut p, jk, by);
    let (k_far, o_far) = (end(&p, k, far(k_end)), end(&p, o, far(o_end)));
    let m = line_from(&mut p, "M", o_far, flat("m", &[(45.0, 5.0), (90.0, 5.0)]));
    let n = line_from(&mut p, "N", k_far, flat("n", &[(0.0, 3.0)]));
    for (on, name, at) in [(branches[0], "TK", jk), (branches[1], "TO", jo)] {
        if on {
            line_from(&mut p, name, at, flat(name, &[(200.0, 3.0)]));
        }
    }
    let (m1, m2, n1) = (st(&p, m, 1), st(&p, m, 2), st(&p, n, 1));
    if held != Held::PlacedOnO {
        // A loop on M, 0.4 m open: the Closures Computed View solves it.
        let r_legs = [(0.0, 3.0), (90.0, 5.4), (180.0, 3.0)];
        let r = line_from(&mut p, "R", m1, flat("r", &r_legs));
        let r3 = st(&p, r, 3);
        p.push_closure(r3, Some(r), m2, Some(m), ClosureStrategy::Batch);
    }
    if held.one_piece() {
        let c = bridge(&mut p, "C", o_far, k_far);
        let c1 = st(&p, c, 1);
        merge(&mut p, k_far, c1);
        let [x, y] = pos(&p, jo);
        p.placements = vec![Placement { station: jo, x, y }];
    }
    let datums = match held {
        Held::DatumOnK => vec![jk],
        Held::DatumOnO => vec![jo],
        Held::DatumPastO => vec![m2],
        Held::FixOnO => vec![m2, jo],
        Held::PlacedOnO | Held::PlacedOnOSolved => vec![],
        Held::FixOnOPastK => vec![n1, jo],
    };
    for station in datums {
        set_datum(&mut p, station);
    }
    assert_valid(&p);
    let (at_k, at_o) = (shots_end(&p, jk, hand_k), shots_end(&p, jo, hand_o));
    let apart = dist(at_k, at_o);
    assert!(
        (apart - residual[0].hypot(residual[1])).abs() < 1e-9,
        "setup: the shots end {apart} m apart"
    );
    Beside {
        p,
        k,
        o,
        k_end,
        o_end,
    }
}

impl Beside {
    /// The kept and the other line with their join ends.
    fn sides(&self, keep_k: bool) -> [(LineId, LineEnd); 2] {
        let (k, o) = ((self.k, self.k_end), (self.o, self.o_end));
        if keep_k {
            [k, o]
        } else {
            [o, k]
        }
    }

    /// Combine as the dialog would: the command does what the menu planned.
    fn combine(&self, keep_k: bool, what: &str) -> (CombineReport, Project) {
        let [(kept, kept_end), (other, other_end)] = self.sides(keep_k);
        let join = Some(CombineJoinEnds {
            kept: kept_end,
            other: other_end,
        });
        let c = self.p.combine_candidate_joining(kept, other, join).unwrap();
        assert_eq!(c.blocked_reason, None, "{what}");
        assert_eq!(c.join_kind, CombineJoinKind::CoLocated, "{what}");
        let plan = if c.line_a == kept {
            &c.plan_keeping_a
        } else {
            &c.plan_keeping_b
        };
        let mut after = self.p.clone();
        let options = CombineLinesOptions {
            name: "Joined".to_string(),
            color: "#abcdef".to_string(),
            swap_lr: true,
            comment_pick: CombinePick::Kept,
            name_pick: CombinePick::Kept,
            join,
        };
        let report = ok(after.combine_lines(kept, other, &options));
        assert_eq!(&report, plan, "{what}: as planned");
        assert_valid(&after);
        (report, after)
    }

    /// The joined station after the combine.
    fn joined(&self, keep_k: bool, after: &Project) -> StationId {
        let [(kept, kept_end), (other, _)] = self.sides(keep_k);
        let before = match kept_end {
            START => self.p.line(other).unwrap().shots.len(),
            END => self.p.line(kept).unwrap().shots.len(),
        };
        after.line_stations(kept).unwrap()[before]
    }

    /// Every slot of the survey but the two join slots, with its station
    /// before and after the combine.
    fn others(&self, keep_k: bool, after: &Project) -> Vec<(StationRef, StationId, StationId)> {
        let [(kept, kept_end), (other, other_end)] = self.sides(keep_k);
        let (nk, no) = (
            end_index(&self.p, kept, END),
            end_index(&self.p, other, END),
        );
        let mut out = Vec::new();
        for line in self.p.lines() {
            for (i, &was) in self.p.line_stations(line.id).unwrap().iter().enumerate() {
                let join = [(kept, kept_end), (other, other_end)]
                    .iter()
                    .any(|&(l, end)| l == line.id && i == end_index(&self.p, l, end));
                if join {
                    continue;
                }
                let (host, index) = if line.id == kept {
                    (kept, if kept_end == END { i } else { i + no })
                } else if line.id == other {
                    let along = if kept_end == other_end { no - i } else { i };
                    (kept, if kept_end == END { along + nk } else { along })
                } else {
                    (line.id, i)
                };
                let now = after.line_stations(host).unwrap()[index];
                out.push((StationRef::new(line.id, i as u32), was, now));
            }
        }
        out
    }

    /// How far each slot of [`Self::others`] moves: in the Raw Data View, and
    /// in the Closures Computed View when what holds the survey held it there
    /// before too (a free piece only joins that view with the combine).
    fn moves(&self, keep_k: bool, held: Held, after: &Project) -> Vec<(StationRef, f64, f64)> {
        let config = ClosureAdjustmentConfig::default();
        let raw = (self.p.raw_positions(), after.raw_positions());
        let view = (
            self.p.adjusted_positions(&config),
            after.adjusted_positions(&config),
        );
        let topology = self.p.topology();
        let holding = if held == Held::DatumOnK {
            self.k
        } else {
            self.o
        };
        let piece = topology.component_of(st(&self.p, holding, 0));
        self.others(keep_k, after)
            .into_iter()
            .map(|(slot, was, now)| {
                let in_raw = dist(xy(&raw.0, was), xy(&raw.1, now));
                let in_view = if topology.component_of(was) == piece {
                    dist(view.0.xy(was).unwrap(), view.1.xy(now).unwrap())
                } else {
                    0.0
                };
                (slot, in_raw, in_view)
            })
            .collect()
    }
}

/// Every way to hold the survey, pairing of ends, size of hand move (on
/// either end or both) and kept line, with the ends' shots meeting exactly or
/// 0.5 mm apart: only a join station moves (and the side the residual moves,
/// by the residual), in both views, and the plan says whose hand move stays.
#[test]
fn only_a_join_station_moves_whatever_holds_the_survey() {
    let mut held_by_the_other = 0;
    for held in HELD {
        for pair in PAIRS {
            for (size, h) in SIZES {
                let both = [h, [-h[1], h[0], h[2]]];
                for (on, hands) in [("K", [h, NONE]), ("O", [NONE, h]), ("both", both)] {
                    for residual in [[0.0, 0.0], [0.0004, -0.0003]] {
                        for keep_k in [true, false] {
                            let what = format!(
                                "{held:?} {pair:?} {size} on {on}, residual {residual:?}, \
                                 keep K {keep_k}"
                            );
                            let b = beside(pair, hands, held, residual, [false, false]);
                            let (report, after) = b.combine(keep_k, &what);
                            check(&b, keep_k, held, hands, (&report, &after), &what);
                            held_by_the_other += usize::from(report.join_offset_held.is_some());
                        }
                    }
                }
            }
        }
    }
    assert!(held_by_the_other > 0, "a held join station decided");
}

fn check(
    b: &Beside,
    keep_k: bool,
    held: Held,
    [hand_k, hand_o]: [Hand; 2],
    (report, after): (&CombineReport, &Project),
    what: &str,
) {
    let [(kept, _), (other, _)] = b.sides(keep_k);
    let still = report.moving_line.is_none();
    assert_eq!(still, report.shift_m == 0.0, "{what}: {report:?}");
    assert!(report.shift_m < 6e-4, "{what}: {report:?}");
    // The residual itself, and what it does to the solve, is all that moves.
    let tol = if still { TOL } else { 6e-4 };
    for (slot, in_raw, in_view) in b.moves(keep_k, held, after) {
        assert!(in_raw < tol, "{what}: {slot:?} moved {in_raw} m");
        assert!(
            in_view < tol,
            "{what}: {slot:?} moved {in_view} m, adjusted"
        );
    }
    assert_eq!(report.moved_with_joined_station, None, "{what}");
    // The side that stays keeps its hand move, unless the other join station
    // holds the survey.
    let fixed = if report.moving_line == Some(kept) {
        other
    } else {
        kept
    };
    let loser = if fixed == b.k { b.o } else { b.k };
    let because = held.on(loser == b.o);
    let winner = if because.is_some() { loser } else { fixed };
    let hand = if winner == b.k { hand_k } else { hand_o };
    let joined = b.joined(keep_k, after);
    assert_eq!(after.line(kept).unwrap().hand(joined), hand, "{what}");
    let noted = report.join_offset_change_m.is_some();
    let want = because.filter(|_| noted).map(|because| JoinOffsetHeld {
        line: winner,
        because,
    });
    assert_eq!(report.join_offset_held, want, "{what}");
}

/// With branches on the join stations: the one on the end whose hand move
/// goes moves with the joined station, as the plan says, and nothing else
/// does. A GPS fix keeps its end, with the branch on it, as shown; but it
/// never moves a branch of the end that stays, so it gives way to one (and
/// then holds the joined station, with that branch, at its GPS).
#[test]
fn a_branch_on_the_end_that_moves_goes_with_it_and_nothing_else() {
    let hands = [SIZES[1].1, NONE];
    let gap = SIZES[1].1[0].hypot(SIZES[1].1[1]);
    for held in HELD {
        for branches in [[true, false], [false, true], [true, true]] {
            for keep_k in [true, false] {
                let what = format!("{held:?} branches {branches:?} keep K {keep_k}");
                let b = beside((END, START), hands, held, [0.0, 0.0], branches);
                let (report, after) = b.combine(keep_k, &what);
                let joined = report.moved_with_joined_station.as_ref();
                let carried = joined.map(|j| j.lines.clone()).unwrap_or_default();
                if let Some(joined) = joined {
                    assert!((joined.shift_m - gap).abs() < 1e-9, "{what}: {joined:?}");
                    let line = b.p.line(joined.line).unwrap();
                    assert!(line.stations().any(|s| s == joined.station), "{what}");
                    for &line in &joined.lines {
                        let start = b.p.line(line).unwrap().start;
                        assert_eq!(start, joined.station, "{what}: line {line} is on it");
                    }
                }
                let gives_way = held == Held::FixOnOPastK && keep_k && branches[0];
                assert!(!gives_way || report.join_offset_held.is_none(), "{what}");
                for (slot, in_raw, in_view) in b.moves(keep_k, held, &after) {
                    if carried.contains(&slot.line_id) {
                        assert!((in_raw - gap).abs() < TOL, "{what}: {slot:?} {in_raw}");
                    } else {
                        assert!(in_raw < TOL, "{what}: {slot:?} moved {in_raw} m");
                        assert!(
                            gives_way || in_view < TOL,
                            "{what}: {slot:?} moved {in_view} m, adjusted"
                        );
                    }
                }
            }
        }
    }
    // A fix on O's end with TO there, K kept and held: K's end moves, TO stays.
    let b = beside(
        (END, START),
        hands,
        Held::FixOnOPastK,
        [0.0, 0.0],
        [false, true],
    );
    let (report, _) = b.combine(true, "a fix under a branch");
    assert_eq!(report.moving_line, None);
    assert_eq!(report.moved_with_joined_station, None);
}

/// Worked by hand. K runs 10 m east to the origin, where its end is shown
/// 0.3 m further east; O starts at the origin under a zero datum and runs 8 m
/// north. Keeping K, its end goes onto the datum and nothing else moves.
#[test]
fn a_datum_on_the_other_end_keeps_the_survey_on_its_gps() {
    let mut p = empty();
    let k = line_at(&mut p, "K", [-10.0, 0.0], flat("k", &[(90.0, 10.0)]));
    let k_end = st(&p, k, 1);
    hand_move(&mut p, k, k_end, [0.3, 0.0, 0.0]);
    let o = line_at(&mut p, "O", [0.0, 0.0], flat("o", &[(0.0, 8.0)]));
    let o_start = st(&p, o, 0);
    set_datum(&mut p, o_start);
    near(pos(&p, k_end), [0.3, 0.0], 1e-12, "setup");
    let b = Beside {
        p,
        k,
        o,
        k_end: END,
        o_end: START,
    };
    let (report, after) = b.combine(true, "worked");
    let at = |i: usize| pos(&after, st(&after, k, i));
    near(at(0), [-10.0, 0.0], 1e-12, "K's start");
    near(at(1), [0.0, 0.0], 1e-12, "the joined station, on the datum");
    near(at(2), [0.0, 8.0], 1e-12, "O's end");
    assert!(after.lines().iter().all(|l| l.hand_moves.is_empty()));
    assert_eq!(report.moving_line, None);
    assert_eq!(report.join_offset_change_m, Some(0.3));
    let datum = KeptMovesReason::ZeroDatum;
    let held = JoinOffsetHeld {
        line: o,
        because: datum,
    };
    assert_eq!(report.join_offset_held, Some(held));
    let wire = b.p.combine_plan_wire(&report);
    let json = serde_json::to_value(&wire).unwrap();
    let want = serde_json::json!({ "line": o, "because": "zero_datum" });
    assert_eq!(json["join_offset_held"], want);
    // Keeping O, K's end is the one dropped anyway: nothing to explain.
    let (report, after) = b.combine(false, "worked, keep O");
    assert_eq!(report.join_offset_held, None);
    let json = serde_json::to_value(b.p.combine_plan_wire(&report)).unwrap();
    assert_eq!(json.get("join_offset_held"), None);
    near(
        pos(&after, st(&after, o, 0)),
        [-10.0, 0.0],
        1e-12,
        "K's start",
    );
}

/// One piece placed at O's start, where the combine leaves nothing for the
/// Closures Computed View to solve: O's first shot is 5 mm long, and its far
/// end is snapped to K's, so the junction torn there would tie the two ends
/// of that shot and is removed. No gauge decides, K's hand move stays, and
/// the piece is placed again by the joined station as shown.
#[test]
fn a_piece_placed_at_the_end_that_goes_stays_where_it_is() {
    let mut p = empty();
    let o_legs = [(90.0, 0.005), (0.0, 6.0)];
    let o = line_at(&mut p, "O", [0.0, 0.0], flat("o", &o_legs));
    let (jo, o1) = (st(&p, o, 0), st(&p, o, 1));
    let back = line_from(&mut p, "B", o1, flat("b", &[(180.0, 4.0)]));
    let b1 = st(&p, back, 1);
    let k = line_from(&mut p, "K", b1, flat("k", &[(270.0, 0.005), (0.0, 4.0)]));
    let jk = st(&p, k, 2);
    hand_move(&mut p, k, jk, [0.006, 0.0, 0.0]);
    p.push_closure(o1, Some(back), jk, Some(k), ClosureStrategy::Move);
    let [x, y] = pos(&p, jo);
    p.placements = vec![Placement { station: jo, x, y }];
    assert_valid(&p);
    near(shots_end(&p, jk, [0.006, 0.0, 0.0]), [x, y], 1e-9, "setup");
    let b = Beside {
        p,
        k,
        o,
        k_end: END,
        o_end: START,
    };
    let (report, after) = b.combine(true, "unsolved");
    assert_eq!(report.closures_removed_across_one_shot.len(), 1);
    assert_eq!(report.moving_line, None);
    let joined = b.joined(true, &after);
    assert!(
        !after.solve_hold(joined).unwrap().solved,
        "nothing to solve"
    );
    assert_eq!(after.line(k).unwrap().hand(joined), [0.006, 0.0, 0.0]);
    near(pos(&after, joined), pos(&b.p, jk), 1e-9, "K's end stays");
    for (slot, was, now) in b.others(true, &after) {
        near(pos(&after, now), pos(&b.p, was), 1e-9, &format!("{slot:?}"));
    }
}

/// Worked by hand. T starts on K's end, which is shown 0.3 m past K's shots,
/// and a zero datum past T places the survey: K's end is held as shown, by T.
/// O's start has a GPS fix, which only bends the Closures Computed View, so it
/// gives way: K keeps its hand move, and nothing but O's start moves.
#[test]
fn a_fix_gives_way_to_a_datum_that_holds_the_kept_end_as_shown() {
    let mut p = empty();
    let k = line_at(&mut p, "K", [-10.0, 0.0], flat("k", &[(90.0, 10.0)]));
    let (k0, k1) = (st(&p, k, 0), st(&p, k, 1));
    hand_move(&mut p, k, k1, [0.3, 0.0, 0.0]);
    let t = line_from(&mut p, "T", k1, flat("t", &[(90.0, 5.0)]));
    let o = line_at(&mut p, "O", [0.0, 0.0], flat("o", &[(0.0, 8.0)]));
    let (o0, o1) = (st(&p, o, 0), st(&p, o, 1));
    let c = bridge(&mut p, "C", k0, o1);
    let c1 = st(&p, c, 1);
    merge(&mut p, o1, c1);
    let t1 = st(&p, t, 1);
    set_datum(&mut p, t1);
    set_datum(&mut p, o0);
    let hand = [0.3, 0.0, 0.0];
    let (k_shots, o_start) = (shots_end(&p, k1, hand), pos(&p, o0));
    near(k_shots, o_start, 1e-9, "setup: K's shots end on O's start");
    let b = Beside {
        p,
        k,
        o,
        k_end: END,
        o_end: START,
    };
    let (report, after) = b.combine(true, "a fix against a datum");
    assert_eq!(report.moved_with_joined_station, None);
    assert_eq!(report.join_offset_held, None);
    let joined = b.joined(true, &after);
    assert_eq!(after.line(k).unwrap().hand(joined), hand);
    for (slot, was, now) in b.others(true, &after) {
        near(pos(&after, now), pos(&b.p, was), 1e-9, &format!("{slot:?}"));
    }
}

/// Worked by hand, at one shared station. O starts at the origin, where the
/// survey is placed, and runs 8 m north; K runs 10 m east and is merged onto
/// that start, so the station is O's own. K is shown 0.3 m past its shots
/// there. The shared station and K stay and O moves by the 0.3 m, whichever
/// line the station belongs to; keeping O, K is the one that moves.
#[test]
fn a_survey_placed_at_a_shared_join_station_stays_where_it_is() {
    for own in ["O", "K"] {
        for keep_k in [true, false] {
            let what = format!("{own}'s own station, keep K {keep_k}");
            let mut p = empty();
            let o = line_at(&mut p, "O", [0.0, 0.0], flat("o", &[(0.0, 8.0)]));
            let k = line_at(&mut p, "K", [-9.7, 0.0], flat("k", &[(90.0, 10.0)]));
            let (o0, k1) = (st(&p, o, 0), st(&p, k, 1));
            hand_move(&mut p, k, k1, [0.3, 0.0, 0.0]);
            shift_piece(&mut p, k1, [-0.6, 0.0]);
            let (goes, stays) = if own == "O" { (k1, o0) } else { (o0, k1) };
            merge(&mut p, goes, stays);
            p.placements = vec![Placement {
                station: stays,
                x: 0.0,
                y: 0.0,
            }];
            near(
                pos(&p, st(&p, k, 0)),
                [-10.3, 0.0],
                1e-9,
                "setup: K's start",
            );
            let (kept, other) = if keep_k { (k, o) } else { (o, k) };
            let options = CombineLinesOptions {
                name: "Joined".to_string(),
                color: "#abcdef".to_string(),
                swap_lr: true,
                comment_pick: CombinePick::Kept,
                name_pick: CombinePick::Kept,
                join: None,
            };
            let mut after = p.clone();
            let report = ok(after.combine_lines(kept, other, &options));
            assert_valid(&after);
            assert_eq!(report.moving_line, Some(other), "{what}");
            assert_eq!(report.kept_moves_because, None, "{what}");
            assert!((report.shift_m - 0.3).abs() < 1e-9, "{what}");
            let chain = after.line_stations(kept).unwrap();
            let at: Vec<Xy> = chain.iter().map(|&s| pos(&after, s)).collect();
            // K's start, the shared station, O's end, by which one is kept.
            let want = if keep_k {
                [[-10.3, 0.0], [0.0, 0.0], [-0.3, 8.0]]
            } else {
                [[-10.0, 0.0], [0.0, 0.0], [0.0, 8.0]]
            };
            for (at, want) in at.into_iter().zip(want) {
                near(at, want, 1e-9, &what);
            }
        }
    }
}

/// Worked by hand, at one shared station. O runs 10 m east from the placed
/// station, then 10 m north to K's end, shown 3 cm past K's shots; L closes a
/// loop with a snap (from O's corner or K's to the shared station, or from
/// O's corner to K's), so nothing is solved.
/// Moving O by the 3 cm would make that snap a closure (pulled apart, or
/// across the two sides), which the Closures Computed View solves, held at
/// O's start: K's side would shift there. So K is the one that moves, and O
/// stays in both views.
#[test]
fn a_snap_the_combine_would_open_keeps_the_side_the_view_is_held_at() {
    for (what, torn) in [("O to the join", 0), ("K to the join", 1), ("O to K", 1)] {
        let mut p = empty();
        let o_legs = [(90.0, 10.0), (0.0, 10.0)];
        let o = line_at(&mut p, "O", [0.0, 0.0], flat("o", &o_legs));
        let (o1, o2) = (st(&p, o, 1), st(&p, o, 2));
        let k_legs = [(90.0, 10.0), (90.0, 10.0)];
        let k = line_at(&mut p, "K", [-40.0, 0.0], flat("k", &k_legs));
        let (k1, k2) = (st(&p, k, 1), st(&p, k, 2));
        hand_move(&mut p, k, k2, [0.03, 0.0, 0.0]);
        merge(&mut p, k2, o2);
        let (from, l_legs, to, via) = match what {
            "O to the join" => (o1, [(90.0, 5.0), (0.0, 10.0), (270.0, 5.0)], o2, o),
            "K to the join" => (k1, [(180.0, 5.0), (90.0, 10.03), (0.0, 5.0)], o2, o),
            _ => (o1, [(270.0, 5.03), (0.0, 10.0), (270.0, 5.0)], k1, k),
        };
        let l = line_from(&mut p, "L", from, flat("l", &l_legs));
        let l3 = st(&p, l, 3);
        p.push_closure(l3, Some(l), to, Some(via), ClosureStrategy::Move);
        assert_valid(&p);
        near(pos(&p, l3), pos(&p, to), 1e-9, "setup: snapped");
        let config = ClosureAdjustmentConfig::default();
        let view = p.adjusted_positions(&config);
        let join = Some(CombineJoinEnds {
            kept: END,
            other: END,
        });
        let options = CombineLinesOptions {
            name: "Joined".to_string(),
            color: "#abcdef".to_string(),
            swap_lr: true,
            comment_pick: CombinePick::Kept,
            name_pick: CombinePick::Kept,
            join,
        };
        let mut after = p.clone();
        let report = ok(after.combine_lines(k, o, &options));
        assert_valid(&after);
        assert_eq!(report.moving_line, Some(k), "{what}");
        let anchor = KeptMovesReason::AdjustmentAnchor;
        assert_eq!(report.kept_moves_because, Some(anchor), "{what}");
        assert!((report.shift_m - 0.03).abs() < 1e-9, "{what}");
        assert_eq!(report.torn_ties.len(), torn, "{what}");
        let now = after.adjusted_positions(&config);
        for &s in p.line_stations(o).unwrap() {
            near(pos(&after, s), pos(&p, s), 1e-9, what);
        }
        // The view is held at O's start and does not shift there.
        let o0 = st(&p, o, 0);
        near(now.xy(o0).unwrap(), view.xy(o0).unwrap(), 1e-9, what);
        let k0 = st(&p, k, 0);
        let [x, y] = pos(&p, k0);
        near(pos(&after, k0), [x + 0.03, y], 1e-9, what);
    }
}

/// Worked by hand. O's start has a GPS fix; K's end, shown 0.3 m past its
/// shots, is snapped to a station of V. The fix keeps O's start as shown, so
/// K's end leaves the snap, which the plan names as pulled apart: an ordinary
/// closure from now on. Only K's end moves.
#[test]
fn a_fix_that_pulls_the_kept_end_off_a_snap_says_so() {
    let mut p = empty();
    let k = line_at(&mut p, "K", [-10.0, 0.0], flat("k", &[(90.0, 10.0)]));
    let (k0, k1) = (st(&p, k, 0), st(&p, k, 1));
    hand_move(&mut p, k, k1, [0.3, 0.0, 0.0]);
    let o = line_at(&mut p, "O", [0.0, 0.0], flat("o", &[(0.0, 8.0)]));
    let (o0, o1) = (st(&p, o, 0), st(&p, o, 1));
    let c = bridge(&mut p, "C", k0, o1);
    let c1 = st(&p, c, 1);
    merge(&mut p, o1, c1);
    let v_legs = [(180.0, 4.0), (90.0, 10.3), (0.0, 4.0)];
    let v = line_from(&mut p, "V", k0, flat("v", &v_legs));
    let v3 = st(&p, v, 3);
    near(pos(&p, v3), pos(&p, k1), 1e-9, "setup: snapped");
    p.push_closure(v3, Some(v), k1, Some(k), ClosureStrategy::Move);
    set_datum(&mut p, k0);
    set_datum(&mut p, o0);
    let b = Beside {
        p,
        k,
        o,
        k_end: END,
        o_end: START,
    };
    let (report, after) = b.combine(true, "a fix against a snap");
    let datum = KeptMovesReason::ZeroDatum;
    let held = report.join_offset_held.map(|h| (h.line, h.because));
    assert_eq!(held, Some((o, datum)));
    let apart = |t: &&TornTie| t.reason == TornTieReason::Moved;
    assert_eq!(report.torn_ties.iter().filter(apart).count(), 1);
    for (slot, was, now) in b.others(true, &after) {
        near(pos(&after, now), pos(&b.p, was), 1e-9, &format!("{slot:?}"));
    }
}
