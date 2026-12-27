//! Geographic helpers shared by the survey importers (Compass, Walls).
//!
//! Each importer keeps its own format-specific logic - the Compass datum table
//! and datum-implied hemisphere, the Walls signed-zone hemisphere and string
//! datum names - and calls into here only for the parts that are genuinely the
//! same: the `igrf` magnetic-declination boundary and the `proj4rs` UTM → WGS84
//! projection. Keeping those in one place means the external-crate API surface
//! is maintained once instead of drifting between the two parsers.

use chrono::{Datelike, NaiveDate};

/// International foot → meters. Shared by the Compass and Walls importers so the
/// conversion has a single source of truth.
pub const FEET_TO_METERS: f64 = 0.3048;

/// Round a converted survey length, depth, or LRUD (meters) to 0.1 mm
/// (`1e-4 m`) at the importer output boundary so feet-to-meter multiplication
/// (`* 0.3048`) and trig elevation walks do not serialize 17-digit IEEE 754
/// dust into canonical `.stalx` JSON. Non-finite values and huge values pass
/// through unchanged; `-0.0` normalizes to `0.0`.
pub fn round_survey_meters(v: f64) -> f64 {
    if !v.is_finite() || v.abs() >= 1e11 {
        return if v == 0.0 { 0.0 } else { v };
    }
    let r = (v * 10_000.0).round() / 10_000.0;
    if r == 0.0 {
        0.0
    } else {
        r
    }
}

/// Round a converted survey angle (degrees) to `0.001` deg (`1e-3 deg`) at the
/// importer output boundary. Non-finite values and huge values pass through
/// unchanged; `-0.0` normalizes to `0.0`.
pub fn round_survey_degrees(v: f64) -> f64 {
    if !v.is_finite() || v.abs() >= 1e11 {
        return if v == 0.0 { 0.0 } else { v };
    }
    let r = (v * 1_000.0).round() / 1_000.0;
    if r == 0.0 {
        0.0
    } else {
        r
    }
}

/// Round a converted survey azimuth (degrees) to `0.001` deg normalized into
/// `[0.0, 360.0)`. Non-finite values pass through unchanged.
pub fn round_survey_azimuth(v: f64) -> f64 {
    if !v.is_finite() {
        return v;
    }
    let r = round_survey_degrees(v.rem_euclid(360.0));
    if r >= 360.0 {
        0.0
    } else {
        r
    }
}

/// The most rounding may move a shot's horizontal leg (meters): the 0.1 mm
/// rounding step itself.
const MAX_ROUNDING_HORIZONTAL_SHIFT_M: f64 = 1e-4;

/// The slope-below-depth-change slack `Validator` allows (`1e-6` m), so a
/// rounded length that ties its rounded depth change is not reported.
const TRIANGLE_SLACK_M: f64 = 1e-6;

/// Horizontal leg of a shot from its slope length and depth change, the way
/// the model derives it (`0.0` when the slope is shorter than the change).
fn horizontal_leg(length: f64, dz: f64) -> f64 {
    let squared = length * length - dz * dz;
    if squared <= 0.0 {
        0.0
    } else {
        squared.sqrt()
    }
}

/// Round a shot's slope length (meters) at the importer output boundary
/// without moving its horizontal leg.
///
/// The model has no horizontal field: it derives one as
/// `sqrt(length^2 - dz^2)` from the stored length and depths. Near vertical
/// that is very sensitive, so rounding the length and the two depths
/// independently to 0.1 mm can draw a 30 m plumb leg 7.8 cm off vertical.
/// The length is therefore rounded to 0.1 mm only when that keeps the
/// horizontal leg within the rounding step of the unrounded one. Otherwise it
/// is the length that keeps the horizontal leg with the stored depths, on the
/// coarsest decimal grid that still does, or unrounded.
///
/// `length_m` and `raw_dz` are the unrounded slope length and absolute depth
/// change; `depth_in` and `depth_out` are the depths as stored (rounded). A
/// measurement already shorter than its depth change keeps its rounded
/// reading, so validation still reports it. A positive length never rounds to
/// `0.0`.
pub fn round_survey_length(length_m: f64, raw_dz: f64, depth_in: f64, depth_out: f64) -> f64 {
    let rounded = round_survey_meters(length_m);
    if !(length_m > 0.0 && length_m.is_finite() && raw_dz.is_finite()) {
        return rounded;
    }
    let chosen = if raw_dz > length_m + TRIANGLE_SLACK_M {
        rounded
    } else {
        let dz = (depth_out - depth_in).abs();
        let horizontal = horizontal_leg(length_m, raw_dz);
        let keeps = |candidate: f64| {
            candidate + TRIANGLE_SLACK_M >= dz
                && (horizontal_leg(candidate, dz) - horizontal).abs()
                    <= MAX_ROUNDING_HORIZONTAL_SHIFT_M
        };
        if keeps(rounded) {
            rounded
        } else {
            let exact = horizontal.hypot(dz);
            [1e4, 1e5, 1e6, 1e7, 1e8]
                .into_iter()
                .map(|scale| (exact * scale).round() / scale)
                .find(|&candidate| keeps(candidate))
                .unwrap_or(exact)
        }
    };
    if chosen == 0.0 {
        0.0001
    } else {
        chosen
    }
}

/// The length (meters) a leg with no usable tape length imports as.
///
/// The project model has no zero-length shot (`create_line` rejects one,
/// which fails the whole import), so a coincident-station tie - two names for
/// one point, or a tape reading of 0 - gets this negligible length instead: the
/// stations stay connected and effectively coincident. Shared so every importer
/// and the import funnel nudge by the same amount. Only the horizontal offset
/// collapses: the depth each end records is kept, so a tie with a depth step
/// is a vertical shot of one depth difference.
pub const COINCIDENT_TIE_EPSILON_M: f64 = 0.001;

/// Whether a resolved shot length (meters) is eligible to become a
/// [`COINCIDENT_TIE_EPSILON_M`] coincident-station tie on import: finite,
/// non-positive, and within the model's `MAX_MEASUREMENT_M` bound.
///
/// Negative lengths past `-MAX_MEASUREMENT_M` (for example `-1,000,010 m`) are
/// out-of-bounds measurements that the import funnel refuses rather than ties.
/// Shared by every parser preview/converter and the import funnel so they agree
/// at every boundary.
pub fn is_coincident_tie_length(length_m: f64) -> bool {
    length_m.is_finite() && length_m <= 0.0 && length_m >= -crate::models::survey::MAX_MEASUREMENT_M
}

/// Trim `s` and return the owned result only when it is non-empty - the survey
/// parsers' shared "skip blank fields" helper.
pub fn non_empty(s: &str) -> Option<String> {
    let t = s.trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// The dates the bundled geomagnetic model covers, as the importers name it to
/// the user. The vendored `igrf` crate carries IGRF-14 (`vendor/igrf`), which
/// is defined from 1900.0 up to, not including, 2030.0 (#811).
pub const IGRF_MODEL_SPAN: &str = "1900-01-01 to 2029-12-31";

/// IGRF magnetic declination (degrees) at `lat`/`lng` on `date`, or a
/// plain-language reason it could not be computed, written to finish a
/// sentence in an import receipt. A date outside [`IGRF_MODEL_SPAN`] returns
/// `Err`: the model can extrapolate, but the result is not a published value.
pub fn igrf_declination(lat: f64, lng: f64, date: NaiveDate) -> Result<f64, String> {
    let ordinal = u16::try_from(date.ordinal()).map_err(|_| "invalid day-of-year".to_string())?;
    let d = time::Date::from_ordinal_date(date.year(), ordinal)
        .map_err(|e| format!("invalid date: {e}"))?;
    // Never the error's `Debug` form: `DateOutOfRange` carries the whole
    // extrapolated field, and that is what reached the receipt before #811.
    igrf::declination(lat, lng, 0, d)
        .map(|field| field.d)
        .map_err(|e| match e {
            // The callers already name the date; the coordinates stay out of
            // the text, since warnings are logged and a cave's position is
            // often private.
            igrf::Error::DateOutOfRange(_) => format!(
                "the date is outside the dates the IGRF-14 geomagnetic model covers \
                 ({IGRF_MODEL_SPAN})"
            ),
            igrf::Error::LatitudeOutOfBounds => "the latitude is out of range".to_string(),
            igrf::Error::LongitudeOutOfBounds => "the longitude is out of range".to_string(),
        })
}

/// Project a UTM easting/northing (meters) in the given absolute `zone` and
/// hemisphere to WGS84 `(longitude, latitude)` in **degrees**.
///
/// `datum_token` is the proj4rs datum/ellipsoid clause the caller selected for
/// its format (e.g. `"datum=NAD83"`, `"ellps=WGS72"`, `"datum=WGS84"`). Returns
/// `None` if proj4rs cannot build the projection or transform the point.
pub fn project_utm(
    easting: f64,
    northing: f64,
    zone: u32,
    south: bool,
    datum_token: &str,
) -> Option<(f64, f64)> {
    let south_clause = if south { " +south" } else { "" };
    let to = proj4rs::Proj::from_proj_string("+proj=longlat +datum=WGS84 +no_defs").ok()?;
    let from = proj4rs::Proj::from_proj_string(&format!(
        "+proj=utm +zone={zone}{south_clause} +{datum_token} +units=m +no_defs"
    ))
    .ok()?;
    let (lon, lat, _) =
        proj4rs::adaptors::transform_xyz(&from, &to, easting, northing, 0.0).ok()?;
    Some((lon.to_degrees(), lat.to_degrees()))
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn project_utm_matches_known_reference() {
        // UTM zone 31N, easting 500000 (central meridian), northing 0 -> the
        // equator at 3°E. Returns (lon, lat).
        let (lon, lat) = project_utm(500_000.0, 0.0, 31, false, "datum=WGS84").unwrap();
        assert!((lon - 3.0).abs() < 1e-4, "lon {lon}");
        assert!(lat.abs() < 1e-4, "lat {lat}");
    }

    #[test]
    fn igrf_declination_rejects_out_of_range_year() {
        let date = NaiveDate::from_ymd_opt(2030, 1, 1).unwrap();
        let reason = igrf_declination(60.0, -150.0, date).unwrap_err();
        // #811: the reason finishes a sentence the user reads. It names the
        // date and the model's span, and carries none of the model's internals.
        assert_eq!(
            reason,
            "the date is outside the dates the IGRF-14 geomagnetic model covers \
             (1900-01-01 to 2029-12-31)"
        );
    }

    /// Both ends of [`IGRF_MODEL_SPAN`] are inside the model, the day after its
    /// end is not: the span the user is told is the span the model serves.
    #[test]
    fn igrf_declination_serves_exactly_the_span_it_names() {
        for (y, m, d) in [(1900, 1, 1), (2029, 12, 31)] {
            let date = NaiveDate::from_ymd_opt(y, m, d).unwrap();
            assert!(igrf_declination(10.0, 10.0, date).is_ok(), "{date}");
        }
        let after = NaiveDate::from_ymd_opt(2030, 1, 1).unwrap();
        assert!(igrf_declination(10.0, 10.0, after).is_err());
    }

    /// Coordinates never appear in the reason (it is logged with the import).
    #[test]
    fn an_out_of_range_coordinate_is_not_echoed() {
        let date = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
        let lat = igrf_declination(123.456, 0.0, date).unwrap_err();
        let lng = igrf_declination(0.0, 654.321, date).unwrap_err();
        assert!(
            !lat.contains("123") && !lng.contains("654"),
            "{lat} / {lng}"
        );
    }

    /// IGRF-14 declinations (degrees east) from the British Geological Survey's
    /// IGRF-14 calculator
    /// (`geomag.bgs.ac.uk/web_service/GMModels/igrf/14/`, altitude 0, queried
    /// 2026-11-19), at synthetic points. The dates cover the span IGRF-13 did
    /// not reach (2026 to its last days in 2029), the 2020-2025 interval
    /// IGRF-14 revised, a model boundary, and intervals it left unchanged.
    /// BGS reports three decimals, so 0.01 degree is two orders of rounding.
    #[test]
    fn igrf_declination_matches_the_bgs_igrf14_calculator() {
        let cases: [(f64, f64, (i32, u32, u32), f64); 9] = [
            (20.5, -87.3, (2026, 6, 15), -2.419),
            (60.0, -150.0, (2027, 1, 1), 13.848),
            (-33.9, 151.2, (2029, 12, 15), 12.881),
            (45.0, 5.0, (2022, 3, 1), 2.157),
            (10.0, 100.0, (2026, 11, 3), -0.418),
            (35.0, -110.0, (2010, 7, 1), 10.64),
            (51.5, 0.0, (1950, 1, 1), -9.053),
            (-45.0, -70.0, (2024, 12, 31), 7.078),
            (0.0, 0.0, (2025, 1, 1), -4.014),
        ];
        for (lat, lng, (y, m, d), expected) in cases {
            let date = NaiveDate::from_ymd_opt(y, m, d).unwrap();
            let got = igrf_declination(lat, lng, date).unwrap();
            assert!(
                (got - expected).abs() < 0.01,
                "({lat}, {lng}) on {date}: got {got:.4}, BGS IGRF-14 says {expected}"
            );
        }
    }

    /// Tripwire for the next expiry (#811): the bundled model must cover a
    /// survey dated today. It reads the wall clock on purpose and goes red on
    /// 2030-01-01, the first day a user's survey falls outside IGRF-14 - not
    /// earlier, when the next generation (IGRF-15, expected late 2029) may not
    /// exist yet and nothing could turn it green. Update `vendor/igrf/data` as
    /// MODIFICATIONS.md describes.
    #[test]
    fn the_bundled_model_covers_today() {
        let today = chrono::Utc::now().date_naive();
        assert!(
            igrf_declination(0.0, 0.0, today).is_ok(),
            "the bundled IGRF model does not cover today ({today}); update vendor/igrf \
             to the next IGRF generation (see vendor/igrf/MODIFICATIONS.md)"
        );
    }

    /// A 98.70 ft plumb leg after a 10 ft leg at -35: rounding the length and
    /// both depths independently left the slope 0.1 mm longer than the depth
    /// change, which drew the pit 7.8 cm off vertical.
    #[test]
    fn round_survey_length_keeps_a_plumb_leg_plumb() {
        let length = 98.70 * FEET_TO_METERS;
        let raw_in = 10.0 * FEET_TO_METERS * 35.0_f64.to_radians().sin();
        let raw_out = raw_in + length;
        let (depth_in, depth_out) = (round_survey_meters(raw_in), round_survey_meters(raw_out));
        let dz = depth_out - depth_in;
        assert!(
            horizontal_leg(round_survey_meters(length), dz) > 0.07,
            "the case no longer reproduces the plain-rounding stub"
        );
        let rounded = round_survey_length(length, raw_out - raw_in, depth_in, depth_out);
        assert!(horizontal_leg(rounded, dz) < 1e-6, "{rounded} over {dz}");
        assert!(rounded + TRIANGLE_SLACK_M >= dz);
        assert_eq!(rounded.to_bits(), 30.0837_f64.to_bits());
    }

    /// Every inclination from flat to plumb, feet and metric lengths, many
    /// starting depths: the stored horizontal leg stays within the rounding
    /// step of the unrounded one, the length stays within it of the reading
    /// and never below the stored depth change, and up to 45 degrees the
    /// length keeps the 0.1 mm grid.
    #[test]
    fn round_survey_length_never_moves_the_horizontal_leg() {
        let inclinations = [
            0.0, 14.25, 30.0, 45.0, 60.0, 80.0, 85.0, 89.5, 89.9, 89.99, 90.0,
        ];
        for k in 0..400_u32 {
            let step = f64::from(k);
            for length in [(3.0 + 0.37 * step) * FEET_TO_METERS, 0.5 + 0.0731 * step] {
                let raw_in = (0.123_456_7 * step) % 97.0;
                for inc in inclinations {
                    let raw_dz = length * f64::to_radians(inc).sin();
                    let raw_out = raw_in + raw_dz;
                    let depth_in = round_survey_meters(raw_in);
                    let depth_out = round_survey_meters(raw_out);
                    let dz = (depth_out - depth_in).abs();
                    let got = round_survey_length(length, raw_dz.abs(), depth_in, depth_out);
                    let want = horizontal_leg(length, raw_dz.abs());
                    let shift = (horizontal_leg(got, dz) - want).abs();
                    assert!(
                        shift <= MAX_ROUNDING_HORIZONTAL_SHIFT_M + 1e-9,
                        "{length} m at {inc}: horizontal moved {shift}"
                    );
                    assert!(got + TRIANGLE_SLACK_M >= dz, "{got} below {dz}");
                    assert!((got - length).abs() <= 1.5e-4 + 1e-9, "{got} vs {length}");
                    if inc <= 45.0 {
                        assert_eq!(got.to_bits(), round_survey_meters(got).to_bits());
                    }
                    if inc == 0.0 {
                        assert_eq!(got.to_bits(), round_survey_meters(length).to_bits());
                    }
                }
            }
        }
    }

    #[test]
    fn round_survey_length_keeps_a_too_short_reading_and_a_tiny_length() {
        // Shorter than its depth change: validation must still see it.
        assert_eq!(
            round_survey_length(5.00004, 6.0, 0.0, 6.0).to_bits(),
            5.0_f64.to_bits()
        );
        assert_eq!(
            round_survey_length(0.00003, 0.0, 1.0, 1.0).to_bits(),
            0.0001_f64.to_bits()
        );
        assert_eq!(
            round_survey_length(0.0, 0.0, 1.0, 1.0).to_bits(),
            0.0_f64.to_bits()
        );
    }

    #[test]
    fn coincident_tie_length_respects_measurement_bound() {
        let bound = crate::models::survey::MAX_MEASUREMENT_M;
        assert!(is_coincident_tie_length(0.0));
        assert!(is_coincident_tie_length(-0.0));
        assert!(is_coincident_tie_length(-5.0));
        assert!(is_coincident_tie_length(-bound));
        assert!(!is_coincident_tie_length(-bound - 0.001));
        assert!(!is_coincident_tie_length(-1_000_010.0));
        assert!(!is_coincident_tie_length(0.001));
        assert!(!is_coincident_tie_length(10.0));
        assert!(!is_coincident_tie_length(f64::NAN));
        assert!(!is_coincident_tie_length(f64::INFINITY));
        assert!(!is_coincident_tie_length(f64::NEG_INFINITY));
    }
}
