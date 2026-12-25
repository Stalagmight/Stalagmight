//! RS 6 (plan 2026-11-23): Plan mode's route, the ruler's path and the turn
//! and drop lists name each station once across a loop closure that shows
//! its two ends as one station (D18's "each turn station once").
//!
//! The survey: A runs east 4 x 10 m (A0..A4); B leaves A0 north 10 m, east
//! 40 m and south 10 m (B1..B3), ending on A4's spot. A closure B3 - A4
//! keeping A4 shows B3 as A4 (B3 is a loop end). The short way from A3 to B2
//! crosses the closure tie: A3, A4, (tie) B3, B2, 20 m.
//!
//! Injections (each fails on 333e24ac5, before the collapse):
//! - no collapse in the engine: `a_route_lists_a_loop_end_once`,
//!   `the_profile_has_no_zero_length_point_at_a_loop_end`,
//!   `a_way_point_on_a_loop_end_indexes_the_collapsed_route`,
//!   `the_wire_route_has_no_tie_leg_at_a_loop_end`;
//! - no dedupe of the frontier: `the_turn_frontier_lists_a_loop_end_once`;
//! - no canonical drop override: `a_drop_pinned_on_the_loop_end_of_its_default_station_is_a_no_op`;
//! - no collapse in the ruler: `the_ruler_path_lists_a_loop_end_once`.
//!
//! A closure that keeps both names collapses nothing (the control).
//! Fully synthetic data.

use crate::config::{GasConfig, ReservePreset};
use crate::gas::{CylRole, Cylinder, Diver, TankMaterial};
use crate::{LineId, ShotData, ShotKind, StationId, StationRef};

use super::super::ops_test_helpers::{assert_valid, branch, free_line, ok, run};
use super::super::test_helpers::{at, flat, project};
use super::super::{ClosureEnd, ClosureStrategy, LoopClosure, Project, RulerPoint};

/// The loop survey above; `keep` is the closure's kept end (`None`: keep
/// both names). Returns the project and the lines A and B.
fn loop_survey(keep_a4: bool) -> (Project, LineId, LineId) {
    let mut p = project();
    let a = free_line(&mut p, [0.0, 0.0], run(90.0, 4, 10.0));
    let a0 = at(&p, a, 0);
    let b = branch(
        &mut p,
        a0,
        vec![flat(0.0, 10.0), flat(90.0, 40.0), flat(180.0, 10.0)],
    );
    let (a4, b3) = (at(&p, a, 4), at(&p, b, 3));
    let keep = keep_a4.then_some(a4);
    ok(p.create_closure(b3, Some(b), a4, Some(a), ClosureStrategy::Batch, keep, &[]));
    assert_valid(&p);
    assert_eq!(
        p.shown(b3) == a4,
        keep_a4,
        "B3 is a loop end only when A4 is kept"
    );
    (p, a, b)
}

fn diver() -> Diver {
    Diver::new(20.0, None).unwrap()
}

fn unlimited_backgas() -> Cylinder {
    Cylinder::new(
        1000.0,
        300.0,
        300.0,
        TankMaterial::Steel,
        CylRole::BackGas,
        None,
    )
    .unwrap()
}

/// The plain plan from `origin` to `endpoint` with way points `waypoints`.
fn plan(
    p: &Project,
    origin: StationId,
    endpoint: StationId,
    waypoints: &[Option<StationId>],
) -> super::GasReach {
    p.gas_reach(
        Some(origin),
        Some(endpoint),
        waypoints,
        &[],
        &diver(),
        &[unlimited_backgas()],
        &GasConfig::default(),
        &[],
    )
}

fn slot(line: LineId, index: u32) -> StationRef {
    StationRef::new(line, index)
}

/// RS 6: the route lists the loop end and its kept end as one station; the
/// tie leg between them is gone, and the leg after it still starts on the
/// loop end's own node.
#[test]
fn a_route_lists_a_loop_end_once() {
    let (p, a, b) = loop_survey(true);
    let (a3, a4, b2, b3) = (at(&p, a, 3), at(&p, a, 4), at(&p, b, 2), at(&p, b, 3));
    let reach = plan(&p, a3, b2, &[]);
    assert_eq!(
        reach.route,
        vec![a3, a4, b2],
        "A4 and its loop end B3 are one station"
    );
    assert_eq!(
        reach.route_shots.len(),
        2,
        "one leg per pair of route stations"
    );
    assert!(
        reach.route_shots.iter().all(Option::is_some),
        "no closure tie leg is left between one station's two nodes: {:?}",
        reach.route_shots
    );
    assert_eq!(reach.route_ends, vec![[a3, a3], [a4, b3], [b2, b2]]);
    assert_eq!(reach.final_turn, Some(b2));
    assert!((reach.route_line_length_m - 20.0).abs() < 1e-9);
}

/// The control: a closure keeping both names shows two stations, so the
/// route keeps both nodes and the tie between them.
#[test]
fn a_closure_keeping_both_names_lists_both_ends() {
    let (p, a, b) = loop_survey(false);
    let (a3, a4, b2, b3) = (at(&p, a, 3), at(&p, a, 4), at(&p, b, 2), at(&p, b, 3));
    let reach = plan(&p, a3, b2, &[]);
    assert_eq!(reach.route, vec![a3, a4, b3, b2]);
    assert_eq!(reach.route_shots.iter().filter(|s| s.is_none()).count(), 1);
    assert_eq!(
        reach.route_ends,
        vec![[a3, a3], [a4, a4], [b3, b3], [b2, b2]]
    );
}

/// RS 6 with X8: the dive profile has one point per station, so the
/// outbound distances strictly increase (no zero-length point at the loop
/// end), the series is `2n - 1` points long, and every number stays the
/// node route's (the tie cost nothing).
#[test]
fn the_profile_has_no_zero_length_point_at_a_loop_end() {
    let (p, a, b) = loop_survey(true);
    let (a3, b2) = (at(&p, a, 3), at(&p, b, 2));
    let field = plan(&p, a3, b2, &[]).to_wire(&p, &[]);
    let outbound: Vec<f64> = field
        .route_profile
        .iter()
        .filter(|q| q.outbound)
        .map(|q| q.distance_m)
        .collect();
    assert_eq!(outbound, vec![0.0, 10.0, 20.0], "{outbound:?}");
    assert_eq!(field.route_profile.len(), 5, "2n - 1 points for n = 3");
    let indices: Vec<u32> = field.route_profile.iter().map(|q| q.route_index).collect();
    assert_eq!(indices, vec![0, 1, 2, 1, 0]);
    let turns = field
        .route_profile
        .iter()
        .filter(|q| q.route_index == 2)
        .count();
    assert_eq!(turns, 1, "the turnaround once");
    let back = field.route_profile.last().unwrap();
    assert!((back.distance_m - 40.0).abs() < 1e-9);
}

/// RS 6: a way point on the loop end is placed on the collapsed route, so
/// the profile marker and the segment colours find it.
#[test]
fn a_way_point_on_a_loop_end_indexes_the_collapsed_route() {
    let (p, a, b) = loop_survey(true);
    let (a3, b2, b3) = (at(&p, a, 3), at(&p, b, 2), at(&p, b, 3));
    let reach = plan(&p, a3, b2, &[Some(b3)]);
    assert_eq!(reach.route.len(), 3, "{:?}", reach.route);
    assert_eq!(reach.waypoint_route_indices, vec![Some(1)]);
    let field = reach.to_wire(&p, &[slot(b, 3)]);
    assert!(field
        .route_profile
        .iter()
        .any(|q| q.outbound && q.route_index == 1));
    assert_eq!(field.waypoint_route_indices, vec![Some(1)]);
}

/// The wire's legs (the map's route highlight): one swum leg per pair of
/// stations, each drawn between its own shot's slots; no tie leg from A4's
/// slot to B3's.
#[test]
fn the_wire_route_has_no_tie_leg_at_a_loop_end() {
    let (p, a, b) = loop_survey(true);
    let (a3, b2) = (at(&p, a, 3), at(&p, b, 2));
    let field = plan(&p, a3, b2, &[]).to_wire(&p, &[]);
    let legs: Vec<(StationRef, StationRef)> = field.route.iter().map(|l| (l.from, l.to)).collect();
    assert_eq!(
        legs,
        vec![(slot(a, 3), slot(a, 4)), (slot(b, 3), slot(b, 2))],
        "{legs:?}"
    );
    assert_eq!(field.final_turn_ref, Some(slot(b, 2)));
}

/// D18 under RS 6: the turn frontier lists each station once. From A4 with
/// no gas, A4 and its loop end B3 are both places the dive could end, both
/// border ground it cannot reach, and they are one station: one entry, the
/// kept end.
#[test]
fn the_turn_frontier_lists_a_loop_end_once() {
    let (p, a, _b) = loop_survey(true);
    let a4 = at(&p, a, 4);
    let mut off = unlimited_backgas();
    off.enabled = false;
    let reach = p.gas_reach(
        Some(a4),
        None,
        &[],
        &[],
        &diver(),
        &[off.clone()],
        &GasConfig::default(),
        &[],
    );
    assert_eq!(reach.budget_litres, 0.0);
    assert_eq!(
        reach.turn_frontier,
        vec![a4],
        "one entry for A4 and its loop end B3"
    );
    let field = reach.to_wire(&p, &[]);
    assert_eq!(field.turn_frontier, vec![slot(a, 4)]);

    // The control: two names, two turn stations.
    let (q, qa, qb) = loop_survey(false);
    let reach = q.gas_reach(
        Some(at(&q, qa, 4)),
        None,
        &[],
        &[],
        &diver(),
        &[off],
        &GasConfig::default(),
        &[],
    );
    assert_eq!(reach.turn_frontier, vec![at(&q, qa, 4), at(&q, qb, 3)]);
}

/// D18 under RS 6: a drop pinned on another node of its default station (the
/// loop end the default drop's station shows across the tie) is the same
/// place, so it is a no-op like a release in place.
#[test]
fn a_drop_pinned_on_the_loop_end_of_its_default_station_is_a_no_op() {
    let (p, a, b) = loop_survey(true);
    let (a0, a4, b3) = (at(&p, a, 0), at(&p, a, 4), at(&p, b, 3));
    let bg = Cylinder::new(
        40.0,
        232.0,
        90.0,
        TankMaterial::Steel,
        CylRole::BackGas,
        None,
    )
    .unwrap();
    let stage = Cylinder::new(
        20.0,
        207.0,
        90.0,
        TankMaterial::Aluminium,
        CylRole::Stage,
        None,
    )
    .unwrap();
    let cfg = GasConfig {
        default_reserve: ReservePreset::OneStage,
        ..GasConfig::default()
    };
    let run = |overrides: &[Option<StationId>]| {
        p.gas_reach(
            Some(a0),
            Some(b3),
            &[],
            &[],
            &diver(),
            &[bg.clone(), stage.clone()],
            &cfg,
            overrides,
        )
    };
    let plain = run(&[]);
    // The stage is not breathed down before the turn, so its drop clamps to
    // the turnaround: the station A4 / B3.
    assert_eq!(plain.final_turn, Some(b3));
    let drop = plain.stage_drop_route_indices[0];
    assert_eq!(plain.route_ends[drop], [a4, b3]);
    for pin in [a4, b3] {
        let pinned = run(&[Some(pin)]);
        assert_eq!(pinned.budget_litres, plain.budget_litres, "pin on {pin}");
        assert_eq!(
            pinned.stage_drop_bars, plain.stage_drop_bars,
            "pin on {pin}"
        );
        assert_eq!(
            pinned.stage_drop_over_reserve,
            plain.stage_drop_over_reserve
        );
        assert_eq!(pinned.route, plain.route);
    }
}

/// RS 6: the ruler's path lists the loop end and its kept end as one
/// station. Its wire slots stay D19's (the two ends of each traversed shot,
/// for the tint), so B3's own point is tinted with the shot it ends.
#[test]
fn the_ruler_path_lists_a_loop_end_once() {
    let (p, a, b) = loop_survey(true);
    let (a3, a4, b2) = (at(&p, a, 3), at(&p, a, 4), at(&p, b, 2));
    let along = p.along_line_between(
        &p.raw_positions(),
        RulerPoint::Station(a3),
        RulerPoint::Station(b2),
        false,
    );
    assert!((along.along_line.unwrap() - 20.0).abs() < 1e-9);
    assert_eq!(along.path_stations, vec![a3, a4, b2]);
    assert_eq!(
        along.path_slots,
        vec![slot(a, 3), slot(a, 4), slot(b, 3), slot(b, 2)]
    );

    // Measured from the loop end to its kept end: one station, no shot.
    let b3 = at(&p, b, 3);
    let along = p.along_line_between(
        &p.raw_positions(),
        RulerPoint::Station(b3),
        RulerPoint::Station(a4),
        false,
    );
    assert_eq!(along.along_line, Some(0.0));
    assert_eq!(along.path_stations, vec![b3]);

    // The control: two names, two stations.
    let (q, qa, qb) = loop_survey(false);
    let along = q.along_line_between(
        &q.raw_positions(),
        RulerPoint::Station(at(&q, qa, 3)),
        RulerPoint::Station(at(&q, qb, 2)),
        false,
    );
    assert_eq!(along.path_stations.len(), 4);
}

/// Loop-with-spur survey: `main` runs east 18 x 50 m (0..18); `spur` branches
/// from `main/0` and closes `spur/2` onto `main/2`. When `keep_main` is true,
/// `spur/2` is archived and shows `main/2`; when false, both names are kept.
fn main_spur_survey(keep_main: bool) -> (Project, LineId, LineId) {
    let mut p = project();
    let main = free_line(&mut p, [0.0, 0.0], run(90.0, 18, 50.0));
    let main0 = at(&p, main, 0);
    // Two shots out from main/0 to land near main/2 (100 m east): north-east
    // then south-east, total 120 m so the shortest path stays on `main`.
    let spur = branch(&mut p, main0, vec![flat(45.0, 60.0), flat(135.0, 60.0)]);
    let (main2, spur2) = (at(&p, main, 2), at(&p, spur, 2));
    let keep = keep_main.then_some(main2);
    ok(p.create_closure(
        spur2,
        Some(spur),
        main2,
        Some(main),
        ClosureStrategy::Batch,
        keep,
        &[],
    ));
    assert_valid(&p);
    assert_eq!(p.shown(spur2) == main2, keep_main);
    (p, main, spur)
}

/// Two back cylinders + one stage under Half-Minus OneStage.
fn one_stage_rig() -> (Vec<Cylinder>, GasConfig) {
    let back = || {
        Cylinder::new(
            11.1,
            207.0,
            200.0,
            TankMaterial::Aluminium,
            CylRole::BackGas,
            None,
        )
        .unwrap()
    };
    let stage = Cylinder::new(
        11.1,
        207.0,
        200.0,
        TankMaterial::Aluminium,
        CylRole::Stage,
        None,
    )
    .unwrap();
    let cfg = GasConfig {
        default_reserve: ReservePreset::OneStage,
        ..GasConfig::default()
    };
    (vec![back(), back(), stage], cfg)
}

/// Pinning a stage drop to an unambiguous displayed twin (`spur/2`, archived
/// onto `main/2`) must resolve to the same route node and produce the exact
/// same plan as pinning `main/2` directly, rather than falling back to the
/// strategy default.
#[test]
fn a_drop_pinned_on_a_displayed_twin_matches_pinning_the_kept_route_station() {
    let (p, main, spur) = main_spur_survey(true);
    let (main0, main2, main18, spur2) = (
        at(&p, main, 0),
        at(&p, main, 2),
        at(&p, main, 18),
        at(&p, spur, 2),
    );
    let (cyls, cfg) = one_stage_rig();
    let run = |overrides: &[Option<StationId>]| {
        p.gas_reach(
            Some(main0),
            Some(main18),
            &[],
            &[],
            &diver(),
            &cyls,
            &cfg,
            overrides,
        )
    };
    let plain = run(&[]);
    let pinned_main = run(&[Some(main2)]);
    let pinned_spur = run(&[Some(spur2)]);

    // Baseline sanity: the default drop is farther than main/2 (100 m), and
    // pinning main/2 moves it back to 100 m while shrinking the budget.
    assert!(
        plain.stage_drop_distances_m[0] > 100.0,
        "default drop should sit past 100 m: {:?}",
        plain.stage_drop_distances_m
    );
    assert!((pinned_main.stage_drop_distances_m[0] - 100.0).abs() < 1e-6);
    assert!(pinned_main.budget_litres < plain.budget_litres);

    // Core twin contract: spur/2 (displayed twin of main/2) produces the exact
    // same GasReach and wire GasReachField as main/2.
    assert_eq!(pinned_spur, pinned_main);
    let wire_main = p.gas_reach_field_wire(
        Some(&slot(main, 0)),
        Some(&slot(main, 18)),
        &[],
        &[],
        &diver(),
        &cyls,
        &cfg,
        &[Some(slot(main, 2))],
    );
    let wire_spur = p.gas_reach_field_wire(
        Some(&slot(main, 0)),
        Some(&slot(main, 18)),
        &[],
        &[],
        &diver(),
        &cyls,
        &cfg,
        &[Some(slot(spur, 2))],
    );
    assert_eq!(wire_spur, wire_main);
    assert_eq!(wire_spur.stage_drop_refs, vec![slot(main, 2)]);
}

/// Pinning the stage drop to a twin of the default drop station when the route
/// stays on `main` (never crossing the tie onto `spur/2`) must remain a no-op
/// and must not fabricate an over-reserve warning or budget drift.
#[test]
fn a_drop_pinned_on_an_untouched_twin_of_the_default_drop_is_a_no_op() {
    let (p, main, spur) = main_spur_survey(true);
    let (main0, main2, main18, spur2) = (
        at(&p, main, 0),
        at(&p, main, 2),
        at(&p, main, 18),
        at(&p, spur, 2),
    );
    let back = Cylinder::new(
        20.0,
        207.0,
        200.0,
        TankMaterial::Aluminium,
        CylRole::BackGas,
        None,
    )
    .unwrap();
    // Sized so stage 1's safe threshold lands strictly between 50 m and 100 m,
    // putting the default drop on `main/2` (100 m) with overshoot.
    let stage = Cylinder::new(
        3.0,
        207.0,
        150.0,
        TankMaterial::Aluminium,
        CylRole::Stage,
        None,
    )
    .unwrap();
    let cfg = GasConfig {
        default_reserve: ReservePreset::OneStage,
        ..GasConfig::default()
    };
    let run = |overrides: &[Option<StationId>]| {
        p.gas_reach(
            Some(main0),
            Some(main18),
            &[],
            &[],
            &diver(),
            &[back.clone(), stage.clone()],
            &cfg,
            overrides,
        )
    };
    let plain = run(&[]);
    assert_eq!(plain.route[plain.stage_drop_route_indices[0]], main2);
    assert!(!plain.route.contains(&spur2));

    let pinned_main = run(&[Some(main2)]);
    let pinned_spur = run(&[Some(spur2)]);
    assert_eq!(pinned_main, plain);
    assert_eq!(pinned_spur, plain);
    assert_eq!(pinned_spur.stage_drop_over_reserve, vec![false]);
}

/// Pinning deeper than the base turnaround onto a displayed twin (including
/// when an equal-cost spur ties in Dijkstra so the twin's own predecessor path
/// does not pass through `base.target`) extends the budget identically to
/// pinning the kept station on `main`.
#[test]
fn a_deeper_drop_pinned_on_a_twin_past_the_base_turnaround_extends_budget() {
    let mut p = project();
    let main = free_line(&mut p, [0.0, 0.0], run(90.0, 12, 50.0));
    let main0 = at(&p, main, 0);
    // Equal-length 8-shot spur (400 m) closing onto main/8 (400 m).
    let spur = branch(&mut p, main0, run(90.0, 8, 50.0));
    let (main8, spur8) = (at(&p, main, 8), at(&p, spur, 8));
    ok(p.create_closure(
        spur8,
        Some(spur),
        main8,
        Some(main),
        ClosureStrategy::Batch,
        Some(main8),
        &[],
    ));
    assert_valid(&p);

    // Base budget turns before main/8 (400 m); pinning main/8 or spur/8 breathes
    // into stage reserve and extends the budget past the base turnaround.
    let back = Cylinder::new(
        4.0,
        207.0,
        120.0,
        TankMaterial::Aluminium,
        CylRole::BackGas,
        None,
    )
    .unwrap();
    let stage = Cylinder::new(
        6.0,
        207.0,
        200.0,
        TankMaterial::Aluminium,
        CylRole::Stage,
        None,
    )
    .unwrap();
    let cfg = GasConfig {
        default_reserve: ReservePreset::OneStage,
        ..GasConfig::default()
    };
    let run = |overrides: &[Option<StationId>]| {
        p.gas_reach(
            Some(main0),
            Some(at(&p, main, 12)),
            &[],
            &[],
            &diver(),
            &[back.clone(), stage.clone()],
            &cfg,
            overrides,
        )
    };
    let plain = run(&[]);
    assert!(
        plain.route_line_length_m < 400.0,
        "base route must turn before 400 m: {}",
        plain.route_line_length_m
    );
    let pinned_main = run(&[Some(main8)]);
    let pinned_spur = run(&[Some(spur8)]);
    assert!(pinned_main.budget_litres > plain.budget_litres);
    assert_eq!(pinned_main.stage_drop_over_reserve, vec![true]);
    assert_eq!(pinned_spur, pinned_main);
}

/// Twin resolution works symmetrically when the route station is the archived
/// end (kept end sits on the spur) and across a transitive closure chain
/// (`spur_b/2 -> spur_a/2 -> main/2`).
#[test]
fn twin_drop_override_handles_reversed_archive_and_transitive_chain() {
    // Reversed archive: keep `spur/2` (archive `main/2`) while route stays on `main`.
    let mut p = project();
    let main = free_line(&mut p, [0.0, 0.0], run(90.0, 18, 50.0));
    let main0 = at(&p, main, 0);
    let spur = branch(&mut p, main0, vec![flat(45.0, 60.0), flat(135.0, 60.0)]);
    let (main2, spur2) = (at(&p, main, 2), at(&p, spur, 2));
    ok(p.create_closure(
        main2,
        Some(main),
        spur2,
        Some(spur),
        ClosureStrategy::Batch,
        Some(spur2),
        &[],
    ));
    assert_valid(&p);
    let (cyls, cfg) = one_stage_rig();
    let pinned_main = p.gas_reach(
        Some(main0),
        Some(at(&p, main, 18)),
        &[],
        &[],
        &diver(),
        &cyls,
        &cfg,
        &[Some(main2)],
    );
    let pinned_spur = p.gas_reach(
        Some(main0),
        Some(at(&p, main, 18)),
        &[],
        &[],
        &diver(),
        &cyls,
        &cfg,
        &[Some(spur2)],
    );
    assert!((pinned_spur.stage_drop_distances_m[0] - 100.0).abs() < 1e-6);
    assert_eq!(pinned_spur, pinned_main);

    // Transitive chain: spur_b/2 archived onto spur_a/2, spur_a/2 archived onto main/2.
    let (mut q, qmain, qspur_a) = main_spur_survey(true);
    let qmain0 = at(&q, qmain, 0);
    let qspur_b = branch(&mut q, qmain0, vec![flat(135.0, 65.0), flat(45.0, 65.0)]);
    let (qmain2, qspur_a2, qspur_b2) = (at(&q, qmain, 2), at(&q, qspur_a, 2), at(&q, qspur_b, 2));
    ok(q.create_closure(
        qspur_b2,
        Some(qspur_b),
        qspur_a2,
        Some(qspur_a),
        ClosureStrategy::Batch,
        Some(qspur_a2),
        &[],
    ));
    assert_valid(&q);
    assert_eq!(q.shown(qspur_b2), qmain2);
    let q_main = q.gas_reach(
        Some(qmain0),
        Some(at(&q, qmain, 18)),
        &[],
        &[],
        &diver(),
        &cyls,
        &cfg,
        &[Some(qmain2)],
    );
    let q_chain = q.gas_reach(
        Some(qmain0),
        Some(at(&q, qmain, 18)),
        &[],
        &[],
        &diver(),
        &cyls,
        &cfg,
        &[Some(qspur_b2)],
    );
    assert_eq!(q_chain, q_main);
}

/// Negative controls: keep-both closures, unrelated off-route stations,
/// unreachable stations (disconnected or behind an unswimmable reference leg),
/// and cyclic archive chains must NOT acquire a valid override and must fall
/// back to the strategy default.
#[test]
fn unrelated_keep_both_unreachable_and_cyclic_pins_keep_strategy_default() {
    let (cyls, cfg) = one_stage_rig();

    // 1. Keep-both closure (`archived: None`): spur/2 is NOT a displayed twin
    // of main/2, so pinning spur/2 falls back to the strategy default.
    let (p_both, main, spur) = main_spur_survey(false);
    let run_both = |overrides: &[Option<StationId>]| {
        p_both.gas_reach(
            Some(at(&p_both, main, 0)),
            Some(at(&p_both, main, 18)),
            &[],
            &[],
            &diver(),
            &cyls,
            &cfg,
            overrides,
        )
    };
    let plain_both = run_both(&[]);
    assert_eq!(run_both(&[Some(at(&p_both, spur, 2))]), plain_both);
    // Unrelated off-route station on the spur also keeps the default.
    assert_eq!(run_both(&[Some(at(&p_both, spur, 1))]), plain_both);

    // 2. Disconnected component and station behind an excluded Reference shot.
    let (mut p_iso, imain, _ispur) = main_spur_survey(true);
    let island = free_line(&mut p_iso, [500.0, 500.0], run(90.0, 2, 50.0));
    let ref_shot = ShotData {
        kind: ShotKind::Reference,
        ..flat(0.0, 50.0)
    };
    let imain0 = at(&p_iso, imain, 0);
    let ref_branch = branch(&mut p_iso, imain0, vec![ref_shot]);
    assert_valid(&p_iso);
    let run_iso = |overrides: &[Option<StationId>]| {
        p_iso.gas_reach(
            Some(at(&p_iso, imain, 0)),
            Some(at(&p_iso, imain, 18)),
            &[],
            &[],
            &diver(),
            &cyls,
            &cfg,
            overrides,
        )
    };
    let plain_iso = run_iso(&[]);
    assert_eq!(run_iso(&[Some(at(&p_iso, island, 1))]), plain_iso);
    assert_eq!(run_iso(&[Some(at(&p_iso, ref_branch, 1))]), plain_iso);

    // 3. Malformed cyclic archive (`ShownIndex::resolve == None`): must not
    // alias `spur/2` to `main/2`.
    let (mut p_cyc, cmain, cspur) = main_spur_survey(true);
    let (cmain2, cspur2) = (at(&p_cyc, cmain, 2), at(&p_cyc, cspur, 2));
    // Add the reverse archiving closure so `cmain2 <-> cspur2` forms a cycle.
    p_cyc.closures.push(LoopClosure {
        id: 999,
        a: cmain2,
        a_via: Some(cmain),
        b: cspur2,
        b_via: Some(cspur),
        strategy: ClosureStrategy::Batch,
        archived: Some(ClosureEnd::A),
    });
    assert!(p_cyc.shown_index().resolve(cspur2).is_none());
    let run_cyc = |overrides: &[Option<StationId>]| {
        p_cyc.gas_reach(
            Some(at(&p_cyc, cmain, 0)),
            Some(at(&p_cyc, cmain, 18)),
            &[],
            &[],
            &diver(),
            &cyls,
            &cfg,
            overrides,
        )
    };
    let plain_cyc = run_cyc(&[]);
    assert_eq!(run_cyc(&[Some(cspur2)]), plain_cyc);
}

/// On a waypoint route that doubles back past a closed junction, pinning
/// either twin resolves to the earliest (conservative) pass of that station.
#[test]
fn waypoint_double_back_uses_earliest_pass_for_both_twins() {
    let (p, main, spur) = main_spur_survey(true);
    let (main0, main2, main4, spur2) = (
        at(&p, main, 0),
        at(&p, main, 2),
        at(&p, main, 4),
        at(&p, spur, 2),
    );
    let (cyls, cfg) = one_stage_rig();
    // Waypoint at main/4 with endpoint at main/0 forces a double-back through
    // main/2 (pass 1 at 100 m, pass 2 at 300 m).
    let run = |overrides: &[Option<StationId>]| {
        p.gas_reach(
            Some(main0),
            Some(main0),
            &[Some(main4)],
            &[],
            &diver(),
            &cyls,
            &cfg,
            overrides,
        )
    };
    let pinned_main = run(&[Some(main2)]);
    let pinned_spur = run(&[Some(spur2)]);
    assert!((pinned_main.stage_drop_distances_m[0] - 100.0).abs() < 1e-6);
    assert_eq!(pinned_spur, pinned_main);
}

/// When the base turnaround itself is `main/4` (with `spur/4` archived onto
/// `main/4`) and a passage continues past `spur/4` to `spur/6`, pinning a drop
/// deeper onto `spur/6` extends the budget even though `spur/6`'s predecessor
/// path passes through `spur/4` rather than `main/4`.
#[test]
fn a_deeper_drop_past_a_turnaround_twin_extends_budget() {
    let mut p = project();
    let main = free_line(&mut p, [0.0, 0.0], run(90.0, 4, 50.0));
    let main0 = at(&p, main, 0);
    // Equal-length 4-shot spur to 200 m, then 4 more shots continuing to 400 m.
    let spur = branch(&mut p, main0, run(90.0, 8, 50.0));
    let (main4, spur4, spur6) = (at(&p, main, 4), at(&p, spur, 4), at(&p, spur, 6));
    ok(p.create_closure(
        spur4,
        Some(spur),
        main4,
        Some(main),
        ClosureStrategy::Batch,
        Some(main4),
        &[],
    ));
    assert_valid(&p);

    // Base budget lands strictly between 200 m (400 L) and 250 m (500 L), so
    // with no endpoint set `budget_view` picks `deepest = main/4` (first node
    // at 400 L via strict `>`), while `spur/6`'s predecessor path goes through
    // `spur/4` (never `main/4`).
    let back = Cylinder::new(
        2.5,
        207.0,
        120.0,
        TankMaterial::Aluminium,
        CylRole::BackGas,
        None,
    )
    .unwrap();
    let stage = Cylinder::new(
        4.5,
        207.0,
        200.0,
        TankMaterial::Aluminium,
        CylRole::Stage,
        None,
    )
    .unwrap();
    let cfg = GasConfig {
        default_reserve: ReservePreset::OneStage,
        ..GasConfig::default()
    };
    let run = |overrides: &[Option<StationId>]| {
        p.gas_reach(
            Some(main0),
            None,
            &[],
            &[],
            &diver(),
            &[back.clone(), stage.clone()],
            &cfg,
            overrides,
        )
    };
    let plain = run(&[]);
    assert_eq!(plain.final_turn, Some(main4));
    assert!((plain.route_line_length_m - 200.0).abs() < 1e-6);

    let pinned = run(&[Some(spur6)]);
    assert!(pinned.budget_litres > plain.budget_litres);
    assert_eq!(pinned.stage_drop_over_reserve, vec![true]);
    assert!((pinned.stage_drop_distances_m[0] - 300.0).abs() < 1e-6);
}

/// On a stalled multi-waypoint walk (first waypoint populates `walk.chain`
/// with finite pass-through gas, second waypoint is unreachable so `walk.gas_in`
/// is all infinite), pinning a drop on the pre-stall chain or its twin must
/// keep the strategy default rather than mutating the budget or drop pressure.
#[test]
fn a_stalled_waypoint_chain_ignores_stage_drop_overrides() {
    let (mut p, main, spur) = main_spur_survey(true);
    let island = free_line(&mut p, [500.0, 500.0], run(90.0, 2, 50.0));
    let (main0, main2, main4, spur2, dead_wp) = (
        at(&p, main, 0),
        at(&p, main, 2),
        at(&p, main, 4),
        at(&p, spur, 2),
        at(&p, island, 1),
    );
    let (cyls, cfg) = one_stage_rig();
    let run = |overrides: &[Option<StationId>]| {
        p.gas_reach(
            Some(main0),
            Some(at(&p, main, 18)),
            &[Some(main4), Some(dead_wp)],
            &[],
            &diver(),
            &cyls,
            &cfg,
            overrides,
        )
    };
    let plain = run(&[]);
    assert!(plain.final_turn.is_none());
    assert_eq!(plain.waypoint_gas_litres.len(), 2);
    assert!(plain.waypoint_gas_litres[0].is_some());
    assert!(plain.waypoint_gas_litres[1].is_none());

    for pin in [main2, spur2] {
        let pinned = run(&[Some(pin)]);
        assert_eq!(pinned.budget_litres, plain.budget_litres);
        assert_eq!(pinned.stage_drop_bars, plain.stage_drop_bars);
        assert_eq!(pinned.stage_drop_over_reserve, vec![false]);
    }
}

/// A crafted file whose archive entries point two on-line stations at one
/// off-line orphan station (same `ShownIndex::resolve`, no joining closure edge
/// in the graph) must NOT alias the off-route node onto the route node.
#[test]
fn orphan_archive_target_without_closure_edge_does_not_alias() {
    let (mut p, main, spur) = main_spur_survey(false);
    p.closures.clear();
    let (main2, spur1) = (at(&p, main, 2), at(&p, spur, 1));
    let orphan: StationId = 99_999;
    p.closures.push(LoopClosure {
        id: 501,
        a: main2,
        a_via: Some(main),
        b: orphan,
        b_via: None,
        strategy: ClosureStrategy::Batch,
        archived: Some(ClosureEnd::A),
    });
    p.closures.push(LoopClosure {
        id: 502,
        a: spur1,
        a_via: Some(spur),
        b: orphan,
        b_via: None,
        strategy: ClosureStrategy::Batch,
        archived: Some(ClosureEnd::A),
    });
    assert_eq!(p.shown_index().resolve(main2), Some(orphan));
    assert_eq!(p.shown_index().resolve(spur1), Some(orphan));

    let (cyls, cfg) = one_stage_rig();
    let run = |overrides: &[Option<StationId>]| {
        p.gas_reach(
            Some(at(&p, main, 0)),
            Some(at(&p, main, 18)),
            &[],
            &[],
            &diver(),
            &cyls,
            &cfg,
            overrides,
        )
    };
    let plain = run(&[]);
    assert_eq!(run(&[Some(spur1)]), plain);
}

/// Adversarial off-route twin star: many spurs archived onto one off-route
/// station at depth, with multiple Free-strategy stage overrides pinned into
/// the star. Memoized ancestor lookup finishes linearly and falls back cleanly
/// to strategy defaults.
#[test]
fn large_off_route_twin_star_keeps_default_without_quadratic_walk() {
    let mut p = project();
    let main = free_line(&mut p, [0.0, 0.0], run(90.0, 12, 50.0));
    let main0 = at(&p, main, 0);
    // Deep off-route branch (40 shots) ending at `hub`.
    let side = branch(&mut p, main0, run(0.0, 40, 10.0));
    let hub = at(&p, side, 40);
    let mut last_twin = hub;
    for i in 0..80 {
        let leaf = branch(&mut p, main0, vec![flat(180.0 + f64::from(i), 500.0)]);
        let leaf1 = at(&p, leaf, 1);
        ok(p.create_closure(
            leaf1,
            Some(leaf),
            hub,
            Some(side),
            ClosureStrategy::Batch,
            Some(hub),
            &[],
        ));
        last_twin = leaf1;
    }
    assert_valid(&p);

    let back = Cylinder::new(
        12.0,
        207.0,
        200.0,
        TankMaterial::Aluminium,
        CylRole::BackGas,
        None,
    )
    .unwrap();
    let mut cyls = vec![back];
    let mut overrides = Vec::new();
    for _ in 0..16 {
        let mut st = Cylinder::new(
            11.1,
            207.0,
            200.0,
            TankMaterial::Aluminium,
            CylRole::Stage,
            None,
        )
        .unwrap();
        st.usable_gas_bar = 40.0;
        cyls.push(st);
        overrides.push(Some(last_twin));
    }
    let cfg = GasConfig {
        default_reserve: ReservePreset::Free,
        ..GasConfig::default()
    };
    let plain = p.gas_reach(
        Some(main0),
        Some(at(&p, main, 12)),
        &[],
        &[],
        &diver(),
        &cyls,
        &cfg,
        &[],
    );
    let pinned = p.gas_reach(
        Some(main0),
        Some(at(&p, main, 12)),
        &[],
        &[],
        &diver(),
        &cyls,
        &cfg,
        &overrides,
    );
    assert_eq!(pinned, plain);
}
