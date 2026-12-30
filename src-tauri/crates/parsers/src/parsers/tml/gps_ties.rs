//! GPS fixes an Ariane file ties to a survey station (#765).
//!
//! Ariane keeps GPS on START rows only. A fix part-way along the survey is
//! therefore a START of its own, at the fix's GPS, with a CLOSURE from the
//! station's row onto it - the shape `export::tml` writes. Nothing hangs off
//! that START, so read as survey it is a loop closure to nowhere, on a branch
//! line that holds no shot.
//!
//! [`extract`] takes those CLOSURE rows out BEFORE the rows are built into
//! lines, so a fix changes neither how lines split and join nor what the
//! import dialog lists, and [`resolve_gps_fixes`] turns them into zero datums
//! on the stations the import keeps.
//!
//! A tie is told by what it points AT, a START nothing hangs off, never by its
//! length: a zero-length CLOSURE between two surveyed stations is an ordinary
//! loop.

use std::collections::{HashMap, HashSet};

use super::import_options::{build_selection_index, SelectionIndex, TmlImportOptions};
use super::{plural_s, was_were, RawShot, TmlFile, TmlShotType};
use crate::models::{GpsCoordinates, ImportGpsFix};

/// How much longer than its depth change a tie may be and still say "this
/// station is at this GPS". Ariane rounds the length and the depths to two
/// decimals each, so this is its rounding (and the noise of the feet
/// conversion).
const TIE_ROUNDING_M: f64 = 0.0101;

/// One CLOSURE from a survey station onto a START nothing hangs off.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TmlGpsTie {
    /// Ariane id of the row that ends at the station.
    pub(super) station_id: i64,
    /// Ariane id of the START, so two ties onto one START are told apart from
    /// two fixes.
    pub(super) start_id: i64,
    pub(super) latitude: f64,
    pub(super) longitude: f64,
    /// Whether the START sits on the station, or straight above or below it,
    /// rather than at the end of a measured distance from it.
    pub(super) on_station: bool,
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
            latitude: start.latitude,
            longitude: start.longitude,
            on_station: is_on_station(shot.length, shot.depth - station.depth),
        });
    }
    raw_shots.retain(|s| !tie_ids.contains(&s.id));
    ties
}

/// Whether a tie `length` long that climbs or drops `depth_change` stays on
/// its station: straight up or down moves no GPS, sideways does.
fn is_on_station(length: f64, depth_change: f64) -> bool {
    // False for a NaN or an infinite length.
    length.abs() - depth_change.abs() <= TIE_ROUNDING_M && depth_change.is_finite()
}

/// The file's GPS fixes on the stations `opts` imports, in file order, and
/// what the receipt says about the ones left out.
///
/// The other half of `convert_tml_with_options`: the fixes address the same
/// line numbering as its configs and closures. A fix on a line the user
/// deselected goes with the line, unmentioned, like everything else on it.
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

    let mut fixes = Vec::new();
    // START id -> the station that got its GPS.
    let mut restored: HashMap<i64, i64> = HashMap::new();
    let mut shared: u32 = 0;
    let mut excluded: u32 = 0;
    let mut off_station: u32 = 0;
    let mut unusable: u32 = 0;
    for tie in &tml.gps_ties {
        let Some(&(line_index, station_index)) = id_to_import_loc.get(&tie.station_id) else {
            if !deselected_ids.contains(&tie.station_id) {
                excluded = excluded.saturating_add(1);
            }
            continue;
        };
        if !tie.on_station {
            off_station = off_station.saturating_add(1);
            continue;
        }
        let Some(gps) = usable_gps(tie.latitude, tie.longitude) else {
            unusable = unusable.saturating_add(1);
            continue;
        };
        if let Some(&station) = restored.get(&tie.start_id) {
            if station != tie.station_id {
                shared = shared.saturating_add(1);
            }
            continue;
        }
        restored.insert(tie.start_id, tie.station_id);
        fixes.push(ImportGpsFix {
            line_index,
            station_index,
            gps,
        });
    }

    let mut warnings = Vec::new();
    let mut report = |count: u32, why: &str| {
        if count > 0 {
            warnings.push(format!(
                "{count} GPS fix{} {} not restored: {why}",
                if count == 1 { "" } else { "es" },
                was_were(count)
            ));
        }
    };
    report(
        off_station,
        "the file puts the GPS position at a distance from the station",
    );
    report(unusable, "the file gives no usable GPS position");
    report(excluded, "excluded shots were not imported");
    if shared > 0 {
        warnings.push(format!(
            "{shared} more station{} shared a GPS fix with another station; the fix was \
             restored on the first one only",
            plural_s(shared)
        ));
    }
    if !warnings.is_empty() {
        tracing::warn!(
            off_station,
            unusable,
            excluded,
            shared,
            purpose = "import Ariane TML/TMLU",
            "Some GPS fixes of the file were not restored"
        );
    }
    (fixes, warnings)
}

/// `(latitude, longitude)` as GPS, unless it is Ariane's no-data value
/// (`0.0/0.0`) or not a position on the globe.
fn usable_gps(latitude: f64, longitude: f64) -> Option<GpsCoordinates> {
    if latitude.abs() <= f64::EPSILON && longitude.abs() <= f64::EPSILON {
        return None;
    }
    GpsCoordinates::new(latitude, longitude, 0.0).ok()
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
    use crate::parsers::tml::{convert_tml_with_options, TmlRootPlacement};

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
        /// `(line, station, latitude, longitude)` of each fix.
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
                        f.line_index,
                        f.station_index,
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

    #[test]
    fn the_file_reference_stays_the_survey_start() {
        let tml = chain_and(&[start(5, FIX), closure(6, 1, 5, "A")]);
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
        assert!(usable_gps(f64::NAN, 20.0).is_none());
    }

    #[test]
    fn only_a_tie_that_stays_on_its_station_is_a_fix() {
        let tie = |length: &str, depth: &str| {
            closure(6, 1, 5, "A")
                .replace("<Length>0.0<", &format!("<Length>{length}<"))
                .replace("<Depth>5.0<", &format!("<Depth>{depth}<"))
        };
        // Straight up from the 5 m station to the surface, and roundings.
        for (length, depth) in [("5.0", "0.0"), ("5.01", "0.0"), ("0.01", "5.0")] {
            let got = import_all(&chain_and(&[start(5, FIX), tie(length, depth)]));
            assert_eq!(got.fixes.len(), 1, "{length} m to depth {depth}");
            assert!(got.warnings.is_empty(), "{:?}", got.warnings);
        }
        for (length, depth) in [("12.0", "5.0"), ("13.0", "0.0")] {
            let tml = chain_and(&[start(5, FIX), tie(length, depth)]);
            assert_eq!(line_shapes(&tml), line_shapes(&chain_and(&[])));
            let got = import_all(&tml);
            assert!(got.fixes.is_empty(), "{length} m to depth {depth}");
            assert_eq!(
                got.warnings,
                [
                    "1 GPS fix was not restored: the file puts the GPS position at a distance \
                     from the station"
                ]
            );
        }
        for (length, change) in [
            (f64::NAN, 0.0),
            (f64::INFINITY, 0.0),
            (0.0, f64::NAN),
            (0.0, f64::INFINITY),
        ] {
            assert!(!is_on_station(length, change), "{length} {change}");
        }
    }

    #[test]
    fn one_start_tied_to_two_stations_is_one_fix_on_the_first() {
        let got = import_all(&chain_and(&[
            start(5, FIX),
            closure(6, 1, 5, "A"),
            closure(7, 3, 5, "B"),
        ]));
        assert_eq!(got.fixes, [(0, 1, FIX.0, FIX.1)]);
        assert_eq!(
            got.warnings,
            [
                "1 more station shared a GPS fix with another station; the fix was restored on \
                 the first one only"
            ]
        );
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

    #[test]
    fn a_feet_file_ties_by_the_same_rule() {
        // 16.40 ft straight up from 16.40 ft: metres are compared, not feet.
        let rows = [
            start(0, (10.0, 20.0)),
            real(1, 0, "A").replace("<Depth>5.0<", "<Depth>16.40<"),
            real(2, 1, "A").replace("<Depth>5.0<", "<Depth>16.40<"),
            start(5, FIX),
            closure(6, 1, 5, "A")
                .replace("<Length>0.0<", "<Length>16.40<")
                .replace("<Depth>5.0<", "<Depth>0.0<"),
        ];
        let tml = parse_synthetic_tmlu(&crate::parsers::tml::test_helpers::wrap_xml_with(
            "ft",
            0.0,
            &rows.join("\n"),
        ));
        assert_eq!(import_all(&tml).fixes, [(0, 1, FIX.0, FIX.1)]);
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
