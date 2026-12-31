//! The ruler's drawn path: each stretch names the part of the shot it covers,
//! in the direction of travel, and where it lies along the measurement. The
//! map counts its bands from these, so a stretch drawn whole, backwards or
//! with a gap in its distances miscounts the ruler. Fully synthetic data.

use crate::{LineId, PathShot, StationId};

use super::ops_test_helpers::{branch, free_line, ok, run};
use super::test_helpers::{at, flat, project};
use super::{ClosureStrategy, Project, RulerPoint};

/// (line, shot position, t_start, t_end, from_a_start, from_a_end)
type Stretch = (LineId, usize, f64, f64, f64, f64);

fn on_shot(line: LineId, index: usize, t: f64) -> RulerPoint {
    RulerPoint::OnShot { line, index, t }
}

fn path(p: &Project, a: RulerPoint, b: RulerPoint) -> (f64, Vec<PathShot>) {
    let along = p.along_line_between(&p.raw_positions(), a, b, false);
    (along.along_line.unwrap(), along.path_shots)
}

fn assert_path(p: &Project, from: RulerPoint, to: RulerPoint, expected: &[Stretch]) {
    let (total, shots) = path(p, from, to);
    assert_eq!(shots.len(), expected.len(), "{shots:?}");
    for (got, &(line, index, t_start, t_end, from_a_start, from_a_end)) in
        shots.iter().zip(expected)
    {
        let line_ref = p.lines().iter().find(|l| l.id == line).unwrap();
        assert_eq!((got.line_id, got.shot_id), (line, line_ref.shots[index].id));
        for (value, want) in [
            (got.t_start, t_start),
            (got.t_end, t_end),
            (got.from_a_start, from_a_start),
            (got.from_a_end, from_a_end),
        ] {
            assert!((value - want).abs() < 1e-9, "{got:?}, want {want}");
        }
    }
    assert!((shots.last().unwrap().from_a_end - total).abs() < 1e-9);
}

/// A runs east 4 x 10 m; B leaves A2 north 3 x 10 m.
fn tee() -> (Project, LineId, LineId) {
    let mut p = project();
    let a = free_line(&mut p, [0.0, 0.0], run(90.0, 4, 10.0));
    let a2 = at(&p, a, 2);
    let b = branch(&mut p, a2, run(0.0, 3, 10.0));
    (p, a, b)
}

const fn station(id: StationId) -> RulerPoint {
    RulerPoint::Station(id)
}

#[test]
fn a_shot_travelled_backwards_runs_from_its_far_end() {
    let (p, a, b) = tee();
    assert_path(
        &p,
        station(at(&p, b, 2)),
        station(at(&p, a, 4)),
        &[
            (b, 1, 1.0, 0.0, 0.0, 10.0),
            (b, 0, 1.0, 0.0, 10.0, 20.0),
            (a, 2, 0.0, 1.0, 20.0, 30.0),
            (a, 3, 0.0, 1.0, 30.0, 40.0),
        ],
    );
}

#[test]
fn an_end_partway_along_a_shot_covers_only_its_part() {
    let (p, a, _) = tee();
    assert_path(
        &p,
        on_shot(a, 0, 0.25),
        on_shot(a, 2, 0.5),
        &[
            (a, 0, 0.25, 1.0, 0.0, 7.5),
            (a, 1, 0.0, 1.0, 7.5, 17.5),
            (a, 2, 0.0, 0.5, 17.5, 22.5),
        ],
    );
    assert_path(
        &p,
        on_shot(a, 2, 0.5),
        on_shot(a, 0, 0.25),
        &[
            (a, 2, 0.5, 0.0, 0.0, 5.0),
            (a, 1, 1.0, 0.0, 5.0, 15.0),
            (a, 0, 1.0, 0.25, 15.0, 22.5),
        ],
    );
}

#[test]
fn two_points_on_one_shot_cover_what_lies_between_them() {
    let (p, a, _) = tee();
    assert_path(
        &p,
        on_shot(a, 1, 0.8),
        on_shot(a, 1, 0.2),
        &[(a, 1, 0.8, 0.2, 0.0, 6.0)],
    );
}

/// A closure joins B's end to A's end: the way from A3 to B2 crosses it, and
/// the distances run on across the tie without a stretch of its own.
#[test]
fn a_closure_tie_leaves_no_gap_in_the_distances() {
    let mut p = project();
    let a = free_line(&mut p, [0.0, 0.0], run(90.0, 4, 10.0));
    let a0 = at(&p, a, 0);
    let b = branch(
        &mut p,
        a0,
        vec![flat(0.0, 10.0), flat(90.0, 40.0), flat(180.0, 10.0)],
    );
    let (a4, b3) = (at(&p, a, 4), at(&p, b, 3));
    ok(p.create_closure(b3, Some(b), a4, Some(a), ClosureStrategy::Batch, None, &[]));
    assert_path(
        &p,
        station(at(&p, a, 3)),
        station(at(&p, b, 2)),
        &[(a, 3, 0.0, 1.0, 0.0, 10.0), (b, 2, 1.0, 0.0, 10.0, 20.0)],
    );
}
