//! GPS fixes through an Ariane export and back: the real exporter, the
//! real parser and the real import, on synthetic surveys.

use crate::core::state::{AppState, VirtualShotMode};
use crate::core::{Command, CommandResult};
use crate::models::survey::{LineMeta, Project, StartAt, ZeroDatum};
use crate::models::{DatumRole, GpsCoordinates, LineId, ShotData, StationId};
use crate::parsers::tml::{
    convert_tml_with_options, parse_tml, resolve_gps_fixes, TmlImportOptions, TmlRootPlacement,
};

const PLACEMENT: (f64, f64) = (10.0, 20.0);
const FIX_MID: (f64, f64) = (10.0001, 20.0005);
const FIX_END: (f64, f64) = (10.0002, 20.0018);
const FIX_NEXT: (f64, f64) = (10.0003, 20.0028);

fn east(count: usize) -> Vec<ShotData> {
    (0..count)
        .map(|i| ShotData {
            length: 50.0,
            azimuth_in: 90.0,
            azimuth_out: 90.0,
            depth_in: i as f64,
            depth_out: (i + 1) as f64,
            ..Default::default()
        })
        .collect()
}

fn add(project: &mut Project, name: &str, at: StartAt, shots: usize) -> LineId {
    let mut shots = east(shots);
    if matches!(at, StartAt::Station(_)) {
        // "Next" goes on from the end of "Main", at its depth.
        for shot in &mut shots {
            shot.depth_in += 4.0;
            shot.depth_out += 4.0;
        }
    }
    let meta = LineMeta {
        name: Some(name.to_string()),
        color: "#3366ff".to_string(),
        ..LineMeta::default()
    };
    project.add_line(meta, at, shots).unwrap()
}

fn station(project: &Project, line: LineId, index: usize) -> StationId {
    project.line(line).unwrap().stations().nth(index).unwrap()
}

fn set_gps(project: &mut Project, line: LineId, index: usize, (lat, lon): (f64, f64)) {
    let station = station(project, line, index);
    project.push_datum(ZeroDatum {
        via: Some(line),
        ..ZeroDatum::new(station, GpsCoordinates::new(lat, lon, 0.0).unwrap())
    });
}

/// "Main" (4 x 50 m) and "Next" (3 x 50 m) going on from its end, placed by a
/// datum on Main 0, with fixes on Main 1, on Main's last station, where Next
/// goes on, and on Next 2.
fn survey(with_fixes: bool) -> Project {
    let mut project = Project::new("Fixes", None);
    let main = add(&mut project, "Main", StartAt::New, 4);
    let end = station(&project, main, 4);
    let next = add(&mut project, "Next", StartAt::Station(end), 3);
    set_gps(&mut project, main, 0, PLACEMENT);
    if with_fixes {
        set_gps(&mut project, main, 1, FIX_MID);
        set_gps(&mut project, main, 4, FIX_END);
        set_gps(&mut project, next, 2, FIX_NEXT);
    }
    assert!(project.validate().is_empty(), "{:?}", project.validate());
    project
}

fn new_state() -> AppState {
    let state = AppState::new().unwrap();
    let created = state.execute(Command::CreateProject {
        name: "Imported".to_string(),
        location: None,
    });
    assert!(created.success);
    state
}

fn project_of(state: &AppState) -> Project {
    state.get_project_state().unwrap()
}

/// Import the file at `path` as the app's command does.
fn import_file(
    state: &AppState,
    path: &std::path::Path,
    opts: &TmlImportOptions,
) -> (CommandResult, Vec<String>) {
    let tml = parse_tml(path).unwrap();
    let (lines, closures, mut warnings) = convert_tml_with_options(&tml, opts).unwrap();
    let (fixes, fix_warnings) = resolve_gps_fixes(&tml, opts);
    warnings.extend(fix_warnings);
    let result = state.execute_tml_import_sections(
        lines,
        closures,
        None,
        Vec::new(),
        Vec::new(),
        VirtualShotMode::Auto,
        None,
        fixes,
    );
    assert!(result.success, "import failed: {:?}", result.error);
    let receipt = result.import_receipt.as_ref().unwrap();
    warnings.extend(receipt.warnings.iter().cloned());
    (result, warnings)
}

/// Export `project` and import the file into a fresh project.
fn cycle(project: &Project, opts: &TmlImportOptions) -> (AppState, CommandResult, Vec<String>) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("fixes.tml");
    crate::export::survey::export_tml(project, &path).unwrap();
    let state = new_state();
    let (result, warnings) = import_file(&state, &path, opts);
    (state, result, warnings)
}

fn placed_at_origin() -> TmlImportOptions {
    TmlImportOptions {
        root_placement: Some(TmlRootPlacement::Origin),
        ..TmlImportOptions::default()
    }
}

/// Each datum as `(role, line name, station index on it, lat, lon)`, the GPS
/// in the 1e-6 degrees the file is written in.
fn datums(project: &Project) -> Vec<(DatumRole, String, usize, i64, i64)> {
    project
        .datums
        .iter()
        .zip(project.datum_roles())
        .map(|(datum, role)| {
            let line = project.line(datum.via.unwrap()).unwrap();
            let index = line.stations().position(|s| s == datum.station).unwrap();
            (
                role.unwrap(),
                line.name.clone().unwrap(),
                index,
                (datum.gps.latitude * 1e6).round() as i64,
                (datum.gps.longitude * 1e6).round() as i64,
            )
        })
        .collect()
}

fn line_shapes(project: &Project) -> Vec<(String, usize)> {
    project
        .lines()
        .iter()
        .map(|l| (l.name.clone().unwrap(), l.shots.len()))
        .collect()
}

fn micro((lat, lon): (f64, f64)) -> (i64, i64) {
    ((lat * 1e6).round() as i64, (lon * 1e6).round() as i64)
}

fn expect_datum(
    role: DatumRole,
    index: usize,
    gps: (f64, f64),
) -> (DatumRole, String, usize, i64, i64) {
    let (lat, lon) = micro(gps);
    (role, "Main + Next".to_string(), index, lat, lon)
}

#[test]
fn every_fix_comes_back_on_its_station_and_stays_there() {
    let opts = TmlImportOptions::default();
    let (plain, _, plain_warnings) = cycle(&survey(false), &opts);
    let (state, result, warnings) = cycle(&survey(true), &opts);
    let project = project_of(&state);

    assert!(plain_warnings.is_empty(), "{plain_warnings:?}");
    assert!(warnings.is_empty(), "{warnings:?}");
    assert_eq!(
        line_shapes(&project),
        line_shapes(&project_of(&plain)),
        "the fix at the end of Main must not keep Next from joining it"
    );
    let expected = [
        expect_datum(DatumRole::Placement, 0, PLACEMENT),
        expect_datum(DatumRole::GpsFix, 1, FIX_MID),
        expect_datum(DatumRole::GpsFix, 4, FIX_END),
        expect_datum(DatumRole::GpsFix, 6, FIX_NEXT),
    ];
    assert_eq!(datums(&project), expected);
    assert!(project.closures.is_empty(), "a fix is not a loop closure");
    assert!(project.validate().is_empty(), "{:?}", project.validate());

    let receipt = result.import_receipt.unwrap();
    assert_eq!(receipt.gps_fixes_restored, Some(3));
    assert!(receipt.info.is_empty(), "{:?}", receipt.info);
    assert_eq!(receipt.zero_datum_created.as_deref(), Some("Main + Next"));

    let (again, _, warnings) = cycle(&project, &opts);
    assert!(warnings.is_empty(), "{warnings:?}");
    assert_eq!(datums(&project_of(&again)), expected, "a second cycle");
}

#[test]
fn a_restored_fix_does_not_move_the_survey() {
    let opts = TmlImportOptions::default();
    let raw = |project: &Project| -> Vec<[i64; 2]> {
        let positions = project.raw_positions();
        let line = &project.lines()[0];
        line.stations()
            .map(|s| positions.xy(s).unwrap().map(|v| (v * 1e6).round() as i64))
            .collect()
    };
    let (plain, _, _) = cycle(&survey(false), &opts);
    let (fixed, _, _) = cycle(&survey(true), &opts);
    assert_eq!(raw(&project_of(&fixed)), raw(&project_of(&plain)));
}

#[test]
fn the_fixes_are_undone_and_redone_with_the_import() {
    let (state, _, _) = cycle(&survey(true), &TmlImportOptions::default());
    let imported = project_of(&state);
    assert_eq!(imported.datums.len(), 4);
    assert_eq!(state.get_undo_stack().len(), 1, "one import, one undo step");

    assert!(state.undo().success);
    let undone = project_of(&state);
    assert!(undone.lines().is_empty() && undone.datums.is_empty());
    assert!(undone.placements.is_empty());

    assert!(state.redo().success);
    let redone = project_of(&state);
    assert_eq!(datums(&redone), datums(&imported));
    assert_eq!(line_shapes(&redone), line_shapes(&imported));
    assert!(redone.validate().is_empty(), "{:?}", redone.validate());
}

#[test]
fn place_at_the_origin_keeps_the_origin_and_says_what_was_left_out() {
    let (state, result, warnings) = cycle(&survey(true), &placed_at_origin());
    let project = project_of(&state);
    assert!(project.datums.is_empty(), "{:?}", project.datums);
    let first = project.lines()[0].start;
    assert_eq!(project.raw_positions().xy(first), Some([0.0, 0.0]));
    assert_eq!(
        warnings,
        [
            "3 GPS fixes in the file were not restored, because their part of the survey was \
             placed at the origin. To keep them, import the file again with a GPS position \
             instead"
        ]
    );
    assert_eq!(result.import_receipt.unwrap().gps_fixes_restored, None);
    assert!(project.validate().is_empty(), "{:?}", project.validate());
}

#[test]
fn typed_coordinates_place_the_survey_and_the_fixes_stay_fixes() {
    let opts = TmlImportOptions {
        root_placement: Some(TmlRootPlacement::ZeroDatum {
            latitude: 10.00001,
            longitude: 20.00001,
        }),
        ..TmlImportOptions::default()
    };
    let (state, _, warnings) = cycle(&survey(true), &opts);
    assert!(warnings.is_empty(), "{warnings:?}");
    let got = datums(&project_of(&state));
    assert_eq!(
        got[0],
        expect_datum(DatumRole::Placement, 0, (10.00001, 20.00001))
    );
    assert_eq!(got.len(), 4);
    assert!(got[1..].iter().all(|d| d.0 == DatumRole::GpsFix));
}

#[test]
fn the_origin_choice_for_one_piece_leaves_the_fixes_of_another() {
    let mut project = Project::new("Two caves", None);
    let main = add(&mut project, "Main", StartAt::New, 3);
    let other = add(&mut project, "Other", StartAt::New, 3);
    set_gps(&mut project, main, 0, PLACEMENT);
    set_gps(&mut project, main, 1, FIX_MID);
    set_gps(&mut project, other, 0, (10.01, 20.0));
    set_gps(&mut project, other, 1, (10.0101, 20.0005));

    let (state, _, warnings) = cycle(&project, &placed_at_origin());
    let imported = project_of(&state);
    let got: Vec<_> = datums(&imported)
        .into_iter()
        .map(|(role, line, index, ..)| (role, line, index))
        .collect();
    assert_eq!(
        got,
        [
            (DatumRole::Placement, "Other".to_string(), 0),
            (DatumRole::GpsFix, "Other".to_string(), 1),
        ]
    );
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(
        warnings[0].starts_with("1 GPS fix in the file was not restored"),
        "{warnings:?}"
    );
}

/// Rows of a synthetic file: `(id, from, closure to, type, line, length,
/// (latitude, longitude))`, all on one trip.
type Row = (i64, i64, i64, &'static str, &'static str, f64, (f64, f64));

fn write_rows(path: &std::path::Path, rows: &[Row]) {
    use crate::parsers::tml::test_helpers::{tml_shot_xml_gps, wrap_xml};
    let xml: Vec<String> = rows
        .iter()
        .map(|&(id, from, to, kind, line, length, (lat, lon))| {
            tml_shot_xml_gps(id, from, kind, line, lat, lon)
                .replace("<ClosureToID>-1<", &format!("<ClosureToID>{to}<"))
                .replace("<Length>10.0<", &format!("<Length>{length}<"))
        })
        .collect();
    std::fs::write(path, wrap_xml(&xml.join("\n"))).unwrap();
}

const NO_GPS: (f64, f64) = (0.0, 0.0);

#[test]
fn a_second_fix_on_one_station_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("two-on-one.tmlu");
    write_rows(
        &path,
        &[
            (0, -1, -1, "START", "A", 0.0, PLACEMENT),
            (1, 0, -1, "REAL", "A", 10.0, NO_GPS),
            (2, 1, -1, "REAL", "A", 10.0, NO_GPS),
            (5, -1, -1, "START", "A", 0.0, FIX_MID),
            (6, 1, 5, "CLOSURE", "A", 0.0, NO_GPS),
            (7, -1, -1, "START", "A", 0.0, FIX_END),
            (8, 1, 7, "CLOSURE", "A", 0.0, NO_GPS),
        ],
    );
    let state = new_state();
    let (_, warnings) = import_file(&state, &path, &TmlImportOptions::default());
    let project = project_of(&state);
    assert_eq!(project.datums.len(), 2);
    assert_eq!(
        micro(FIX_MID),
        micro((
            project.datums[1].gps.latitude,
            project.datums[1].gps.longitude
        ))
    );
    assert_eq!(
        warnings,
        ["1 GPS fix in the file was not restored: the station already has a zero datum"]
    );
}

#[test]
fn a_fix_on_a_line_the_project_refuses_goes_with_it() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("refused.tmlu");
    write_rows(
        &path,
        &[
            (0, -1, -1, "START", "A", 0.0, PLACEMENT),
            (1, 0, -1, "REAL", "A", 10.0, NO_GPS),
            (2, 1, -1, "REAL", "A", 10.0, NO_GPS),
            // Past the 1,000 km a measurement may have.
            (3, 1, -1, "REAL", "Far", 2_000_000.0, NO_GPS),
            (4, 3, -1, "REAL", "Far", 10.0, NO_GPS),
            (5, -1, -1, "START", "Far", 0.0, FIX_MID),
            (6, 3, 5, "CLOSURE", "Far", 0.0, NO_GPS),
        ],
    );
    let state = new_state();
    let (result, warnings) = import_file(&state, &path, &TmlImportOptions::default());
    assert_eq!(project_of(&state).datums.len(), 1);
    assert!(warnings.is_empty(), "{warnings:?}");
    let problems = result.import_receipt.unwrap().line_problems.unwrap();
    assert_eq!(problems.len(), 1, "{problems:?}");
}

/// START 5 tied to `first` and then to `second`, on a line A (rows 1 to 3)
/// with a line Far off its station 1 (rows 11 and 12, `far` m long).
fn shared_start(far: f64, first: i64, second: i64, extra: &[Row]) -> Vec<Row> {
    let mut rows: Vec<Row> = vec![
        (0, -1, -1, "START", "A", 0.0, PLACEMENT),
        (1, 0, -1, "REAL", "A", 10.0, NO_GPS),
        (2, 1, -1, "REAL", "A", 10.0, NO_GPS),
        (3, 2, -1, "REAL", "A", 10.0, NO_GPS),
        (11, 1, -1, "REAL", "Far", far, NO_GPS),
        (12, 11, -1, "REAL", "Far", 10.0, NO_GPS),
    ];
    rows.extend_from_slice(extra);
    rows.extend_from_slice(&[
        (5, -1, -1, "START", "A", 0.0, FIX_MID),
        (6, first, 5, "CLOSURE", "A", 0.0, NO_GPS),
        (7, second, 5, "CLOSURE", "A", 0.0, NO_GPS),
    ]);
    rows
}

/// Import `rows`: each datum as `(role, line, station)`, what the receipt says
/// was restored, and every warning.
fn outcome_of(
    rows: &[Row],
    opts: &TmlImportOptions,
) -> (Vec<(DatumRole, String, usize)>, Option<u32>, Vec<String>) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("shared.tmlu");
    write_rows(&path, rows);
    let state = new_state();
    let (result, warnings) = import_file(&state, &path, opts);
    let project = project_of(&state);
    assert!(project.validate().is_empty(), "{:?}", project.validate());
    let at = datums(&project)
        .into_iter()
        .map(|(role, line, index, ..)| (role, line, index))
        .collect();
    (
        at,
        result.import_receipt.unwrap().gps_fixes_restored,
        warnings,
    )
}

fn placement_on_a() -> (DatumRole, String, usize) {
    (DatumRole::Placement, "A".to_string(), 0)
}

const SHARED: &str =
    "The file ties 1 GPS fix to more than one station; it was restored on one station only";

#[test]
fn a_shared_fix_goes_on_the_first_of_its_stations() {
    let (at, restored, warnings) =
        outcome_of(&shared_start(10.0, 2, 3, &[]), &TmlImportOptions::default());
    assert_eq!(
        at,
        [placement_on_a(), (DatumRole::GpsFix, "A".to_string(), 2)]
    );
    assert_eq!(restored, Some(1));
    assert_eq!(warnings, [SHARED]);
}

/// Nothing was restored, so nothing may say that it was.
#[test]
fn a_shared_fix_at_the_origin_is_one_fix_left_out() {
    let (at, restored, warnings) = outcome_of(&shared_start(10.0, 2, 3, &[]), &placed_at_origin());
    assert!(at.is_empty(), "{at:?}");
    assert_eq!(restored, None);
    assert_eq!(
        warnings,
        [
            "1 GPS fix in the file was not restored, because its part of the survey was placed \
             at the origin. To keep it, import the file again with a GPS position instead"
        ]
    );
}

#[test]
fn a_shared_fix_passes_over_a_refused_line() {
    let (at, restored, warnings) = outcome_of(
        &shared_start(2_000_000.0, 11, 3, &[]),
        &TmlImportOptions::default(),
    );
    assert_eq!(
        at,
        [placement_on_a(), (DatumRole::GpsFix, "A".to_string(), 3)]
    );
    assert_eq!(restored, Some(1));
    assert_eq!(warnings, [SHARED]);
}

#[test]
fn a_shared_fix_passes_over_an_occupied_station() {
    let own_fix: [Row; 2] = [
        (8, -1, -1, "START", "A", 0.0, FIX_END),
        (9, 2, 8, "CLOSURE", "A", 0.0, NO_GPS),
    ];
    let (at, restored, warnings) = outcome_of(
        &shared_start(10.0, 2, 3, &own_fix),
        &TmlImportOptions::default(),
    );
    assert_eq!(
        at,
        [
            placement_on_a(),
            (DatumRole::GpsFix, "A".to_string(), 2),
            (DatumRole::GpsFix, "A".to_string(), 3),
        ]
    );
    assert_eq!(restored, Some(2));
    assert_eq!(warnings, [SHARED]);
}
