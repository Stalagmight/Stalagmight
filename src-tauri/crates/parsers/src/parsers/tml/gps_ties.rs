//! GPS fixes an Ariane file ties to a survey station.
//!
//! Ariane keeps GPS on START rows only. A fix part-way along the survey is
//! therefore a START of its own, at the fix's GPS, with a CLOSURE from the
//! station's row onto it - the shape `export::tml` writes. Nothing hangs off
//! that START, so read as survey it is a loop closure to nowhere, on a branch
//! line that holds no shot.
//!
//! [`extract`] takes those CLOSURE rows out BEFORE the rows are built into
//! lines, so a fix changes neither how lines split and join nor what the
//! import dialog lists, and [`resolve_gps_fixes`] gives the import each fix
//! with the stations it may go on.
//!
//! A tie is told by what it points AT, a START nothing hangs off, never by its
//! length: a zero-length CLOSURE between two surveyed stations is an ordinary
//! loop.

use std::collections::{HashMap, HashSet};

use super::import_options::{build_selection_index, SelectionIndex, TmlImportOptions};
use super::{was_were, RawShot, TmlFile, TmlShotType};
use crate::models::{GpsCoordinates, GpsFixStation, ImportGpsFix};

/// How far a tie's length may be from zero, or from its depth change, and
/// still say "this station is at this GPS". Ariane rounds the length and the
/// depths to two decimals each, so this is its rounding (and the noise of the
/// feet conversion).
const TIE_ROUNDING_M: f64 = 0.0101;

/// One CLOSURE from a survey station onto a START nothing hangs off.
#[derive(Debug, Clone, Copy)]
pub struct TmlGpsTie {
    /// Ariane id of the row that ends at the station.
    pub(super) station_id: i64,
    /// Ariane id of the START: ties onto one START share one fix.
    pub(super) start_id: i64,
    /// The START's position; `None` when the file gives no usable one.
    pub(super) gps: Option<GpsCoordinates>,
    /// Why the station is not known to be at that position, if it is not.
    pub(super) fault: Option<TieFault>,
}

/// Why a tie does not put its station at the START's position.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TieFault {
    /// The tie measures a distance from the station to the START.
    OffStation,
    /// The file does not hold a number where the tie needs one.
    Unreadable,
}

/// Take the GPS ties out of `raw_shots`, in file order. Call after the unit
/// conversion and before the lines are built.
///
/// A row that is not plainly a tie stays where it is and is read as before:
/// one whose ids are repeated in the file (which row they mean is not
/// knowable), one that survey hangs off, and one from anything but a surveyed
/// station. The STARTs stay too; they never enter a line.
pub(super) fn extract(raw_shots: &mut Vec<RawShot>) -> Vec<TmlGpsTie> {
    if !raw_shots
        .iter()
        .any(|s| s.shot_type == TmlShotType::Closure)
    {
        return Vec::new();
    }
    // `None` marks an id used by more than one row.
    let mut by_id: HashMap<i64, Option<&RawShot>> = HashMap::with_capacity(raw_shots.len());
    for shot in raw_shots.iter() {
        by_id
            .entry(shot.id)
            .and_modify(|row| *row = None)
            .or_insert(Some(shot));
    }
    let unique = |id: i64| by_id.get(&id).copied().flatten();
    let parents: HashSet<i64> = raw_shots.iter().map(|s| s.from_id).collect();

    let mut ties = Vec::new();
    let mut tie_ids: HashSet<i64> = HashSet::new();
    for shot in raw_shots.iter() {
        if shot.shot_type != TmlShotType::Closure
            || parents.contains(&shot.id)
            || unique(shot.id).is_none()
        {
            continue;
        }
        let Some(start) = unique(shot.closure_to_id).filter(|s| {
            s.shot_type == TmlShotType::Start && s.from_id < 0 && !parents.contains(&s.id)
        }) else {
            continue;
        };
        let Some(station) = unique(shot.from_id)
            .filter(|s| matches!(s.shot_type, TmlShotType::Real | TmlShotType::Virtual))
        else {
            continue;
        };
        tie_ids.insert(shot.id);
        ties.push(TmlGpsTie {
            station_id: station.id,
            start_id: start.id,
            gps: start_gps(start),
            fault: tie_fault(shot, station),
        });
    }
    raw_shots.retain(|s| !tie_ids.contains(&s.id));
    ties
}

/// The position of `start`, unless the file gives none, gives Ariane's no-data
/// value (`0.0/0.0`) or gives one that is not on the globe.
///
/// A coordinate that is no number reads as 0.0 like any other number of a row,
/// and one good coordinate beside it would then be a plausible position on the
/// equator or the prime meridian. A real 0.0 there is one.
fn start_gps(start: &RawShot) -> Option<GpsCoordinates> {
    let read = start.numbers_read;
    if !read.latitude || !read.longitude {
        return None;
    }
    if start.latitude.abs() <= f64::EPSILON && start.longitude.abs() <= f64::EPSILON {
        return None;
    }
    GpsCoordinates::new(start.latitude, start.longitude, 0.0).ok()
}

/// Why `tie` does not put `station` at its START's position, if it does not.
fn tie_fault(tie: &RawShot, station: &RawShot) -> Option<TieFault> {
    if !tie.numbers_read.length || !tie.numbers_read.depth {
        return Some(TieFault::Unreadable);
    }
    if is_zero_length(tie.length) {
        return None;
    }
    // Only a tie with a length needs the depth it starts at.
    if !station.numbers_read.depth {
        return Some(TieFault::Unreadable);
    }
    (!is_vertical(tie.length, tie.depth - station.depth)).then_some(TieFault::OffStation)
}

fn is_zero_length(length: f64) -> bool {
    length.abs() <= TIE_ROUNDING_M
}

/// Whether a tie `length` long that climbs or drops `depth_change` runs
/// straight up or down, which moves no GPS. A length SHORTER than the depth
/// change says nothing of the kind: the two contradict each other.
fn is_vertical(length: f64, depth_change: f64) -> bool {
    (length.abs() - depth_change.abs()).abs() <= TIE_ROUNDING_M
}

/// What the selection and the filters leave of one START's ties.
struct Candidate {
    gps: Option<GpsCoordinates>,
    stations: Vec<GpsFixStation>,
    /// Ties to stations that cannot take the fix.
    excluded: bool,
    fault: Option<TieFault>,
}

/// The file's GPS fixes that some imported station can take, in file order,
/// and what the receipt says about the others.
///
/// The other half of `convert_tml_with_options`: the stations address the same
/// line numbering as its configs and closures. Which station gets a fix, and
/// whether any does, is the import's to decide and to report: a line can still
/// be refused or placed at the origin. Reported here is only a fix that no
/// station can take. A tie on a line the user deselected goes with the line,
/// unmentioned, like everything else on it.
pub fn resolve_gps_fixes(
    tml: &TmlFile,
    opts: &TmlImportOptions,
) -> (Vec<ImportGpsFix>, Vec<String>) {
    if tml.gps_ties.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let SelectionIndex {
        id_to_import_loc,
        deselected_ids,
    } = build_selection_index(&tml.lines, opts);

    let mut candidates: Vec<Candidate> = Vec::new();
    let mut by_start: HashMap<i64, usize> = HashMap::new();
    for tie in &tml.gps_ties {
        if deselected_ids.contains(&tie.station_id) {
            continue;
        }
        let index = *by_start.entry(tie.start_id).or_insert_with(|| {
            candidates.push(Candidate {
                gps: tie.gps,
                stations: Vec::new(),
                excluded: false,
                fault: None,
            });
            candidates.len() - 1
        });
        let candidate = &mut candidates[index];
        let Some(&(line_index, station_index)) = id_to_import_loc.get(&tie.station_id) else {
            candidate.excluded = true;
            continue;
        };
        if let Some(fault) = tie.fault {
            candidate.fault.get_or_insert(fault);
            continue;
        }
        let station = GpsFixStation {
            line_index,
            station_index,
        };
        if !candidate.stations.contains(&station) {
            candidate.stations.push(station);
        }
    }

    let mut fixes = Vec::new();
    let (mut no_position, mut off_station, mut unreadable, mut excluded) = (0_u32, 0, 0, 0);
    for candidate in candidates {
        let tally = match (candidate.gps, candidate.stations.is_empty()) {
            (Some(gps), false) => {
                fixes.push(ImportGpsFix {
                    gps,
                    tied_elsewhere: candidate.excluded || candidate.fault.is_some(),
                    stations: candidate.stations,
                });
                continue;
            }
            (None, _) => &mut no_position,
            (Some(_), true) => match candidate.fault {
                Some(TieFault::OffStation) => &mut off_station,
                Some(TieFault::Unreadable) => &mut unreadable,
                None => &mut excluded,
            },
        };
        *tally = tally.saturating_add(1);
    }

    let mut warnings = Vec::new();
    for (count, why) in [
        (
            off_station,
            "the file puts the GPS position at a distance from the station",
        ),
        (
            unreadable,
            "the file does not say how far the GPS position is from the station",
        ),
        (no_position, "the file gives no usable GPS position"),
        (excluded, "excluded shots were not imported"),
    ] {
        if count > 0 {
            warnings.push(format!(
                "{count} GPS fix{} {} not restored: {why}",
                if count == 1 { "" } else { "es" },
                was_were(count)
            ));
        }
    }
    if !warnings.is_empty() {
        tracing::warn!(
            off_station,
            unreadable,
            no_position,
            excluded,
            purpose = "import Ariane TML/TMLU",
            "Some GPS fixes of the file cannot be restored"
        );
    }
    (fixes, warnings)
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: a failed unwrap is the failure report"
)]
mod tests {
    use super::*;
    use crate::parsers::tml::test_helpers::{
        parse_synthetic_tmlu, tml_shot_xml, tml_shot_xml_gps, wrap_xml,
    };
    use crate::parsers::tml::{convert_tml_with_options, TmlRootPlacement, TmlSection};

    const FIX: (f64, f64) = (10.1, 20.1);

    fn start(id: i64, (lat, lon): (f64, f64)) -> String {
        tml_shot_xml_gps(id, -1, "START", "A", lat, lon)
    }

    fn real(id: i64, from: i64, line: &str) -> String {
        tml_shot_xml(id, from, "REAL", line)
    }

    /// A CLOSURE of no length at the depth every synthetic row has.
    fn closure(id: i64, from: i64, to: i64, line: &str) -> String {
        tml_shot_xml(id, from, "CLOSURE", line)
            .replace("<ClosureToID>-1<", &format!("<ClosureToID>{to}<"))
            .replace("<Length>10.0<", "<Length>0.0<")
    }

    fn excluded(row: &str) -> String {
        row.replace("<Excluded>false<", "<Excluded>true<")
    }

    /// START 0 (with GPS), A: 1, 2, and B going on from A's end: 3, 4. One
    /// colour, so it reads as one line "A + B"; its station `n` is row `n`'s.
    fn chain_and(extra: &[String]) -> TmlFile {
        let rows: Vec<String> = [
            start(0, (10.0, 20.0)),
            real(1, 0, "A"),
            real(2, 1, "A"),
            real(3, 2, "B"),
            real(4, 3, "B"),
        ]
        .into_iter()
        .chain(extra.iter().cloned())
        .collect();
        parse_synthetic_tmlu(&wrap_xml(&rows.join("\n")))
    }

    fn line_shapes(tml: &TmlFile) -> Vec<(String, Vec<i64>)> {
        tml.lines
            .iter()
            .map(|l| (l.name.clone(), l.shots.iter().map(|s| s.id).collect()))
            .collect()
    }

    struct Imported {
        /// `(line, station, latitude, longitude)` of each fix, on the first
        /// station it may go on.
        fixes: Vec<(u32, u32, f64, f64)>,
        closures: usize,
        /// The converter's warnings, then the fixes'.
        warnings: Vec<String>,
    }

    fn import(tml: &TmlFile, opts: &TmlImportOptions) -> Imported {
        let (_, closures, mut warnings) = convert_tml_with_options(tml, opts).unwrap();
        let (fixes, fix_warnings) = resolve_gps_fixes(tml, opts);
        warnings.extend(fix_warnings);
        Imported {
            fixes: fixes
                .iter()
                .map(|f| {
                    (
                        f.stations[0].line_index,
                        f.stations[0].station_index,
                        f.gps.latitude,
                        f.gps.longitude,
                    )
                })
                .collect(),
            closures: closures.len(),
            warnings,
        }
    }

    fn import_all(tml: &TmlFile) -> Imported {
        import(tml, &TmlImportOptions::default())
    }

    #[test]
    fn a_fix_anywhere_leaves_the_lines_as_they_are_without_it() {
        let plain = line_shapes(&chain_and(&[]));
        assert_eq!(plain, [("A + B".to_string(), vec![1, 2, 3, 4])]);
        // Mid-line, at the end of A where B goes on, and at the end of B.
        for (station, line) in [(1, "A"), (2, "A"), (4, "B")] {
            let tml = chain_and(&[start(5, FIX), closure(6, station, 5, line)]);
            assert_eq!(line_shapes(&tml), plain, "fix on station {station}");
            assert!(tml.closures.is_empty(), "a fix is no loop closure");
            let got = import_all(&tml);
            assert_eq!(got.fixes, [(0, station as u32, FIX.0, FIX.1)]);
            assert!(got.warnings.is_empty(), "{:?}", got.warnings);
        }
    }

    /// The fix's START has the lowest id in the file, which is the one the
    /// reference would take if a START nothing hangs off counted.
    #[test]
    fn the_file_reference_stays_the_survey_start() {
        let rows = [
            start(0, FIX),
            start(10, (10.0, 20.0)),
            real(11, 10, "A"),
            real(12, 11, "A"),
            closure(13, 11, 0, "A"),
        ];
        let tml = parse_synthetic_tmlu(&wrap_xml(&rows.join("\n")));
        assert_eq!(import_all(&tml).fixes, [(0, 1, FIX.0, FIX.1)]);
        let geo = tml.geo_coding.unwrap();
        assert!((geo.latitude - 10.0).abs() < 1e-9 && (geo.longitude - 20.0).abs() < 1e-9);
    }

    #[test]
    fn a_zero_length_closure_between_two_stations_is_a_loop() {
        let tml = chain_and(&[closure(6, 1, 4, "A")]);
        assert!(tml.gps_ties.is_empty());
        let got = import_all(&tml);
        assert_eq!((got.closures, got.fixes.len()), (1, 0));
        assert!(
            got.warnings.is_empty(),
            "a loop from the middle of a line is not a filtered line: {:?}",
            got.warnings
        );
    }

    #[test]
    fn a_closure_to_a_start_with_survey_on_it_is_not_a_fix() {
        let tml = chain_and(&[closure(6, 4, 0, "B")]);
        assert!(tml.gps_ties.is_empty());
        let got = import_all(&tml);
        assert_eq!(
            got.warnings,
            ["1 loop closure referenced an entrance station and was not reconstructed"]
        );
    }

    #[test]
    fn a_closure_to_a_station_not_in_the_file_does_not_blame_the_filter() {
        let got = import_all(&chain_and(&[closure(6, 1, 99, "A")]));
        assert_eq!(
            got.warnings,
            [
                "1 loop closure led to a station that could not be found in the file and was \
                 skipped"
            ]
        );
    }

    #[test]
    fn a_fix_without_a_usable_position_is_reported() {
        for bad in [(0.0, 0.0), (95.0, 20.0)] {
            let got = import_all(&chain_and(&[start(5, bad), closure(6, 1, 5, "A")]));
            assert!(got.fixes.is_empty(), "{bad:?}");
            assert_eq!(
                got.warnings,
                ["1 GPS fix was not restored: the file gives no usable GPS position"],
                "{bad:?}"
            );
        }
    }

    /// `row` with the text of its element `tag` replaced.
    fn with_text(row: &str, tag: &str, text: &str) -> String {
        let open = format!("<{tag}>");
        let from = row.find(&open).unwrap() + open.len();
        let to = from + row[from..].find('<').unwrap();
        format!("{}{text}{}", &row[..from], &row[to..])
    }

    /// `row` without its element `tag`.
    fn without(row: &str, tag: &str) -> String {
        with_text(row, tag, "").replace(&format!("<{tag}></{tag}>"), "")
    }

    const NOT_NUMBERS: [&str; 7] = ["", "north", "NaN", "inf", "-inf", "1e999", "10,1"];

    /// One coordinate the file does not hold reads as 0.0, which beside the
    /// other one is a position on the equator or the prime meridian.
    #[test]
    fn a_coordinate_that_is_no_number_is_no_position() {
        let good = start(5, FIX);
        let mut starts = Vec::new();
        for tag in ["Latitude", "Longitude"] {
            starts.push(without(&good, tag));
            starts.extend(NOT_NUMBERS.iter().map(|text| with_text(&good, tag, text)));
        }
        for start in starts {
            let got = import_all(&chain_and(&[start.clone(), closure(6, 1, 5, "A")]));
            assert!(got.fixes.is_empty(), "{start}");
            assert_eq!(
                got.warnings,
                ["1 GPS fix was not restored: the file gives no usable GPS position"],
                "{start}"
            );
        }
    }

    #[test]
    fn the_equator_and_the_prime_meridian_are_positions() {
        for at in [(0.0, 20.1), (10.1, 0.0)] {
            let got = import_all(&chain_and(&[start(5, at), closure(6, 1, 5, "A")]));
            assert_eq!(got.fixes, [(0, 1, at.0, at.1)]);
            assert!(got.warnings.is_empty(), "{:?}", got.warnings);
        }
    }

    /// A length or depth the file does not hold reads as 0.0 too, and a tie of
    /// no length is the one that puts its station at the GPS.
    #[test]
    fn a_tie_whose_measurements_are_no_numbers_is_no_fix() {
        let good = closure(6, 1, 5, "A");
        let mut ties = Vec::new();
        for tag in ["Length", "Depth"] {
            ties.push(without(&good, tag));
            ties.extend(NOT_NUMBERS.iter().map(|text| with_text(&good, tag, text)));
        }
        for tie in ties {
            let tml = chain_and(&[start(5, FIX), tie.clone()]);
            assert_eq!(line_shapes(&tml), line_shapes(&chain_and(&[])), "{tie}");
            let got = import_all(&tml);
            assert!(got.fixes.is_empty(), "{tie}");
            assert_eq!(
                got.warnings,
                [
                    "1 GPS fix was not restored: the file does not say how far the GPS position \
                     is from the station"
                ],
                "{tie}"
            );
        }
    }

    /// Only a tie with a length needs its station's depth.
    #[test]
    fn a_station_without_a_depth_takes_only_a_tie_of_no_length() {
        for (length, fixes) in [("0.0", 1), ("5.0", 0)] {
            let rows = [
                start(0, (10.0, 20.0)),
                without(&real(1, 0, "A"), "Depth"),
                real(2, 1, "A"),
                start(5, FIX),
                with_text(&closure(6, 1, 5, "A"), "Length", length),
            ];
            let tml = parse_synthetic_tmlu(&wrap_xml(&rows.join("\n")));
            assert_eq!(import_all(&tml).fixes.len(), fixes, "{length} m");
        }
    }

    #[test]
    fn only_a_tie_that_stays_on_its_station_is_a_fix() {
        // (length, station depth, closure depth, on the station)
        for (length, station, end, is_fix) in [
            (0.0, 5.0, 5.0, true),
            (0.0, 30.0, 0.0, true),
            (0.01, 5.0, 5.0, true),
            (30.0, 30.0, 0.0, true),
            (30.01, 30.0, 0.0, true),
            (29.99, 30.0, 0.0, true),
            (12.0, 5.0, 5.0, false),
            (31.0, 30.0, 0.0, false),
            // Shorter than its own depth change: the row contradicts itself.
            (15.0, 30.0, 0.0, false),
        ] {
            let what = format!("{length} m from {station} m to {end} m");
            let rows = [
                start(0, (10.0, 20.0)),
                with_text(&real(1, 0, "A"), "Depth", &station.to_string()),
                with_text(&real(2, 1, "A"), "Depth", &station.to_string()),
                start(5, FIX),
                with_text(
                    &with_text(&closure(6, 1, 5, "A"), "Length", &length.to_string()),
                    "Depth",
                    &end.to_string(),
                ),
            ];
            let tml = parse_synthetic_tmlu(&wrap_xml(&rows.join("\n")));
            assert_eq!(line_shapes(&tml), [("A".to_string(), vec![1, 2])], "{what}");
            let got = import_all(&tml);
            if is_fix {
                assert_eq!(got.fixes, [(0, 1, FIX.0, FIX.1)], "{what}");
                assert!(got.warnings.is_empty(), "{what}: {:?}", got.warnings);
            } else {
                assert!(got.fixes.is_empty(), "{what}");
                assert_eq!(
                    got.warnings,
                    [
                        "1 GPS fix was not restored: the file puts the GPS position at a \
                         distance from the station"
                    ],
                    "{what}"
                );
            }
        }
    }

    fn station(line_index: u32, station_index: u32) -> GpsFixStation {
        GpsFixStation {
            line_index,
            station_index,
        }
    }

    /// Which station gets it is the import's to say, once it knows the lines
    /// that landed, so nothing is reported here.
    #[test]
    fn one_start_tied_to_two_stations_is_one_fix_with_both() {
        let tml = chain_and(&[
            start(5, FIX),
            closure(6, 1, 5, "A"),
            closure(7, 3, 5, "B"),
            // The first station again.
            closure(8, 1, 5, "A"),
        ]);
        let (fixes, warnings) = resolve_gps_fixes(&tml, &TmlImportOptions::default());
        assert_eq!(fixes.len(), 1);
        assert_eq!(fixes[0].stations, [station(0, 1), station(0, 3)]);
        assert!(!fixes[0].tied_elsewhere);
        assert!(warnings.is_empty(), "{warnings:?}");
    }

    /// A station that cannot take the fix is no reason to call it lost while
    /// another can.
    #[test]
    fn a_fix_with_one_usable_station_is_not_reported_as_lost() {
        let far = closure(6, 1, 5, "A").replace("<Length>0.0<", "<Length>12.0<");
        let on_excluded = [
            excluded(&real(7, 4, "C")),
            start(5, FIX),
            closure(6, 7, 5, "C"),
            closure(8, 3, 5, "B"),
        ];
        for (why, tml) in [
            (
                "at a distance",
                chain_and(&[start(5, FIX), far, closure(8, 3, 5, "B")]),
            ),
            ("excluded", chain_and(&on_excluded)),
        ] {
            let (fixes, warnings) = resolve_gps_fixes(&tml, &TmlImportOptions::default());
            assert_eq!(fixes.len(), 1, "{why}");
            assert_eq!(fixes[0].stations, [station(0, 3)], "{why}");
            assert!(fixes[0].tied_elsewhere, "{why}");
            assert!(warnings.is_empty(), "{why}: {warnings:?}");
        }
    }

    #[test]
    fn a_fix_on_an_excluded_shot_follows_the_excluded_toggle() {
        // The tie's own flag says nothing: only the station's counts.
        let rows = [
            excluded(&real(7, 4, "C")),
            start(5, FIX),
            excluded(&closure(6, 7, 5, "C")),
        ];
        let tml = chain_and(&rows);
        let got = import_all(&tml);
        assert!(got.fixes.is_empty());
        assert!(
            got.warnings.contains(
                &"1 GPS fix was not restored: excluded shots were not imported".to_string()
            ),
            "{:?}",
            got.warnings
        );

        let got = import(&tml, &TmlImportOptions::basic(true, true));
        assert_eq!(got.fixes.len(), 1);
        assert!(got.warnings.is_empty(), "{:?}", got.warnings);
    }

    /// Two lines, apart in the file: A (rows 1, 2) and S (rows 11, 12), each
    /// on its own START.
    fn two_pieces_and(extra: &[String]) -> TmlFile {
        let rows: Vec<String> = [
            start(0, (10.0, 20.0)),
            real(1, 0, "A"),
            real(2, 1, "A"),
            start(10, (10.5, 20.5)),
            real(11, 10, "S"),
            real(12, 11, "S"),
        ]
        .into_iter()
        .chain(extra.iter().cloned())
        .collect();
        parse_synthetic_tmlu(&wrap_xml(&rows.join("\n")))
    }

    fn only(lines: &[u32]) -> TmlImportOptions {
        TmlImportOptions {
            selected_lines: Some(lines.iter().copied().collect()),
            ..TmlImportOptions::default()
        }
    }

    #[test]
    fn a_fix_goes_with_its_deselected_line_unmentioned() {
        let tml = two_pieces_and(&[start(20, FIX), closure(21, 11, 20, "S")]);
        let got = import(&tml, &only(&[0]));
        assert!(got.fixes.is_empty());
        assert!(got.warnings.is_empty(), "{:?}", got.warnings);
        assert_eq!(import(&tml, &only(&[1])).fixes, [(1, 1, FIX.0, FIX.1)]);
    }

    /// A deselected line's shots are left out because of that, excluded or not.
    #[test]
    fn a_fix_on_an_excluded_shot_of_a_deselected_line_is_not_news() {
        let tml = two_pieces_and(&[
            excluded(&real(13, 12, "S")),
            start(20, FIX),
            closure(21, 13, 20, "S"),
        ]);
        for include_excluded in [false, true] {
            let opts = TmlImportOptions {
                include_excluded,
                ..only(&[0])
            };
            let (fixes, warnings) = resolve_gps_fixes(&tml, &opts);
            assert!(fixes.is_empty(), "include_excluded: {include_excluded}");
            assert!(warnings.is_empty(), "{include_excluded}: {warnings:?}");
        }
    }

    /// The marker of a mid-line loop is in no selection the dialog sends, so
    /// what its closure reports must not hang on whether there is one.
    #[test]
    fn deselecting_an_unrelated_line_keeps_the_report_on_a_loop() {
        // A loop from the excluded station 13, part-way along S, to A1, and an
        // unrelated line T on an entrance of its own.
        let tml = two_pieces_and(&[
            excluded(&real(13, 12, "S")),
            excluded(&real(14, 13, "S")),
            closure(21, 13, 1, "S"),
            start(30, (10.9, 20.9)),
            real(31, 30, "T"),
        ]);
        let index_of = |id: i64| {
            let i = tml
                .lines
                .iter()
                .position(|l| l.shots.iter().any(|s| s.id == id));
            i.unwrap()
        };
        let marker = index_of(21);
        assert!(tml.lines[marker].is_closure_marker(), "fixture rot");
        let shown: Vec<u32> = (0..tml.lines.len())
            .filter(|&i| i != marker)
            .map(|i| i as u32)
            .collect();
        let without_t: Vec<u32> = shown
            .iter()
            .copied()
            .filter(|&i| i as usize != index_of(31))
            .collect();
        let excluded_end = ["1 loop closure referenced excluded stations and was skipped"];
        assert_eq!(import_all(&tml).warnings, excluded_end, "everything");
        assert_eq!(
            import(&tml, &only(&shown)).warnings,
            excluded_end,
            "by index"
        );
        assert_eq!(
            import(&tml, &only(&without_t)).warnings,
            excluded_end,
            "no T"
        );
    }

    /// An entrance is on no line, so a loop that leaves one goes with the
    /// lines that start there.
    #[test]
    fn a_loop_from_an_entrance_goes_by_the_lines_that_start_there() {
        let tml = two_pieces_and(&[closure(21, 10, 1, "S")]);
        assert!(tml.lines.iter().any(TmlSection::is_closure_marker));
        let entrance = ["1 loop closure referenced an entrance station and was not reconstructed"];
        let index_of = |name: &str| {
            let i = tml
                .lines
                .iter()
                .position(|l| l.name.starts_with(name) && !l.is_closure_marker());
            i.unwrap() as u32
        };
        assert_eq!(import_all(&tml).warnings, entrance);
        assert_eq!(import(&tml, &only(&[index_of("S")])).warnings.len(), 1);
        let without_s = import(&tml, &only(&[index_of("A")])).warnings;
        assert!(without_s.is_empty(), "{without_s:?}");
    }

    /// The dialog lists only lines that hold shots, so it never selects the
    /// marker of a mid-line loop closure. Leaving it out used to lose the loop
    /// with nothing said.
    #[test]
    fn a_mid_line_loop_goes_by_the_line_of_its_station() {
        // A1 to S2, from the middle of A: a marker line of its own.
        let tml = two_pieces_and(&[closure(21, 1, 12, "A")]);
        let markers: Vec<usize> = (0..tml.lines.len())
            .filter(|&i| tml.lines[i].is_closure_marker())
            .collect();
        assert_eq!(markers.len(), 1, "{:?}", line_shapes(&tml));
        assert!(
            tml.lines.iter().all(|l| !l.is_branch_split),
            "a loop closure is no branch of the line it leaves"
        );
        let index_of = |name: &str| {
            let i = tml
                .lines
                .iter()
                .position(|l| l.name.starts_with(name) && !l.is_closure_marker());
            i.unwrap() as u32
        };
        let (a, s) = (index_of("A"), index_of("S"));

        let both = import(&tml, &only(&[a, s]));
        assert_eq!(both.closures, 1, "the loop is kept without its marker");
        assert!(both.warnings.is_empty(), "{:?}", both.warnings);

        let from_only = import(&tml, &only(&[a]));
        assert_eq!(from_only.closures, 0);
        assert_eq!(
            from_only.warnings,
            ["1 loop closure referenced a line you did not select and was skipped"]
        );

        let marker = markers[0] as u32;
        for selection in [vec![s], vec![s, marker], vec![]] {
            let got = import(&tml, &only(&selection));
            assert_eq!(got.closures, 0);
            assert!(
                got.warnings.is_empty(),
                "the loop left with its line ({selection:?}): {:?}",
                got.warnings
            );
        }
    }

    #[test]
    fn rows_that_are_not_plainly_a_tie_stay_in_the_file() {
        for (why, rows) in [
            (
                "the START's id is used twice",
                vec![start(5, FIX), start(5, FIX), closure(6, 1, 5, "A")],
            ),
            (
                "the CLOSURE's id is used twice",
                vec![start(5, FIX), closure(6, 1, 5, "A"), closure(6, 3, 5, "B")],
            ),
            (
                "survey hangs off the CLOSURE",
                vec![start(5, FIX), closure(6, 1, 5, "A"), real(7, 6, "C")],
            ),
            (
                "it starts on a START",
                vec![start(5, FIX), closure(6, 0, 5, "A")],
            ),
            (
                "its station is not in the file",
                vec![start(5, FIX), closure(6, 99, 5, "A")],
            ),
        ] {
            let tml = chain_and(&rows);
            assert!(tml.gps_ties.is_empty(), "{why}");
            let ids: Vec<i64> = tml
                .lines
                .iter()
                .flat_map(|l| l.shots.iter().map(|s| s.id))
                .collect();
            assert!(ids.contains(&6), "{why}: {ids:?}");
        }
    }

    /// The rounding is in metres: 0.03 ft is inside it, 0.03 m is not.
    #[test]
    fn a_feet_file_ties_by_the_same_rule() {
        for (length, is_fix) in [("16.40", true), ("16.43", true), ("16.45", false)] {
            let rows = [
                start(0, (10.0, 20.0)),
                with_text(&real(1, 0, "A"), "Depth", "16.40"),
                with_text(&real(2, 1, "A"), "Depth", "16.40"),
                start(5, FIX),
                with_text(
                    &with_text(&closure(6, 1, 5, "A"), "Length", length),
                    "Depth",
                    "0.0",
                ),
            ];
            let tml = parse_synthetic_tmlu(&crate::parsers::tml::test_helpers::wrap_xml_with(
                "ft",
                0.0,
                &rows.join("\n"),
            ));
            assert_eq!(
                import_all(&tml).fixes.len(),
                usize::from(is_fix),
                "{length} ft"
            );
        }
    }

    /// The parser side of "Place at the origin": the fixes are still handed
    /// over, and the import decides by what the piece ends up with.
    #[test]
    fn the_placement_choice_does_not_drop_fixes_here() {
        let tml = chain_and(&[start(5, FIX), closure(6, 1, 5, "A")]);
        let opts = TmlImportOptions {
            root_placement: Some(TmlRootPlacement::Origin),
            ..TmlImportOptions::default()
        };
        assert_eq!(import(&tml, &opts).fixes.len(), 1);
    }
}
