//! Bounds for measurements and derived coordinates.

use super::{NumberField, Project, Violation, Violations, MAX_COORDINATE_M, MAX_MEASUREMENT_M};
use crate::MAX_DEPTH_REFERENCE_M;

impl Project {
    pub(super) fn check_numbers(&self, out: &mut Violations<'_>) {
        let measurement = Some(MAX_MEASUREMENT_M);
        let coordinate = Some(MAX_COORDINATE_M);
        let check = |out: &mut Violations<'_>, field: NumberField, value: f64| {
            let bound = match &field {
                NumberField::Shot { field: name, .. } if is_measurement(name) => measurement,
                NumberField::HandMove { .. }
                | NumberField::DatumCorrection { .. }
                | NumberField::Placement { .. } => coordinate,
                NumberField::LineQuality { .. } => {
                    if !value.is_finite() {
                        out.push(Violation::NonFinite { field, value });
                    } else if value <= 0.0 {
                        out.push(Violation::OutOfBounds {
                            field,
                            value,
                            bound: 0.0,
                        });
                    }
                    return;
                }
                NumberField::DatumGps {
                    field: "latitude", ..
                } => Some(90.0),
                NumberField::DatumGps {
                    field: "longitude", ..
                } => Some(180.0),
                NumberField::DatumGps {
                    field: "depth reference",
                    ..
                } => Some(MAX_DEPTH_REFERENCE_M),
                _ => None,
            };
            if !value.is_finite() {
                out.push(Violation::NonFinite { field, value });
            } else if let Some(bound) = bound.filter(|b| value.abs() > *b) {
                out.push(Violation::OutOfBounds {
                    field,
                    value,
                    bound,
                });
            }
        };
        for line in &self.lines {
            if out.stop() {
                return;
            }
            check(
                out,
                NumberField::LineQuality { line: line.id },
                line.quality,
            );
            if let Some(reference) = line.azimuth_reference {
                check(
                    out,
                    NumberField::LineAzimuthCorrection { line: line.id },
                    reference.correction,
                );
            }
            for (&station, hand) in &line.hand_moves {
                if out.stop() {
                    return;
                }
                for (axis, &value) in hand.iter().enumerate() {
                    check(
                        out,
                        NumberField::HandMove {
                            line: line.id,
                            station,
                            axis,
                        },
                        value,
                    );
                }
            }
            for (index, shot) in line.shots.iter().enumerate() {
                if out.stop() {
                    return;
                }
                for (field, value) in shot.numbers() {
                    if let Some(value) = value {
                        check(
                            out,
                            NumberField::Shot {
                                line: line.id,
                                index,
                                field,
                            },
                            value,
                        );
                    }
                }
            }
        }
        for (datum, d) in self.datums.iter().enumerate() {
            if out.stop() {
                return;
            }
            for (field, value) in [
                ("latitude", d.gps.latitude),
                ("longitude", d.gps.longitude),
                ("depth reference", d.gps.depth_reference),
            ] {
                check(out, NumberField::DatumGps { datum, field }, value);
            }
            if let Some(accuracy) = d.accuracy_m {
                check(out, NumberField::DatumAccuracy { datum }, accuracy);
            }
            if let Some(correction) = d.correction {
                for (axis, value) in correction.into_iter().enumerate() {
                    check(out, NumberField::DatumCorrection { datum, axis }, value);
                }
            }
        }
        for (placement, p) in self.placements.iter().enumerate() {
            if out.stop() {
                return;
            }
            check(out, NumberField::Placement { placement, axis: 0 }, p.x);
            check(out, NumberField::Placement { placement, axis: 1 }, p.y);
        }
        if let Some(elevation) = self.settings.surface_elevation {
            check(out, NumberField::SurfaceElevation, elevation);
        }
        if let Some(reference) = self.settings.default_azimuth_reference {
            check(
                out,
                NumberField::DefaultAzimuthCorrection,
                reference.correction,
            );
        }
        let v = &self.settings.validation;
        for (field, value) in [
            ("warn_shot_length_min", v.warn_shot_length_min),
            ("warn_shot_length_max", v.warn_shot_length_max),
            (
                "warn_depth_change_per_shot_max",
                v.warn_depth_change_per_shot_max,
            ),
            ("warn_azimuth_deviation_max", v.warn_azimuth_deviation_max),
            ("azimuth_diff_threshold", v.azimuth_diff_threshold),
            ("pitch_diff_threshold", v.pitch_diff_threshold),
            (
                "inclination_depth_diff_threshold",
                v.inclination_depth_diff_threshold,
            ),
        ] {
            check(out, NumberField::ValidationThreshold { field }, value);
        }
    }
}

/// Whether a shot field is a distance bounded by [`MAX_MEASUREMENT_M`] (the
/// angles and the temperature are not).
fn is_measurement(field: &str) -> bool {
    matches!(
        field,
        "length" | "depth_in" | "depth_out" | "left" | "right" | "up" | "down"
    )
}
