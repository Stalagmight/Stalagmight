//! Which of an Ariane file's GPS readings is THE georeference of the file
//! (#636).
//!
//! It supplies the position the declination is modelled at (`azimuth`) and the
//! coordinates the import dialog offers when the first imported line carries
//! none of its own.

use std::collections::{HashMap, HashSet};

use super::{RawShot, TmlShotType};
use crate::models::GpsCoordinates;

/// `(latitude, longitude)` of the file's georeference, or `None` when no shot
/// records a position (`0.0/0.0` is Ariane's no-data value).
///
/// The reading on the START with the lowest id: Ariane records an entrance's
/// fix on its START. When no START has one, the lowest-id shot that does.
/// Rows the import has no use for do not count: a START no shot hangs from,
/// and a row whose id a later one repeats (`build_lines` keeps the last).
/// A position that cannot exist (latitude past the pole) is used only when the
/// file has no other, so that the import can still report it.
///
/// Decided on the shots as the FILE has them, never on the lines built from
/// them. How a file splits into lines rests on its passage lengths, and the
/// first reading in line order could change with nothing but the unit those
/// lengths were written in.
pub(super) fn pick(raw_shots: &[RawShot]) -> Option<(f64, f64)> {
    // One row per id, so the ids below are unique and the map's order is moot.
    let by_id: HashMap<i64, &RawShot> = raw_shots.iter().map(|s| (s.id, s)).collect();
    let is_start = |s: &RawShot| s.shot_type == TmlShotType::Start;
    let parents: HashSet<i64> = by_id
        .values()
        .filter(|s| !is_start(s))
        .map(|s| s.from_id)
        .collect();
    by_id
        .values()
        .filter(|s| s.latitude.abs() > f64::EPSILON || s.longitude.abs() > f64::EPSILON)
        .filter(|s| !is_start(s) || parents.contains(&s.id))
        .min_by_key(|s| {
            let unusable = GpsCoordinates::new(s.latitude, s.longitude, 0.0).is_err();
            (unusable, !is_start(s), s.id)
        })
        .map(|s| (s.latitude, s.longitude))
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: a failed unwrap is the failure report"
)]
mod tests {
    use crate::models::{AzimuthReference, CorrectionSource};
    use crate::parsers::tml::test_helpers::{parse_synthetic_tmlu, wrap_xml_with};
    use crate::parsers::tml::{convert_tml_to_import_configs, TmlFile};

    /// One row of a synthetic file, its length in metres.
    #[derive(Clone, Copy)]
    struct Row {
        id: i64,
        from: i64,
        kind: &'static str,
        azimuth: f64,
        length: f64,
        gps: (f64, f64),
        date: &'static str,
    }

    const DATE: &str = "2024-06-15";

    fn start(id: i64, gps: (f64, f64)) -> Row {
        Row {
            id,
            from: -1,
            kind: "START",
            azimuth: 0.0,
            length: 0.0,
            gps,
            date: DATE,
        }
    }

    fn real(id: i64, from: i64, azimuth: f64, length: f64, gps: (f64, f64)) -> Row {
        Row {
            id,
            from,
            kind: "REAL",
            azimuth,
            length,
            gps,
            date: DATE,
        }
    }

    const NONE: (f64, f64) = (0.0, 0.0);

    /// The file of `rows` with its lengths in `unit`, to full precision.
    fn file(unit: &str, rows: &[Row]) -> TmlFile {
        written(unit, |length| length.to_string(), rows)
    }

    /// The file of `rows` in feet with two decimals, as Ariane writes it.
    fn ariane_feet(rows: &[Row]) -> TmlFile {
        written("ft", |length| format!("{length:.2}"), rows)
    }

    fn written(unit: &str, text: impl Fn(f64) -> String, rows: &[Row]) -> TmlFile {
        let metres_per_unit = if unit == "ft" { 0.3048 } else { 1.0 };
        let xml: Vec<String> = rows
            .iter()
            .map(|r| {
                format!(
                    r"<SurveyData>
    <ID>{}</ID><FromID>{}</FromID><ClosureToID>-1</ClosureToID>
    <Type>{}</Type><Section>Main</Section>
    <Azimut>{}</Azimut><Length>{}</Length><Depth>0.0</Depth><DepthIn>0.0</DepthIn>
    <Inclination>0.0</Inclination>
    <Left>0.0</Left><Right>0.0</Right><Up>0.0</Up><Down>0.0</Down>
    <Date>{}</Date><Color>0x8f6112ff</Color><Excluded>false</Excluded>
    <Latitude>{:?}</Latitude><Longitude>{:?}</Longitude>
</SurveyData>",
                    r.id,
                    r.from,
                    r.kind,
                    r.azimuth,
                    text(r.length / metres_per_unit),
                    r.date,
                    r.gps.0,
                    r.gps.1,
                )
            })
            .collect();
        parse_synthetic_tmlu(&wrap_xml_with(unit, 0.0, &xml.join("\n")))
    }

    fn picked(rows: &[Row]) -> Option<(f64, f64)> {
        file("m", rows)
            .geo_coding
            .map(|g| (g.latitude, g.longitude))
    }

    /// The shot ids of each line, in line order.
    fn split(tml: &TmlFile) -> Vec<Vec<i64>> {
        tml.lines
            .iter()
            .map(|l| l.shots.iter().map(|s| s.id).collect())
            .collect()
    }

    /// The north reference (declination and its epoch) of each line.
    fn references(tml: &TmlFile) -> Vec<Option<AzimuthReference>> {
        let (configs, _, _) = convert_tml_to_import_configs(tml, false, false).unwrap();
        configs.into_iter().map(|c| c.azimuth_reference).collect()
    }

    /// A junction where one passage is 10.0 m and turns, and the other is four
    /// 2.0 m shots straight ahead: exactly 80% of the longer. Each passage
    /// carries a GPS reading of its own.
    fn junction_at_the_limit() -> Vec<Row> {
        vec![
            start(0, NONE),
            real(1, 0, 90.0, 5.0, NONE),
            real(2, 1, 180.0, 10.0, (21.0, -88.0)),
            real(3, 1, 90.0, 2.0, (20.0, -87.0)),
            real(4, 3, 90.0, 2.0, NONE),
            real(5, 4, 90.0, 2.0, NONE),
            real(6, 5, 90.0, 2.0, NONE),
        ]
    }

    #[test]
    fn a_file_in_metres_and_the_same_file_in_feet_import_alike() {
        let rows = junction_at_the_limit();
        let (metres, feet) = (file("m", &rows), file("ft", &rows));

        assert_eq!(split(&metres), vec![vec![1, 3, 4, 5, 6], vec![2]]);
        assert_eq!(
            split(&feet),
            split(&metres),
            "the lines the file splits into"
        );
        let gps = |f: &TmlFile| f.geo_coding.map(|g| (g.latitude, g.longitude));
        assert_eq!(gps(&metres), Some((21.0, -88.0)), "shot 2, the lowest id");
        assert_eq!(gps(&feet), gps(&metres), "the georeference");
        assert_eq!(references(&feet), references(&metres));
    }

    /// Two decimals of a foot put this junction truly under the limit, so the
    /// file splits differently - and still has the same position and the same
    /// declination, whichever shot was surveyed first.
    #[test]
    fn neither_position_nor_declination_follows_how_the_file_splits() {
        for (undated, old) in [(&[][..], 3), (&[], 2), (&[1, 2], 5)] {
            let mut rows = junction_at_the_limit();
            for row in &mut rows {
                if undated.contains(&row.id) {
                    row.date = "";
                }
                if row.id == old {
                    row.date = "1995-03-01";
                }
            }
            let (metres, feet) = (file("m", &rows), ariane_feet(&rows));
            assert_ne!(split(&feet), split(&metres), "setup");
            for tml in [&metres, &feet] {
                let gps = tml.geo_coding.map(|g| (g.latitude, g.longitude));
                assert_eq!(gps, Some((21.0, -88.0)));
                for reference in references(tml) {
                    assert_eq!(
                        reference.unwrap().source,
                        CorrectionSource::IgrfAuto { epoch_year: 1995 },
                        "shot {old}"
                    );
                }
            }
            assert_eq!(references(&feet), references(&metres), "shot {old}");
        }
    }

    /// Of two rows with one id the import keeps the last, so its reading counts.
    #[test]
    fn a_repeated_id_reads_the_row_the_import_keeps() {
        let tml = file(
            "m",
            &[
                start(0, (20.0, -87.0)),
                start(0, (21.0, -88.0)),
                real(1, 0, 0.0, 5.0, NONE),
            ],
        );
        let gps = tml.geo_coding.map(|g| (g.latitude, g.longitude));
        assert_eq!(gps, Some((21.0, -88.0)));
        let first = &tml.lines[0].shots[0];
        assert_eq!(gps, Some((first.latitude, first.longitude)));
    }

    #[test]
    fn a_start_with_no_shots_does_not_count() {
        let alone = start(0, (30.0, -80.0));
        let shots = [start(5, NONE), real(6, 5, 0.0, 5.0, (20.0, -87.0))];
        assert_eq!(picked(&[alone, shots[0], shots[1]]), Some((20.0, -87.0)));
        assert_eq!(picked(&[alone]), None);
    }

    /// The chain that keeps the line's own name is the longest one; two of the
    /// same length keep the file's order, not whichever sum rounds higher.
    #[test]
    fn two_entrances_of_the_same_length_keep_the_files_order_in_either_unit() {
        // Ten 0.8 m shots, then one of 8.0 m: as metres the ten sum to a hair less.
        let mut rows = vec![start(0, NONE)];
        rows.extend((1..=10).map(|id| real(id, id - 1, 0.0, 0.8, NONE)));
        rows.extend([start(11, NONE), real(12, 11, 0.0, 8.0, NONE)]);
        for unit in ["m", "ft"] {
            let tml = file(unit, &rows);
            assert_eq!(
                split(&tml),
                vec![(1..=10).collect::<Vec<_>>(), vec![12]],
                "{unit}"
            );
            assert_eq!(tml.lines[0].name, "Main", "{unit}");
        }
    }

    /// Only a passage AT 80% was decided by rounding: one measurably under it
    /// is out as before, straight ahead or not.
    #[test]
    fn a_passage_a_millimetre_under_the_limit_does_not_continue_the_line() {
        let mut rows = junction_at_the_limit();
        rows[6].length = 1.999;
        for unit in ["m", "ft"] {
            assert_eq!(
                split(&file(unit, &rows)),
                vec![vec![1, 2], vec![3, 4, 5, 6]],
                "{unit}"
            );
        }
    }

    #[test]
    fn the_lowest_id_start_wins_over_any_other_reading() {
        // An ordinary shot with a lower id, a START listed first with a higher
        // one, and the shot after the START with a reading of its own.
        assert_eq!(
            picked(&[
                start(9, (30.0, -80.0)),
                real(10, 9, 0.0, 5.0, NONE),
                real(1, 4, 0.0, 5.0, (10.0, -70.0)),
                start(4, (20.0, -87.0)),
            ]),
            Some((20.0, -87.0))
        );
    }

    #[test]
    fn a_start_without_a_reading_does_not_hide_one_that_has_it() {
        assert_eq!(
            picked(&[
                start(0, NONE),
                real(1, 0, 0.0, 5.0, (10.0, -70.0)),
                start(5, (20.0, -87.0)),
                real(6, 5, 0.0, 5.0, NONE),
            ]),
            Some((20.0, -87.0))
        );
    }

    #[test]
    fn without_a_start_reading_the_lowest_id_shot_has_it() {
        assert_eq!(
            picked(&[
                start(0, NONE),
                real(3, 2, 0.0, 5.0, (11.0, -71.0)),
                real(2, 1, 0.0, 5.0, (10.0, -70.0)),
                real(1, 0, 0.0, 5.0, NONE),
            ]),
            Some((10.0, -70.0))
        );
        assert_eq!(picked(&[start(0, NONE), real(1, 0, 0.0, 5.0, NONE)]), None);
    }

    #[test]
    fn an_impossible_position_is_used_only_when_there_is_no_other() {
        let bad = start(0, (95.0, -87.0));
        assert_eq!(
            picked(&[bad, real(1, 0, 0.0, 5.0, (20.0, -87.0))]),
            Some((20.0, -87.0))
        );
        assert_eq!(
            picked(&[bad, real(1, 0, 0.0, 5.0, NONE)]),
            Some((95.0, -87.0)),
            "still reported by the import"
        );
    }
}
