//! Where a station is on the surface, and how far off that may be.
//!
//! The position is the Closures Computed View's. The radius propagates errors
//! through that view's own equations: solving them for a unit current at the
//! station gives how much each shot and each held GPS position moves it.
//! Three kinds of error use those influences:
//!
//! - **Random**, per shot, from the solve's weights; independent, so
//!   variances add.
//! - **Heading**, one constant compass or declination offset shared by every
//!   shot (scaled by line quality), so its effects add as vectors. The solve's
//!   independent errors average such an offset away.
//! - **GPS**, per datum. The solve holds a datum exactly; its GPS is not exact.
//!
//! Shot errors are widened when a loop or a GPS fix misses by more than they
//! predict.

use std::collections::{BTreeMap, VecDeque};

use super::{ComponentSystem, End, ShotSigmas, SolveInput};
use crate::config::ClosureAdjustmentConfig;
use crate::station::DatumRole;
use crate::survey::graph::ShotEdge;
use crate::survey::lsq::Grounded;
use crate::survey::{AdjustedPositions, Project, RawPositions};
use crate::{local_to_gps, StationId, SurfaceEstimate};

/// The assumed constant heading error of a line of quality 1, 1-sigma.
const HEADING_SIGMA_DEG: f64 = 1.0;
/// The assumed error of a GPS position entered without an accuracy, 1-sigma
/// per axis.
const UNSTATED_GPS_SIGMA_M: f64 = 5.0;
/// Radius of the circle holding 95% of a round 2D normal, in sigmas:
/// `sqrt(-2 ln 0.05)`.
const R95_SIGMAS: f64 = 2.447_746_830_680_816;
/// How far the pull of all the GPS on a station may be from exactly one, which
/// leaves room for a solve that stops at its tolerance.
const GPS_REACH_TOLERANCE: f64 = 1e-3;

/// The error of a position, by kind (module docs).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(super) struct PositionError {
    /// Random shot variance, per axis.
    pub random: [f64; 2],
    /// Displacement by a 1-sigma heading error.
    pub heading: [f64; 2],
    /// GPS variance, per axis.
    pub gps: [f64; 2],
    /// Known displacement of the held positions from their GPS.
    pub offset: [f64; 2],
}

impl PositionError {
    /// Add a shot whose vector moves the position by `gain` per axis.
    fn add_shot(&mut self, gain: [f64; 2], vector: [f64; 2], variance: [f64; 2], quality: f64) {
        let heading = HEADING_SIGMA_DEG.to_radians() * positive_or_one(quality);
        for (sum, (g, v)) in self.random.iter_mut().zip(gain.iter().zip(variance)) {
            *sum += g * g * v;
        }
        self.heading[0] += gain[0] * heading * vector[1];
        self.heading[1] -= gain[1] * heading * vector[0];
    }

    /// The 95% radius with shot errors widened by `scale`: the circle around
    /// the error ellipse, so never too small for its long axis.
    fn radius(&self, scale: f64) -> f64 {
        let s2 = scale * scale;
        let entry = |i: usize, j: usize| {
            let shared = s2 * self.heading[i] * self.heading[j] + self.offset[i] * self.offset[j];
            if i == j {
                shared + s2 * self.random[i] + self.gps[i]
            } else {
                shared
            }
        };
        let (a, b, c) = (entry(0, 0), entry(0, 1), entry(1, 1));
        let largest = f64::midpoint(a, c) + ((a - c) / 2.0).hypot(b);
        R95_SIGMAS * largest.sqrt()
    }

    /// The error of the difference of two independently placed positions.
    fn between(&self, other: &Self) -> Self {
        let add = |a: [f64; 2], b: [f64; 2]| [a[0] + b[0], a[1] + b[1]];
        let sub = |a: [f64; 2], b: [f64; 2]| [a[0] - b[0], a[1] - b[1]];
        Self {
            random: add(self.random, other.random),
            heading: sub(self.heading, other.heading),
            gps: add(self.gps, other.gps),
            offset: sub(self.offset, other.offset),
        }
    }
}

fn positive_or_one(quality: f64) -> f64 {
    if quality.is_finite() && quality > 0.0 {
        quality
    } else {
        1.0
    }
}

/// A shot as a step between two stations of a component.
struct Step {
    to: usize,
    vector: [f64; 2],
    variance: [f64; 2],
    quality: f64,
}

impl Project {
    /// The estimated surface position of `station` in the Closures Computed
    /// View `adjusted`, solved from `raw` under `config`. `None` for a station
    /// on no line.
    pub fn surface_estimate(
        &self,
        raw: &RawPositions,
        adjusted: &AdjustedPositions,
        config: &ClosureAdjustmentConfig,
        station: StationId,
    ) -> Option<SurfaceEstimate> {
        let topology = self.topology();
        let dense = topology.dense(station)?;
        let component = topology.component_of(station)?;
        let aligned = self.closure_alignment(raw);
        let skipped = self.closures_across_one_shot_with(&aligned);
        let roles = self.datum_roles();
        let root = self.solve_partition(&skipped, &roles).solve_of[component];
        let (input, lines, _) = self
            .solve_inputs(raw, &aligned, &skipped, &roles, Some(root))
            .into_iter()
            .find(|(input, _, _)| input.stations.binary_search(&dense).is_ok())?;
        if input.placement.is_empty() {
            return Some(SurfaceEstimate::NoGps);
        }
        if adjusted
            .failures()
            .iter()
            .any(|f| f.lines.iter().any(|l| lines.binary_search(l).is_ok()))
        {
            return Some(SurfaceEstimate::NotSolved);
        }
        let raw_xy: Vec<[f64; 2]> = topology
            .stations()
            .iter()
            .map(|&s| raw.xy(s).unwrap_or([0.0, 0.0]))
            .collect();
        let Ok(system) = self.assemble_component(&raw_xy, &input, config) else {
            return Some(SurfaceEstimate::NotSolved);
        };

        let steps = self.component_steps(&input, config);
        let Some(error) = self.position_error(&input, &system, &steps, &roles, dense) else {
            return Some(SurfaceEstimate::NotSolved);
        };
        let scale = self.disagreement(raw, &raw_xy, &input, &steps, &roles);

        let frame = self.datums.get(self.frame_datum()?)?.gps;
        let [east, north] = adjusted.xy(station)?;
        let Some((latitude, longitude)) = local_to_gps(east, north, &frame) else {
            return Some(SurfaceEstimate::NotSolved);
        };
        let radius_m = error.radius(scale);
        let nearest_gps_m = self
            .datums
            .iter()
            .filter(|d| {
                topology
                    .dense(d.station)
                    .is_some_and(|s| input.stations.binary_search(&s).is_ok())
            })
            .filter_map(|d| adjusted.xy(d.station))
            .map(|[x, y]| (x - east).hypot(y - north))
            .min_by(f64::total_cmp)?;
        if !(radius_m.is_finite() && latitude.is_finite() && longitude.is_finite()) {
            return Some(SurfaceEstimate::NotSolved);
        }
        Some(SurfaceEstimate::Estimated {
            latitude,
            longitude,
            radius_m,
            nearest_gps_m,
            survey_disagrees: scale > 1.0,
        })
    }

    /// Per station of the component, the shots leaving it.
    fn component_steps(
        &self,
        input: &SolveInput<'_>,
        config: &ClosureAdjustmentConfig,
    ) -> Vec<Vec<Step>> {
        let mut steps: Vec<Vec<Step>> = Vec::new();
        steps.resize_with(input.stations.len(), Vec::new);
        for edge in &input.shots {
            let ShotEdge {
                from,
                to,
                line,
                index,
                ..
            } = *edge;
            let (Ok(a), Ok(b)) = (
                input.stations.binary_search(&from),
                input.stations.binary_search(&to),
            ) else {
                continue;
            };
            let shot = &line.shots[index];
            let reference = self.azimuth_reference_for(line);
            let v = shot.vector(reference);
            let az = shot.average_azimuth_true_rad(reference);
            let variance = ShotSigmas::of(config, line.quality, shot.length, az)
                .axes
                .map(|s| s * s);
            for (at, to, vector) in [(a, b, [v[0], v[1]]), (b, a, [-v[0], -v[1]])] {
                steps[at].push(Step {
                    to,
                    vector,
                    variance,
                    quality: line.quality,
                });
            }
        }
        steps
    }

    /// The error of the solved position of the dense station `station`, or
    /// `None` when the solve does not carry a GPS all the way to it.
    fn position_error(
        &self,
        input: &SolveInput<'_>,
        system: &ComponentSystem,
        steps: &[Vec<Step>],
        roles: &[Option<DatumRole>],
        station: usize,
    ) -> Option<PositionError> {
        let start = input.stations.binary_search(&station).ok()?;
        // A dead end keeps its measured shots from where it leaves the solve.
        let (attachment, mut error) = spur_path(system, steps, start);
        let root = system.group[attachment];
        let mut held: BTreeMap<usize, [f64; 2]> = BTreeMap::new();
        let mut soft_reach = [0.0; 2];
        if let Some(unknown) = system.unknown[root] {
            let mut unit = vec![0.0; system.n];
            unit[unknown] = 1.0;
            let (ux, uy) = Grounded::factor(&system.ground[0], &system.ground[1], &system.adj)
                .solve(&unit, &unit);
            let influence = |end: End| match end {
                End::Free(i) => [ux[i], uy[i]],
                End::Held(..) => [0.0, 0.0],
            };
            for o in &system.observations {
                let (from, to) = (influence(o.from), influence(o.to));
                let gain = [0, 1].map(|k| o.weights[k] * (to[k] - from[k]));
                let variance = o.weights.map(|w| if w > 0.0 { 1.0 / w } else { 0.0 });
                error.add_shot(gain, o.vector, variance, o.quality);
                for (end, other) in [(o.from, to), (o.to, from)] {
                    if let End::Held(root, _) = end {
                        let sum = held.entry(root).or_default();
                        for k in 0..2 {
                            sum[k] += o.weights[k] * other[k];
                        }
                    }
                }
            }
            for fix in &system.soft {
                let u = [ux[fix.group], uy[fix.group]];
                for k in 0..2 {
                    error.gps[k] += fix.weight * u[k] * u[k];
                    soft_reach[k] += fix.weight * u[k];
                }
            }
        } else {
            held.insert(root, [1.0, 1.0]);
        }

        // A shift of every GPS shifts the station by as much. Less means the
        // station is not placed by them, and the error above is too small.
        let reach = held
            .values()
            .fold(soft_reach, |sum, gain| [sum[0] + gain[0], sum[1] + gain[1]]);
        if reach
            .iter()
            .any(|r| !((r - 1.0).abs() < GPS_REACH_TOLERANCE))
        {
            return None;
        }

        let sources = self.held_gps(input, &system.group, roles);
        for (root, gain) in held {
            let (sigma, offset) = sources.get(&root).copied()?;
            for k in 0..2 {
                error.gps[k] += (gain[k] * sigma).powi(2);
                error.offset[k] += gain[k] * offset[k];
            }
        }
        Some(error)
    }

    /// Per held group, the error of the GPS it is held at and how far it is
    /// held from that GPS. A placement datum wins over a fix in its group, as
    /// in the solve.
    fn held_gps(
        &self,
        input: &SolveInput<'_>,
        group: &[usize],
        roles: &[Option<DatumRole>],
    ) -> BTreeMap<usize, (f64, [f64; 2])> {
        let mut out = BTreeMap::new();
        for wanted in [DatumRole::Placement, DatumRole::GpsFix] {
            for (datum, role) in self.datums.iter().zip(roles) {
                let soft = datum.soft_accuracy_m();
                if *role != Some(wanted) || (wanted == DatumRole::GpsFix && soft.is_some()) {
                    continue;
                }
                let local = self
                    .topology()
                    .dense(datum.station)
                    .and_then(|d| input.stations.binary_search(&d).ok());
                if let Some(local) = local {
                    out.entry(group[local]).or_insert((
                        soft.unwrap_or(UNSTATED_GPS_SIGMA_M),
                        datum.correction_or_zero(),
                    ));
                }
            }
        }
        out
    }

    /// How many times larger than predicted the worst measured disagreement of
    /// the component is, at least 1: each GPS fix against the survey from its
    /// placement datum, and each closure against the shots between its ends.
    fn disagreement(
        &self,
        raw: &RawPositions,
        raw_xy: &[[f64; 2]],
        input: &SolveInput<'_>,
        steps: &[Vec<Step>],
        roles: &[Option<DatumRole>],
    ) -> f64 {
        let topology = self.topology();
        let local = |s: StationId| {
            topology
                .dense(s)
                .and_then(|d| input.stations.binary_search(&d).ok())
        };
        let sources: Vec<(usize, PositionError)> = self
            .datums
            .iter()
            .zip(roles)
            .filter(|(_, role)| **role == Some(DatumRole::Placement))
            .filter_map(|(d, _)| {
                let sigma = d.soft_accuracy_m().unwrap_or(UNSTATED_GPS_SIGMA_M);
                let error = PositionError {
                    gps: [sigma * sigma; 2],
                    offset: d.correction_or_zero(),
                    ..PositionError::default()
                };
                Some((local(d.station)?, error))
            })
            .collect();
        let placed = errors_along_shots(steps, &sources, None);
        let mut worst: f64 = 1.0;
        let mut compare = |gap: f64, predicted: PositionError| {
            let radius = predicted.radius(1.0);
            if gap.is_finite() && radius > 0.0 {
                worst = worst.max(gap / radius);
            }
        };
        for (d, gap) in self.gps_fix_gaps_from(raw) {
            let datum = &self.datums[d];
            let Some(mut predicted) = local(datum.station).and_then(|l| placed[l]) else {
                continue;
            };
            let sigma = datum.soft_accuracy_m().unwrap_or(UNSTATED_GPS_SIGMA_M);
            predicted.gps = predicted.gps.map(|v| v + sigma * sigma);
            compare(gap.gap_m, predicted);
        }
        for &i in &input.adjusted {
            let closure = &self.closures[i];
            let (Some(a), Some(b)) = (local(closure.a), local(closure.b)) else {
                continue;
            };
            let (pa, pb) = (raw_xy[input.stations[a]], raw_xy[input.stations[b]]);
            let gap = (pa[0] - pb[0]).hypot(pa[1] - pb[1]);
            let along = errors_along_shots(steps, &[(a, PositionError::default())], Some(b))[b];
            let predicted = along.or_else(|| Some(placed[a]?.between(&placed[b]?)));
            if let Some(predicted) = predicted {
                compare(gap, predicted);
            }
        }
        worst
    }
}

/// The station a dead end leaves the solve at, and the error of the shots from
/// there to `start`. A station that is on no dead end is its own attachment.
fn spur_path(
    system: &ComponentSystem,
    steps: &[Vec<Step>],
    start: usize,
) -> (usize, PositionError) {
    let mut seen: BTreeMap<usize, PositionError> = BTreeMap::new();
    seen.insert(start, PositionError::default());
    let mut queue = VecDeque::from([start]);
    while let Some(u) = queue.pop_front() {
        let error = seen[&u];
        if !system.pruned[u] {
            return (u, error);
        }
        for step in &steps[u] {
            if seen.contains_key(&step.to) {
                continue;
            }
            let mut next = error;
            // Walked away from `start`, so the shot counts backwards.
            next.add_shot([-1.0, -1.0], step.vector, step.variance, step.quality);
            seen.insert(step.to, next);
            queue.push_back(step.to);
        }
    }
    (start, PositionError::default())
}

/// The error of every station placed from the nearest of `sources` (in shots)
/// along the shots, stopping once `target` is reached.
fn errors_along_shots(
    steps: &[Vec<Step>],
    sources: &[(usize, PositionError)],
    target: Option<usize>,
) -> Vec<Option<PositionError>> {
    let mut out: Vec<Option<PositionError>> = vec![None; steps.len()];
    let mut queue = VecDeque::new();
    for &(at, error) in sources {
        if out[at].is_none() {
            out[at] = Some(error);
            queue.push_back(at);
        }
    }
    while let Some(u) = queue.pop_front() {
        if target == Some(u) {
            break;
        }
        let Some(error) = out[u] else { continue };
        for step in &steps[u] {
            if out[step.to].is_none() {
                let mut next = error;
                next.add_shot([1.0, 1.0], step.vector, step.variance, step.quality);
                out[step.to] = Some(next);
                queue.push_back(step.to);
            }
        }
    }
    out
}

#[cfg(test)]
#[path = "surface_tests.rs"]
mod surface_tests;
