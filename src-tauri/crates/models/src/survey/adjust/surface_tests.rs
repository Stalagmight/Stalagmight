//! The surface estimate's radius against hand-computed surveys, and its random
//! part against the spread the solve really shows under random shot errors.
#![expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "a failed setup must panic"
)]

use super::*;
use crate::survey::test_helpers::{add, at, flat, gps, project};
use crate::survey::{ClosureStrategy, StartAt, ZeroDatum};
use crate::{GpsCoordinates, LineId, ShotData};

const LAT: f64 = 20.5;
const LON: f64 = -87.4;

struct Estimate {
    radius: f64,
    nearest: f64,
    disagrees: bool,
}

fn raw_estimate(p: &Project, station: StationId) -> SurfaceEstimate {
    assert!(p.is_valid(), "{:?}", p.validate());
    let config = ClosureAdjustmentConfig::default();
    let raw = p.raw_positions();
    let adjusted = p.adjusted_positions_from(&raw, &config);
    p.surface_estimate(&raw, &adjusted, &config, station)
        .unwrap()
}

fn estimate(p: &Project, station: StationId) -> Estimate {
    match raw_estimate(p, station) {
        SurfaceEstimate::Estimated {
            radius_m,
            nearest_gps_m,
            survey_disagrees,
            ..
        } => Estimate {
            radius: radius_m,
            nearest: nearest_gps_m,
            disagrees: survey_disagrees,
        },
        other => panic!("no estimate: {other:?}"),
    }
}

/// The GPS of a local position.
fn gps_at(east: f64, north: f64) -> GpsCoordinates {
    let (lat, lon) = local_to_gps(east, north, &gps(LAT, LON)).unwrap();
    gps(lat, lon)
}

/// `shots` 10 m shots due east from a datum with no stated accuracy.
fn traverse(shots: usize) -> (Project, LineId) {
    let mut p = project();
    let line = add(&mut p, StartAt::New, vec![flat(90.0, 10.0); shots]);
    let start = at(&p, line, 0);
    p.push_datum(ZeroDatum::new(start, gps(LAT, LON)));
    (p, line)
}

fn near(actual: f64, expected: f64, tolerance: f64) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{actual} is not {expected} within {tolerance}"
    );
}

#[test]
fn a_500_m_traverse_adds_gps_heading_and_random_errors() {
    let (p, line) = traverse(50);
    let end = estimate(&p, at(&p, line, 50));
    // Across the line: 5 m GPS, 1 degree over 500 m, 50 shots of 1 degree.
    let degree = 1f64.to_radians();
    let sigma = (25.0 + (500.0 * degree).powi(2) + 50.0 * (10.0 * degree).powi(2)).sqrt();
    near(end.radius, R95_SIGMAS * sigma, 1e-6);
    near(end.radius, 24.8, 0.05);
    near(end.nearest, 500.0, 1e-6);
    assert!(!end.disagrees);
    // At the datum only the GPS error is left.
    near(estimate(&p, at(&p, line, 0)).radius, R95_SIGMAS * 5.0, 1e-9);
}

#[test]
fn the_estimate_is_the_gps_of_the_stations_position() {
    let (p, line) = traverse(50);
    let SurfaceEstimate::Estimated {
        latitude,
        longitude,
        ..
    } = raw_estimate(&p, at(&p, line, 50))
    else {
        panic!("no estimate");
    };
    let expected = gps_at(500.0, 0.0);
    near(latitude, expected.latitude, 1e-9);
    near(longitude, expected.longitude, 1e-9);
}

#[test]
fn an_entered_accuracy_replaces_the_assumed_gps_error() {
    let (mut p, line) = traverse(5);
    p.datums[0].accuracy_m = Some(20.0);
    near(
        estimate(&p, at(&p, line, 0)).radius,
        R95_SIGMAS * 20.0,
        1e-9,
    );
}

#[test]
fn line_quality_scales_the_heading_error() {
    let (mut p, line) = traverse(50);
    let end = at(&p, line, 50);
    let normal = estimate(&p, end).radius;
    p.lines[0].quality = 2.0;
    let rough = estimate(&p, end).radius;
    let degree = 1f64.to_radians();
    let sigma = (25.0 + 4.0 * ((500.0 * degree).powi(2) + 50.0 * (10.0 * degree).powi(2))).sqrt();
    near(rough, R95_SIGMAS * sigma, 1e-6);
    assert!(rough > normal);
}

#[test]
fn an_agreeing_second_gps_tightens_the_middle() {
    let (mut p, line) = traverse(50);
    let middle = at(&p, line, 25);
    let alone = estimate(&p, middle).radius;
    p.push_datum(ZeroDatum::new(at(&p, line, 50), gps_at(500.0, 0.0)));
    let both = estimate(&p, middle);
    assert!(both.radius < alone, "{} vs {alone}", both.radius);
    assert!(!both.disagrees);
    near(both.nearest, 250.0, 1e-3);
}

#[test]
fn a_gps_fix_the_survey_misses_widens_the_radius() {
    let build = |miss: f64| {
        let (mut p, line) = traverse(50);
        p.push_datum(ZeroDatum::new(at(&p, line, 25), gps_at(250.0, miss)));
        estimate(&p, at(&p, line, 50))
    };
    let (good, bad) = (build(0.0), build(120.0));
    assert!(!good.disagrees);
    assert!(bad.disagrees);
    assert!(bad.radius > 2.0 * good.radius);
}

#[test]
fn a_survey_with_no_datum_has_no_estimate() {
    let (mut p, _) = traverse(3);
    let other = add(&mut p, StartAt::New, vec![flat(0.0, 10.0); 3]);
    let (first, station) = (at(&p, other, 0), at(&p, other, 2));
    p.set_placement(first, 50.0, 50.0).unwrap();
    assert_eq!(raw_estimate(&p, station), SurfaceEstimate::NoGps);
}

#[test]
fn a_failed_solve_has_no_estimate() {
    let (mut p, a) = traverse(3);
    let b = add(&mut p, StartAt::New, vec![flat(0.0, 10.0); 3]);
    p.push_datum(ZeroDatum::new(at(&p, b, 0), gps_at(100.0, 0.0)));
    let (sa, sb) = (at(&p, a, 0), at(&p, b, 0));
    p.push_closure(sa, None, sb, None, ClosureStrategy::Batch);
    assert_eq!(raw_estimate(&p, at(&p, a, 3)), SurfaceEstimate::NotSolved);
}

/// A square loop of `(azimuth, length)` shots closed on its datum, with a
/// 3-shot dead end from its far corner.
fn looped(shots: &[(f64, f64)]) -> (Project, StationId, StationId) {
    let data = |s: &[(f64, f64)]| -> Vec<ShotData> { s.iter().map(|&(a, l)| flat(a, l)).collect() };
    let mut p = project();
    let ring = add(&mut p, StartAt::New, data(&shots[..12]));
    let (start, corner, last) = (at(&p, ring, 0), at(&p, ring, 6), at(&p, ring, 12));
    p.push_datum(ZeroDatum::new(start, gps(LAT, LON)));
    p.push_closure(start, None, last, None, ClosureStrategy::Batch);
    let spur = add(&mut p, StartAt::Station(corner), data(&shots[12..]));
    let tip = at(&p, spur, 3);
    (p, corner, tip)
}

fn loop_shots() -> Vec<(f64, f64)> {
    [20.0, 110.0, 200.0, 290.0]
        .iter()
        .flat_map(|&az| [(az, 30.0); 3])
        .chain([(65.0, 25.0); 3])
        .collect()
}

fn error_of(p: &Project, station: StationId) -> PositionError {
    let config = ClosureAdjustmentConfig::default();
    let raw = p.raw_positions();
    let aligned = p.closure_alignment(&raw);
    let skipped = p.closures_across_one_shot_with(&aligned);
    let roles = p.datum_roles();
    let (input, _, _) = p
        .solve_inputs(&raw, &aligned, &skipped, &roles, None)
        .into_iter()
        .next()
        .unwrap();
    let topology = p.topology();
    let raw_xy: Vec<[f64; 2]> = topology
        .stations()
        .iter()
        .map(|&s| raw.xy(s).unwrap())
        .collect();
    let system = p.assemble_component(&raw_xy, &input, &config).unwrap();
    let steps = p.component_steps(&input, &config);
    p.position_error(
        &input,
        &system,
        &steps,
        &roles,
        topology.dense(station).unwrap(),
    )
    .unwrap()
}

fn solved(p: &Project, station: StationId) -> [f64; 2] {
    p.adjusted_positions(&ClosureAdjustmentConfig::default())
        .xy(station)
        .unwrap()
}

/// Standard normal draws from a fixed seed.
struct Normal(u64);

impl Normal {
    fn unit(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
    }

    fn draw(&mut self) -> f64 {
        let (u, v) = (1.0 - self.unit(), self.unit());
        (-2.0 * u.ln()).sqrt() * (std::f64::consts::TAU * v).cos()
    }
}

#[test]
fn the_random_part_is_the_spread_the_solve_shows() {
    let config = ClosureAdjustmentConfig::default();
    let shots = loop_shots();
    let (p, corner, tip) = looped(&shots);
    let truth = [solved(&p, corner), solved(&p, tip)];
    let mut normal = Normal(753);
    let mut spread = [[0.0; 2]; 2];
    let trials = 4000;
    for _ in 0..trials {
        let noisy: Vec<(f64, f64)> = shots
            .iter()
            .map(|&(az, len)| {
                (
                    az + config.base_sigma_azimuth_deg * normal.draw(),
                    len + config.base_sigma_length_m * normal.draw(),
                )
            })
            .collect();
        let (q, corner, tip) = looped(&noisy);
        for (k, station) in [corner, tip].into_iter().enumerate() {
            let xy = solved(&q, station);
            for axis in 0..2 {
                spread[k][axis] += (xy[axis] - truth[k][axis]).powi(2) / f64::from(trials);
            }
        }
    }
    for (k, station) in [corner, tip].into_iter().enumerate() {
        let predicted = error_of(&p, station).random;
        for axis in 0..2 {
            let ratio = spread[k][axis] / predicted[axis];
            assert!(
                (0.85..1.15).contains(&ratio),
                "station {k} axis {axis}: spread {} predicted {}",
                spread[k][axis],
                predicted[axis]
            );
        }
    }
}

#[test]
fn the_heading_part_is_the_shift_of_a_constant_heading_error() {
    let shots = loop_shots();
    let (p, corner, tip) = looped(&shots);
    let small = 0.01;
    let turned: Vec<(f64, f64)> = shots.iter().map(|&(az, l)| (az + small, l)).collect();
    let (q, corner_q, tip_q) = looped(&turned);
    for (before, after) in [(corner, corner_q), (tip, tip_q)] {
        let (a, b) = (solved(&p, before), solved(&q, after));
        let heading = error_of(&p, before).heading;
        for axis in 0..2 {
            near((b[axis] - a[axis]) / small, heading[axis], 1e-2);
        }
    }
}

/// A weight no real survey has leaves the ring's shots pulling on nothing, so
/// no GPS reaches the station and its error would read as none.
#[test]
fn a_station_no_gps_reaches_in_the_solve_has_no_radius() {
    let (mut p, corner, _) = looped(&loop_shots());
    p.lines[0].quality = 1e160;
    assert_eq!(raw_estimate(&p, corner), SurfaceEstimate::NotSolved);
}

/// The errors a synthetic survey is made with, 1-sigma.
#[derive(Clone, Copy)]
struct Errors {
    /// Constant heading error in degrees.
    heading: f64,
    /// Whether each line has its own heading error, not one for the survey.
    per_line: bool,
    gps: f64,
}

/// What the estimate assumes.
const ASSUMED: Errors = Errors {
    heading: HEADING_SIGMA_DEG,
    per_line: false,
    gps: UNSTATED_GPS_SIGMA_M,
};

/// The `(azimuth, length)` of `count` equal shots from `a` to `b`.
fn shots_between(a: [f64; 2], b: [f64; 2], count: usize) -> Vec<(f64, f64)> {
    let (x, y) = (b[0] - a[0], b[1] - a[1]);
    let azimuth = x.atan2(y).to_degrees().rem_euclid(360.0);
    vec![(azimuth, x.hypot(y) / count as f64); count]
}

/// The positions along `shots` from `start`, the start included.
fn walk(start: [f64; 2], shots: &[(f64, f64)]) -> Vec<[f64; 2]> {
    let mut out = vec![start];
    let mut at = start;
    for (azimuth, length) in shots {
        let (sin, cos) = azimuth.to_radians().sin_cos();
        at = [at[0] + length * sin, at[1] + length * cos];
        out.push(at);
    }
    out
}

/// How often a hidden entrance is inside its estimate's circle, over
/// `trials` surveys of one cave made with `errors`: a winding 720 m passage
/// from entrance A to B, a side loop on it, and a 300 m branch to C. The
/// entrances in `known` have a GPS; `hidden` is the one searched for. Also
/// the mean radius.
fn coverage(known: &[usize], hidden: usize, errors: Errors, trials: u32) -> (f64, f64) {
    let config = ClosureAdjustmentConfig::default();
    let main: Vec<(f64, f64)> = (0..60)
        .map(|i| (90.0 + 40.0 * (f64::from(i) / 7.0).sin(), 12.0))
        .collect();
    let passage = walk([0.0, 0.0], &main);
    let branch = vec![(20.0, 12.0); 25];
    let detour = [passage[15][0], passage[15][1] - 60.0];
    let mut side = shots_between(passage[10], detour, 6);
    side.extend(shots_between(detour, passage[20], 6));
    let truth = [
        passage[0],
        passage[60],
        *walk(passage[30], &branch).last().unwrap(),
    ];

    let mut normal = Normal(20_261_230);
    let (mut inside, mut radii) = (0u32, 0.0);
    for _ in 0..trials {
        let survey_heading = errors.heading * normal.draw();
        let mut measure = |shots: &[(f64, f64)]| -> Vec<ShotData> {
            let heading = if errors.per_line {
                errors.heading * normal.draw()
            } else {
                survey_heading
            };
            shots
                .iter()
                .map(|&(azimuth, length)| {
                    flat(
                        (azimuth + heading + config.base_sigma_azimuth_deg * normal.draw())
                            .rem_euclid(360.0),
                        length + config.base_sigma_length_m * normal.draw(),
                    )
                })
                .collect()
        };
        let (main, side, branch) = (measure(&main), measure(&side), measure(&branch));
        let mut p = project();
        let a = add(&mut p, StartAt::New, main);
        let (from, back, fork) = (at(&p, a, 10), at(&p, a, 20), at(&p, a, 30));
        let s = add(&mut p, StartAt::Station(from), side);
        let c = add(&mut p, StartAt::Station(fork), branch);
        let entrances = [at(&p, a, 0), at(&p, a, 60), at(&p, c, 25)];
        for &k in known {
            let [x, y] = truth[k];
            let gps = gps_at(
                x + errors.gps * normal.draw(),
                y + errors.gps * normal.draw(),
            );
            p.push_datum(ZeroDatum::new(entrances[k], gps));
        }
        let end = at(&p, s, 12);
        p.push_closure(end, None, back, None, ClosureStrategy::Batch);
        let SurfaceEstimate::Estimated {
            latitude,
            longitude,
            radius_m,
            ..
        } = raw_estimate(&p, entrances[hidden])
        else {
            panic!("no estimate");
        };
        let (x, y) = crate::gps_to_local(&gps(latitude, longitude), &gps(LAT, LON));
        let miss = (x - truth[hidden][0]).hypot(y - truth[hidden][1]);
        inside += u32::from(miss <= radius_m);
        radii += radius_m;
    }
    (
        f64::from(inside) / f64::from(trials),
        radii / f64::from(trials),
    )
}

#[test]
fn a_hidden_entrance_is_inside_its_circle_about_95_percent_of_the_time() {
    for (known, hidden) in [
        (&[0][..], 1),
        (&[0][..], 2),
        (&[0, 1][..], 2),
        (&[0, 2][..], 1),
        (&[1, 2][..], 0),
    ] {
        let (inside, _) = coverage(known, hidden, ASSUMED, 500);
        // The circle encloses the error ellipse, so it holds more than 95%
        // when the error is mostly one way, never much less.
        assert!(
            (0.93..=1.0).contains(&inside),
            "known {known:?} hidden {hidden}: {inside}"
        );
    }
}

/// What the radius is worth when the survey is worse than assumed; run with
/// `--ignored --nocapture`.
#[test]
#[ignore = "prints a table, asserts nothing"]
#[expect(clippy::print_stdout, reason = "the table is the point")]
fn coverage_when_the_assumptions_are_wrong() {
    for (what, errors) in [
        ("as assumed", ASSUMED),
        (
            "heading 0.5 deg",
            Errors {
                heading: 0.5,
                ..ASSUMED
            },
        ),
        (
            "heading 2 deg",
            Errors {
                heading: 2.0,
                ..ASSUMED
            },
        ),
        (
            "heading 3 deg",
            Errors {
                heading: 3.0,
                ..ASSUMED
            },
        ),
        (
            "heading 1 deg per line",
            Errors {
                per_line: true,
                ..ASSUMED
            },
        ),
        (
            "GPS 10 m",
            Errors {
                gps: 10.0,
                ..ASSUMED
            },
        ),
        (
            "heading 2 deg, GPS 10 m",
            Errors {
                heading: 2.0,
                gps: 10.0,
                ..ASSUMED
            },
        ),
    ] {
        for (known, hidden) in [(&[0][..], 1), (&[0, 1][..], 2), (&[0, 2][..], 1)] {
            let (inside, radius) = coverage(known, hidden, errors, 500);
            println!("{what:26} known {known:?} hidden {hidden}: {inside:.3} inside, mean radius {radius:.1} m");
        }
    }
}
