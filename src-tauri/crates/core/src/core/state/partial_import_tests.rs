//! #814: one line that cannot be imported costs the user that line, not
//! the file. Everything else imports, and the receipt names what was lost.
//!
//! Ported to the station graph: a line whose placement cannot be made is a
//! free piece at the origin (0.6.0: `create_line` left it there), a joining
//! placement that works is a junction (0.6.0: a merge), and every partial
//! import is one undo entry that lands bit for bit.

use super::{AppState, VirtualShotMode};
use crate::core::command::{CommandResult, ImportReceipt};
use crate::core::Command;
use crate::models::survey::Project;
use crate::models::{
    ClosureStrategy, GpsCoordinates, ImportClosure, ImportLineConfig, ImportPlacement, LineId,
    ShotData, StationRef,
};
use crate::persistence::stalx_v2::{self, Extras, Mode};

fn shot(length: f64) -> ShotData {
    ShotData {
        azimuth_in: 45.0,
        azimuth_out: 225.0,
        length,
        depth_in: 10.0,
        depth_out: 11.0,
        ..Default::default()
    }
}

/// A two-shot config whose second shot has `length`. A NaN makes a line the
/// funnel refuses, the shape a bad row in any importer produces; a zero or
/// negative one imports as a 1 mm tie (#818).
fn line(index: u32, name: &str, length: f64, placement: ImportPlacement) -> ImportLineConfig {
    ImportLineConfig {
        cave_section: None,
        reverse: false,
        line_index: index,
        name: Some(name.to_string()),
        surveyor: None,
        date: None,
        color: "#ff0000".to_string(),
        direction: None,
        quality: 1.0,
        shots: vec![shot(10.0), shot(length)],
        station_comments: Vec::new(),
        station_names: Vec::new(),
        station_external: Vec::new(),
        placement,
        azimuth_reference: None,
        explorers: None,
        override_date: None,
        surveyors: None,
        landed_warnings: Vec::new(),
    }
}

fn new_state() -> AppState {
    let state = AppState::new().unwrap();
    assert!(
        state
            .execute(Command::CreateProject {
                name: "Partial".to_string(),
                location: None,
            })
            .success
    );
    state
}

fn import(
    state: &AppState,
    lines: Vec<ImportLineConfig>,
    closures: Vec<ImportClosure>,
) -> CommandResult {
    state.execute_import_lines(
        lines,
        closures,
        None,
        Vec::new(),
        Vec::new(),
        VirtualShotMode::Auto,
    )
}

fn project(state: &AppState) -> Project {
    state.get_project_state().unwrap()
}

fn names(project: &Project) -> Vec<String> {
    project
        .lines()
        .iter()
        .map(|l| l.name.clone().unwrap_or_default())
        .collect()
}

fn receipt(result: &CommandResult) -> &ImportReceipt {
    result.import_receipt.as_ref().expect("a receipt")
}

/// The receipt's per-line entries: what the import lost or could not connect.
fn problems(result: &CommandResult) -> &[String] {
    receipt(result).line_problems.as_deref().unwrap_or_default()
}

/// The line named `name`.
fn line_named(project: &Project, name: &str) -> LineId {
    project
        .lines()
        .iter()
        .find(|l| l.name.as_deref() == Some(name))
        .unwrap_or_else(|| panic!("no line {name}"))
        .id
}

/// The raw horizontal position of slot `(line, index)`.
fn xy(project: &Project, line: LineId, index: usize) -> [f64; 2] {
    let station = project.line(line).unwrap().station(index).unwrap();
    project.raw_positions().xy(station).unwrap()
}

/// Whether the line is a free piece of its own with its first station at
/// the origin: what 0.6.0's `create_line` left when the placement failed.
fn floats_at_origin(project: &Project, line: LineId) -> bool {
    let [x, y] = xy(project, line, 0);
    let start = project.line(line).unwrap().start;
    let topology = project.topology();
    let alone = topology
        .component_of(start)
        .and_then(|c| topology.component(c))
        .is_some_and(|c| c.lines == [line]);
    x.abs() < 1e-9 && y.abs() < 1e-9 && alone
}

/// The v2 text of `p` without what a step may change by design and without
/// the id allocators, which stand higher after an undo (plan 8.1).
fn canonical(p: &Project) -> String {
    let mut p = p.clone();
    p.modified_at = p.created_at;
    p.file_path = None;
    let bytes = stalx_v2::encode(&p, &Extras::default(), Mode::Normal).unwrap();
    String::from_utf8(bytes)
        .unwrap()
        .lines()
        .filter(|l| !l.starts_with("\"counters\""))
        .collect::<Vec<_>>()
        .join("\n")
}

fn origin_datum(station_index: u32) -> ImportPlacement {
    ImportPlacement::ZeroDatum {
        coordinates: GpsCoordinates {
            latitude: 20.5,
            longitude: -87.3,
            depth_reference: 0.0,
        },
        station_index,
    }
}

fn from_nowhere() -> ImportPlacement {
    ImportPlacement::FromExisting {
        import_station: 0,
        existing_station: StationRef::new(9999, 0),
    }
}

#[test]
fn a_refused_line_costs_only_itself() {
    let state = new_state();
    let result = import(
        &state,
        vec![
            line(0, "Good", 5.0, ImportPlacement::Origin),
            line(1, "Bad", f64::NAN, ImportPlacement::Origin),
            line(2, "Also good", 3.0, ImportPlacement::Origin),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    assert_eq!(names(&project(&state)), ["Good", "Also good"]);
    assert_eq!(result.line_ids.len(), 2);

    let receipt = receipt(&result);
    assert_eq!(receipt.lines_imported, 2);
    // Two shots per line: the refused line's shots never landed.
    assert_eq!(receipt.shot_count, 4);
    assert_eq!(
        problems(&result),
        ["Line \"Bad\" was not imported: Line has a shot with a non-finite (NaN/inf) value"],
        "the refused line gets its own receipt entry, apart from the warnings"
    );
    assert!(
        !receipt.warnings.iter().any(|w| w.contains("\"Bad\"")),
        "{:?}",
        receipt.warnings
    );
    // The history entry names the lines that landed, never the refused one.
    let stack = state.get_undo_stack();
    assert_eq!(stack.len(), 1, "ONE entry");
    let label = &stack[0].description;
    assert!(
        label.contains("Good") && !label.contains("\"Bad\""),
        "{label}"
    );
}

#[test]
fn a_line_joining_a_refused_one_imports_on_its_own() {
    let state = new_state();
    let result = import(
        &state,
        vec![
            line(0, "Bad", f64::NAN, ImportPlacement::Origin),
            line(
                1,
                "Branch",
                4.0,
                ImportPlacement::FromImporting {
                    import_station: 0,
                    target_line_index: 0,
                    target_station_index: 1,
                },
            ),
        ],
        // A loop closure between the two: its far end was never created.
        vec![ImportClosure {
            from_line_index: 0,
            from_station_index: 2,
            to_line_index: 1,
            to_station_index: 2,
        }],
    );
    assert!(result.success, "{:?}", result.error);
    let p = project(&state);
    assert_eq!(names(&p), ["Branch"]);
    assert!(p.merge_pairs().is_empty(), "nothing to join onto");
    assert!(floats_at_origin(&p, line_named(&p, "Branch")));
    assert!(p.closures.is_empty());

    assert_eq!(
        problems(&result),
        [
            "Line \"Bad\" was not imported: Line has a shot with a non-finite (NaN/inf) value",
            "Line \"Branch\" was imported on its own: the line it joins was not imported",
        ]
    );
    let warnings = &receipt(&result).warnings;
    assert!(
        warnings
            .iter()
            .any(|w| w.starts_with("1 loop closure could not be created")),
        "{warnings:?}"
    );
}

/// A same-batch placement onto a line later in the list cannot be made
/// either (0.6.0 refused the whole import): the line imports on its own.
#[test]
fn a_line_joining_one_later_in_the_list_imports_on_its_own() {
    let state = new_state();
    let result = import(
        &state,
        vec![
            line(
                0,
                "Early",
                3.0,
                ImportPlacement::FromImporting {
                    import_station: 0,
                    target_line_index: 1,
                    target_station_index: 0,
                },
            ),
            line(1, "Late", 3.0, ImportPlacement::Origin),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    let p = project(&state);
    assert_eq!(names(&p), ["Early", "Late"]);
    assert!(p.merge_pairs().is_empty());
    assert_eq!(
        problems(&result),
        ["Line \"Early\" was imported on its own: the line it joins was not imported"]
    );
}

#[test]
fn a_failed_placement_keeps_the_line_unconnected() {
    let state = new_state();
    let result = import(
        &state,
        vec![
            line(0, "Good", 5.0, ImportPlacement::Origin),
            line(1, "Unmerged", 3.0, from_nowhere()),
            line(2, "Unplaced", 3.0, origin_datum(99)),
            line(
                3,
                "Unsnapped",
                3.0,
                ImportPlacement::ManualSnap {
                    align_station_index: 0,
                    snapped_to_station: StationRef::new(9999, 0),
                },
            ),
            line(
                4,
                "Misjoined",
                3.0,
                ImportPlacement::FromImporting {
                    import_station: 0,
                    target_line_index: 0,
                    target_station_index: 99,
                },
            ),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    let p = project(&state);
    assert_eq!(
        names(&p),
        ["Good", "Unmerged", "Unplaced", "Unsnapped", "Misjoined"]
    );
    assert!(p.merge_pairs().is_empty());
    assert!(p.datums.is_empty());
    for name in ["Unmerged", "Unplaced", "Unsnapped", "Misjoined"] {
        assert!(
            floats_at_origin(&p, line_named(&p, name)),
            "{name} is a free piece at the origin"
        );
    }
    assert!(
        receipt(&result).zero_datum_created.is_none(),
        "no datum was set"
    );
    assert_eq!(receipt(&result).shot_count, 10, "every line landed");

    let entries = problems(&result);
    assert_eq!(entries.len(), 4, "{entries:?}");
    for prefix in [
        "Line \"Unmerged\" was imported, but its connection to the existing survey could not \
         be made: Station 0 of line 9999 does not exist",
        "Line \"Unplaced\" was imported, but its zero datum could not be set: Station 99 of line",
        "Line \"Unsnapped\" was imported, but it could not be snapped to its station: Station 0 \
         of line 9999 does not exist",
        "Line \"Misjoined\" was imported, but its connection to the line it joins could not be \
         made: Station 99 of line",
    ] {
        assert!(
            entries.iter().any(|w| w.starts_with(prefix)),
            "{prefix}: {entries:?}"
        );
    }
}

#[test]
fn every_line_refused_fails_and_names_each() {
    let state = new_state();
    let before = project(&state);
    let result = import(
        &state,
        vec![
            line(0, "First bad", f64::NAN, ImportPlacement::Origin),
            line(1, "Second bad", f64::NAN, ImportPlacement::Origin),
        ],
        Vec::new(),
    );
    assert!(!result.success);
    let error = result.error.unwrap_or_default();
    assert!(error.starts_with("Nothing was imported"), "{error}");
    assert!(
        error.contains("\"First bad\"") && error.contains("\"Second bad\""),
        "{error}"
    );
    assert!(project(&state).lines().is_empty());
    assert_eq!(canonical(&project(&state)), canonical(&before));
    assert!(state.get_undo_stack().is_empty(), "no entry");
}

/// More refused lines than the message names: the first five, then a count.
#[test]
fn the_nothing_imported_message_names_five_and_counts_the_rest() {
    let state = new_state();
    let lines = (0..8)
        .map(|i| line(i, &format!("Bad {i}"), f64::NAN, ImportPlacement::Origin))
        .collect();
    let result = import(&state, lines, Vec::new());
    let error = result.error.unwrap_or_default();
    assert!(error.contains("\"Bad 4\""), "{error}");
    assert!(!error.contains("\"Bad 5\""), "{error}");
    assert!(
        error.ends_with("(3 more lines were not imported.)"),
        "{error}"
    );
}

#[test]
fn one_undo_removes_a_partial_import_and_redo_restores_it() {
    let state = new_state();
    let before = project(&state);
    let result = import(
        &state,
        vec![
            line(0, "Good", 5.0, ImportPlacement::Origin),
            line(1, "Bad", f64::NAN, ImportPlacement::Origin),
            line(2, "Unmerged", 3.0, from_nowhere()),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    let after = project(&state);
    assert_eq!(state.get_undo_stack().len(), 1, "ONE entry");

    assert!(state.undo().success);
    assert!(project(&state).lines().is_empty());
    assert_eq!(
        canonical(&project(&state)),
        canonical(&before),
        "undo is exact"
    );
    assert!(state.redo().success);
    assert_eq!(names(&project(&state)), ["Good", "Unmerged"]);
    assert_eq!(
        canonical(&project(&state)),
        canonical(&after),
        "redo is exact"
    );
}

#[test]
fn a_refused_line_names_its_shot_by_its_line_and_stations() {
    // The refused line never gets a line id, so a shot named by an id
    // ("Shot <id>:2") would point at whichever line landed next. The shot is
    // named by the line's own name and its station positions instead. An
    // import ties a shot with no length (#818), so a line created onto a
    // station, which builds through the same funnel, is what still refuses it.
    let state = new_state();
    let good = import(
        &state,
        vec![line(0, "Good", 5.0, ImportPlacement::Origin)],
        Vec::new(),
    );
    assert!(good.success, "{:?}", good.error);
    let target = StationRef::new(line_named(&project(&state), "Good"), 0);
    let result = state.execute_create_and_merge(
        Some("Bad".to_string()),
        None,
        None,
        "#ff0000".to_string(),
        None,
        vec![shot(10.0), shot(0.0)],
        0,
        target,
        ClosureStrategy::Batch,
    );
    assert!(!result.success);
    assert_eq!(
        result.error.as_deref(),
        Some("Shot Bad: 1 \u{2192} 2 has zero length")
    );
}

/// #818: every importer funnels through `import_lines`, which gives a shot
/// with no length (zero, or negative after a correction) the coincident-tie
/// length instead of refusing its whole line. One receipt line counts them. A
/// non-finite length is still refused.
#[test]
fn a_shot_with_no_length_imports_as_a_coincident_tie() {
    let state = new_state();
    let result = import(
        &state,
        vec![
            line(0, "Zero", 0.0, ImportPlacement::Origin),
            line(1, "Negative", -2.0, ImportPlacement::Origin),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    let p = project(&state);
    assert_eq!(names(&p), ["Zero", "Negative"]);
    for l in p.lines() {
        let tie = l.shots[1].length - crate::parsers::geo::COINCIDENT_TIE_EPSILON_M;
        assert!(tie.abs() < 1e-12, "{}", l.shots[1].length);
    }
    let receipt = receipt(&result);
    assert!(problems(&result).is_empty(), "{:?}", problems(&result));
    assert!(
        receipt
            .warnings
            .iter()
            .any(|w| w.starts_with("2 shots with no length were given a negligible")),
        "{:?}",
        receipt.warnings
    );
}

/// The DMP wizard's all-or-nothing route gets the same tie: a MNemo shot of
/// length 0 no longer fails the whole wizard import (#818).
#[test]
fn the_all_or_nothing_route_ties_a_shot_with_no_length() {
    let state = new_state();
    let result = state.execute_import_lines_all_or_nothing(
        vec![line(0, "Zero", 0.0, ImportPlacement::Origin)],
        None,
        Vec::new(),
        Vec::new(),
        VirtualShotMode::Auto,
    );
    assert!(result.success, "{:?}", result.error);
    assert_eq!(names(&project(&state)), ["Zero"]);
}

/// A tie in a line that is then refused for another reason (here a NaN)
/// never landed, so the receipt does not count it.
#[test]
fn a_refused_lines_ties_are_not_counted() {
    let state = new_state();
    let mut bad = line(0, "Bad", 0.0, ImportPlacement::Origin);
    bad.shots.push(shot(f64::NAN));
    let result = import(
        &state,
        vec![bad, line(1, "Good", 5.0, ImportPlacement::Origin)],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    let warnings = &receipt(&result).warnings;
    assert!(
        !warnings.iter().any(|w| w.contains("with no length")),
        "{warnings:?}"
    );
}

#[test]
fn a_move_that_cannot_be_made_keeps_the_line_where_it_was_created() {
    let state = new_state();
    let result = import(
        &state,
        vec![line(
            0,
            "Unmoved",
            3.0,
            ImportPlacement::Manual {
                align_station_index: 0,
                offset: Some(crate::models::Coordinates {
                    x: f64::NAN,
                    y: 0.0,
                    z: 0.0,
                }),
            },
        )],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    let p = project(&state);
    assert_eq!(names(&p), ["Unmoved"]);
    assert!(
        floats_at_origin(&p, line_named(&p, "Unmoved")),
        "a refused move leaves the line where it was created"
    );
    let entries = problems(&result);
    assert!(
        entries.iter().any(|w| w.starts_with(
            "Line \"Unmoved\" was imported, but it could not be moved to where it was placed: \
             Move offset must be finite"
        )),
        "{entries:?}"
    );
}

/// The dedup hashes are one per SELECTED line, not per landed one, so a
/// partial import records none: marking a refused line "already imported"
/// would deselect it on the next import of the same file. The file hash is
/// kept: part of the file landed.
#[test]
fn a_partial_import_records_no_line_hashes_but_the_file_hash() {
    let state = new_state();
    let result = state.execute_import_lines(
        vec![
            line(0, "Good", 5.0, ImportPlacement::Origin),
            line(1, "Bad", f64::NAN, ImportPlacement::Origin),
        ],
        Vec::new(),
        Some("file".to_string()),
        vec!["h0".to_string(), "h1".to_string()],
        Vec::new(),
        VirtualShotMode::Auto,
    );
    assert!(result.success, "{:?}", result.error);
    let tracked = state
        .check_line_hashes(&["h0".to_string(), "h1".to_string()])
        .unwrap();
    assert_eq!(tracked, [false, false]);
    assert_eq!(project(&state).imported_file_hashes, ["file"]);
}

/// An unconnected line is not a lost one: the line hashes are recorded when
/// every line landed, connected or not.
#[test]
fn an_unconnected_line_still_records_the_line_hashes() {
    let state = new_state();
    let result = state.execute_import_lines(
        vec![
            line(0, "Good", 5.0, ImportPlacement::Origin),
            line(1, "Unmerged", 3.0, from_nowhere()),
        ],
        Vec::new(),
        None,
        vec!["h0".to_string(), "h1".to_string()],
        Vec::new(),
        VirtualShotMode::Auto,
    );
    assert!(result.success, "{:?}", result.error);
    let tracked = state
        .check_line_hashes(&["h0".to_string(), "h1".to_string()])
        .unwrap();
    assert_eq!(tracked, [true, true]);
}

/// The DMP wizard's route keeps the whole import or nothing: it maps the
/// returned ids onto its configs by position and sends overlap edits tied to
/// particular lines, so a skipped or unconnected line must roll back.
#[test]
fn the_all_or_nothing_route_rolls_back_on_a_refused_or_unconnected_line() {
    for bad in [
        line(1, "Bad", f64::NAN, ImportPlacement::Origin),
        line(1, "Bad", 3.0, from_nowhere()),
        line(
            1,
            "Bad",
            3.0,
            ImportPlacement::FromImporting {
                import_station: 0,
                target_line_index: 7,
                target_station_index: 0,
            },
        ),
    ] {
        let state = new_state();
        let before = project(&state);
        let result = state.execute_import_lines_all_or_nothing(
            vec![line(0, "Good", 5.0, ImportPlacement::Origin), bad],
            Some("file".to_string()),
            vec!["h0".to_string(), "h1".to_string()],
            Vec::new(),
            VirtualShotMode::Auto,
        );
        assert!(!result.success);
        let error = result.error.unwrap_or_default();
        assert!(
            error.starts_with("The import was undone and nothing was kept")
                && error.contains("Line \"Bad\""),
            "{error}"
        );
        assert!(project(&state).lines().is_empty());
        assert_eq!(canonical(&project(&state)), canonical(&before));
        assert_eq!(
            state
                .check_line_hashes(&["h0".to_string(), "h1".to_string()])
                .unwrap(),
            [false, false]
        );
        assert!(state.get_undo_stack().is_empty(), "no entry");
    }
}

/// The all-or-nothing route imports a sound file exactly as the other one
/// does.
#[test]
fn the_all_or_nothing_route_imports_a_sound_file() {
    let state = new_state();
    let result = state.execute_import_lines_all_or_nothing(
        vec![
            line(0, "One", 5.0, origin_datum(0)),
            line(
                1,
                "Two",
                3.0,
                ImportPlacement::FromImporting {
                    import_station: 0,
                    target_line_index: 0,
                    target_station_index: 2,
                },
            ),
        ],
        None,
        vec!["h0".to_string(), "h1".to_string()],
        Vec::new(),
        VirtualShotMode::Auto,
    );
    assert!(result.success, "{:?}", result.error);
    assert!(result.import_receipt.unwrap().line_problems.is_none());
    let p = project(&state);
    assert_eq!(names(&p), ["One", "Two"]);
    assert_eq!(p.merge_pairs().len(), 1, "a junction");
}

fn not_connected(state: &AppState) -> Vec<crate::models::ProjectWarning> {
    let project = project(state);
    state
        .compute_project_warnings(&project)
        .into_iter()
        .filter(|w| w.code == crate::models::LINE_NOT_CONNECTED)
        .collect()
}

/// A line whose import connection failed stays findable after the receipt
/// is closed: the Warnings tab lists it, on its first shot, as advisory.
#[test]
fn an_unconnected_line_is_listed_in_the_warnings() {
    let state = new_state();
    let result = import(
        &state,
        vec![
            line(0, "Placed", 5.0, origin_datum(0)),
            line(1, "Unmerged", 3.0, from_nowhere()),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    let p = project(&state);
    let placed = line_named(&p, "Placed");
    let unmerged = line_named(&p, "Unmerged");

    let warnings = not_connected(&state);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    let w = &warnings[0];
    assert_eq!((w.line_id, w.shot_index), (unmerged, 0));
    assert_eq!(
        w.shot_uuid.as_deref(),
        Some(p.line(unmerged).unwrap().shots[0].uuid.as_str())
    );
    assert_eq!(
        w.severity,
        crate::core::WarningSeverity::Warning,
        "it can be ignored"
    );
    assert_eq!(
        w.message,
        "Line \"Unmerged\" is not connected to the rest of the survey and has no zero datum, \
         so nothing places it: merge a station onto the survey or give it a zero datum"
    );
    // RS-PROSE: the line is a part, its words the quoted name.
    let parts = w
        .message_parts
        .as_deref()
        .expect("the message names its line");
    assert_eq!(crate::models::prose::plain(parts), w.message);
    assert!(parts.iter().any(|part| matches!(
        part,
        crate::models::ProsePart::Line(l)
            if l.line_id == Some(unmerged) && l.name == "Unmerged" && l.text == "\"Unmerged\""
    )));
    // The open-project entry point (the IPC's) lists it too.
    assert_eq!(
        state
            .open_project_warnings()
            .iter()
            .filter(|w| w.code == crate::models::LINE_NOT_CONNECTED)
            .count(),
        1
    );

    // Merging it onto the survey is the fix, and the warning goes with it.
    let merged = state.execute(Command::MergeStations {
        station_a: StationRef::new(unmerged, 0),
        station_b: StationRef::new(placed, 2),
        keep: None,
        renames: None,
    });
    assert!(merged.success, "{:?}", merged.error);
    assert!(not_connected(&state).is_empty());
}

/// Only an odd one out is flagged: in a project with no zero datum anywhere,
/// every piece floats and there is nothing to connect them to.
#[test]
fn no_unconnected_warning_without_any_zero_datum() {
    let state = new_state();
    let result = import(
        &state,
        vec![
            line(0, "One", 5.0, ImportPlacement::Origin),
            line(1, "Two", 3.0, ImportPlacement::Origin),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    assert!(not_connected(&state).is_empty());
}

/// A piece of several joined lines is listed once, on its first line.
#[test]
fn a_merged_floating_piece_is_listed_once() {
    let state = new_state();
    let result = import(
        &state,
        vec![
            line(0, "Placed", 5.0, origin_datum(0)),
            line(1, "Loose", 3.0, ImportPlacement::Origin),
            line(
                2,
                "Loose branch",
                3.0,
                ImportPlacement::FromImporting {
                    import_station: 0,
                    target_line_index: 1,
                    target_station_index: 2,
                },
            ),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    let warnings = not_connected(&state);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert_eq!(warnings[0].line_id, line_named(&project(&state), "Loose"));
    assert!(
        warnings[0]
            .message
            .starts_with("Line \"Loose\" and 1 line merged with it are not connected"),
        "{}",
        warnings[0].message
    );
    assert!(warnings[0]
        .message
        .contains("have no zero datum, so nothing places them"));
}

/// Each floating piece is listed once, in line order; a zero datum on one
/// places it and its warning goes; the last datum's removal floats every
/// piece, and then none is the odd one out.
#[test]
fn each_floating_piece_is_listed_until_something_places_it() {
    let state = new_state();
    let result = import(
        &state,
        vec![
            line(0, "Placed", 5.0, origin_datum(0)),
            line(1, "Loose A", 3.0, ImportPlacement::Origin),
            line(2, "Loose B", 3.0, ImportPlacement::Origin),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    let p = project(&state);
    let (a, b) = (line_named(&p, "Loose A"), line_named(&p, "Loose B"));
    let listed = |state: &AppState| -> Vec<LineId> {
        not_connected(state).iter().map(|w| w.line_id).collect()
    };
    assert_eq!(listed(&state), [a, b]);

    let datum = state.execute(Command::SetZeroDatum {
        station_ref: StationRef::new(b, 0),
        coordinates: GpsCoordinates {
            latitude: 20.6,
            longitude: -87.3,
            depth_reference: 0.0,
        },
        accuracy_m: None,
        entrance: None,
    });
    assert!(datum.success, "{:?}", datum.error);
    assert_eq!(listed(&state), [a], "a datum places its piece");
    assert!(state.undo().success);
    assert_eq!(listed(&state), [a, b], "and its undo floats it again");
}

/// The line name in the warning is file-controlled text: filtered and
/// bounded like every receipt string.
#[test]
fn the_unconnected_warning_sanitises_the_line_name() {
    let state = new_state();
    let hostile = format!("Bidi\u{202e}name{}", "x".repeat(10_000));
    let result = import(
        &state,
        vec![
            line(0, "Placed", 5.0, origin_datum(0)),
            line(1, &hostile, 3.0, ImportPlacement::Origin),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    let warnings = not_connected(&state);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    let message = &warnings[0].message;
    assert!(!message.contains('\u{202e}'), "bidi override survived");
    assert!(
        message.chars().count() < 1_000,
        "{} chars",
        message.chars().count()
    );
}

/// The reason in a refused line's entry gets the filter the line's name
/// gets. The length refusals that quoted the line's name no longer come from
/// an import (#818), so this pins the entry builder itself.
#[test]
fn a_refused_lines_reason_is_filtered_like_its_name() {
    let entry = super::import_funnel::refused_entry(
        "Bad",
        "Shot Bad\u{202e}name: 1 \u{2192} 2 has zero length",
    );
    assert!(entry.contains("has zero length"), "{entry:?}");
    assert!(
        !entry.contains('\u{202e}'),
        "bidi override survived: {entry:?}"
    );
}

/// A refused line's receipt entry, and the failure message an all-refused
/// import builds from the entries, filter the file's text: no bidi override
/// reaches the dialog.
#[test]
fn a_refused_lines_entry_is_filtered_like_its_name() {
    let hostile = "Bad\u{202e}name";

    let state = new_state();
    let result = import(
        &state,
        vec![
            line(0, "Good", 5.0, ImportPlacement::Origin),
            line(1, hostile, f64::NAN, ImportPlacement::Origin),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    let entry = &problems(&result)[0];
    assert!(entry.contains("non-finite"), "{entry:?}");
    assert!(
        !entry.contains('\u{202e}'),
        "bidi override survived: {entry:?}"
    );

    let state = new_state();
    let result = import(
        &state,
        vec![line(0, hostile, f64::NAN, ImportPlacement::Origin)],
        Vec::new(),
    );
    assert!(!result.success);
    let error = result.error.unwrap_or_default();
    assert!(error.starts_with("Nothing was imported"), "{error:?}");
    assert!(
        !error.contains('\u{202e}'),
        "bidi override survived: {error:?}"
    );
}

/// The receipt bounds the per-line entries like the warnings (#814): a
/// hostile file can refuse one line per entry.
#[test]
fn the_line_problems_are_capped_in_the_receipt() {
    let state = new_state();
    let mut lines: Vec<ImportLineConfig> = (0..60)
        .map(|i| line(i, &format!("Bad {i}"), f64::NAN, ImportPlacement::Origin))
        .collect();
    lines.push(line(60, "Good", 5.0, ImportPlacement::Origin));
    let result = import(&state, lines, Vec::new());
    assert!(result.success, "{:?}", result.error);
    let entries = problems(&result);
    assert_eq!(entries.len(), 51, "50 entries and the count of the rest");
    assert_eq!(entries.last().unwrap(), "... and 10 more lines");
}

/// The unplaced-piece warning's code is stored with every Ignore, and master
/// (0.5.x) builds store it as `SECTION_NOT_CONNECTED`, the spelling from before
/// the Section -> Line rename; the frontend matches the same string. An Ignore
/// stored under that literal code must still resolve the warning here, and
/// ride the save.
#[test]
fn the_not_connected_code_keeps_masters_spelling() {
    assert_eq!(crate::models::LINE_NOT_CONNECTED, "SECTION_NOT_CONNECTED");

    let temp = tempfile::TempDir::new().unwrap();
    let path = temp.path().join("cave.stalx");
    let state = new_state();
    let result = import(
        &state,
        vec![
            line(0, "Placed", 5.0, origin_datum(0)),
            line(1, "Loose", 3.0, ImportPlacement::Origin),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    assert!(
        state
            .execute(Command::SaveProject {
                path: Some(path.clone()),
            })
            .success
    );
    let warnings = not_connected(&state);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(!warnings[0].is_resolved);

    state
        .save_resolved_warning(&crate::persistence::ResolvedWarning {
            line_id: warnings[0].line_id,
            shot_id: warnings[0].shot_id,
            warning_code: "SECTION_NOT_CONNECTED".to_string(),
            resolved_at: chrono::Utc::now(),
            resolved_comment: None,
            shot_uuid: warnings[0].shot_uuid.clone(),
        })
        .unwrap();
    let warnings = not_connected(&state);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(
        warnings[0].is_resolved,
        "an Ignore stored under the literal code resolves the warning"
    );

    // The Ignore rides the save and is read back on open.
    assert!(state.execute(Command::SaveProject { path: None }).success);
    let reopened = AppState::new().unwrap();
    let opened = reopened.execute(Command::OpenProject { path });
    assert!(opened.success, "{:?}", opened.error);
    let warnings = not_connected(&reopened);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(
        warnings[0].is_resolved,
        "the Ignore survives save and reopen"
    );
}

/// A distance past the measurement bound (a unit or typing mistake in the
/// file: a thousand kilometres and more) costs only its line, in words, as
/// any other refused line does (#814): it never refuses the whole file.
#[test]
fn a_line_with_a_distance_past_the_bound_costs_only_itself() {
    let state = new_state();
    let mut deep = line(2, "Deep", 3.0, ImportPlacement::Origin);
    deep.shots[1].depth_out = -1_500_000.0;
    let mut wide = line(3, "Wide", 3.0, ImportPlacement::Origin);
    wide.shots[0].left = Some(2_500_000.0);
    let result = import(
        &state,
        vec![
            line(0, "Good", 5.0, ImportPlacement::Origin),
            line(1, "Long", 2_000_000.0, ImportPlacement::Origin),
            deep,
            wide,
            // A negative length past the bound is refused, not tied (#818).
            line(4, "Backwards", -2_000_000.0, ImportPlacement::Origin),
            line(5, "Also good", 3.0, ImportPlacement::Origin),
        ],
        Vec::new(),
    );
    assert!(result.success, "{:?}", result.error);
    assert_eq!(names(&project(&state)), ["Good", "Also good"]);
    assert_eq!(
        problems(&result),
        [
            "Line \"Long\" was not imported: A shot's length of 2000000 m is beyond the \
             1000000 m a survey measurement may be",
            "Line \"Deep\" was not imported: A shot's depth out of -1500000 m is beyond the \
             1000000 m a survey measurement may be",
            "Line \"Wide\" was not imported: A shot's left of 2500000 m is beyond the \
             1000000 m a survey measurement may be",
            "Line \"Backwards\" was not imported: A shot's length of -2000000 m is beyond \
             the 1000000 m a survey measurement may be",
        ]
    );
}

/// Import-time updates to existing shots (overlap interpolation) must enforce
/// the same strictly-positive length constraint as `UpdateShot`: zero, `-0.0`,
/// negative within `MAX_MEASUREMENT_M`, and negative past `-MAX_MEASUREMENT_M`
/// are all rejected cleanly (even when `lines` is empty), preserving the
/// original shot and adding no lines. A positive update still succeeds.
#[test]
fn existing_shot_updates_reject_zero_and_negative_lengths_and_preserve_old_shot() {
    let state = new_state();
    let seed = import(
        &state,
        vec![line(0, "Existing", 12.5, ImportPlacement::Origin)],
        Vec::new(),
    );
    assert!(seed.success, "{:?}", seed.error);
    let existing_line = line_named(&project(&state), "Existing");
    let shot_id = project(&state).line(existing_line).unwrap().shots[1].id;

    // Even when `lines` is empty, an invalid existing-shot update must fail
    // rather than silently returning an empty-import success.
    let empty_lines_bad = state.execute_import_lines(
        Vec::new(),
        Vec::new(),
        None,
        Vec::new(),
        vec![crate::models::ExistingShotUpdate {
            line_id: existing_line,
            shot_id,
            updates: crate::models::ShotUpdates {
                length: Some(0.0),
                ..Default::default()
            },
        }],
        VirtualShotMode::Auto,
    );
    assert!(!empty_lines_bad.success);
    assert!(
        empty_lines_bad
            .error
            .as_deref()
            .unwrap_or("")
            .contains("has zero length"),
        "{:?}",
        empty_lines_bad.error
    );

    for (bad_length, expected_fragment) in [
        (0.0, "has zero length"),
        (-0.0, "has zero length"),
        (-5.0, "has negative length"),
        (-1_000_000.0, "has negative length"),
        (-1_000_010.0, "beyond the 1000000 m"),
    ] {
        let update = crate::models::ExistingShotUpdate {
            line_id: existing_line,
            shot_id,
            updates: crate::models::ShotUpdates {
                length: Some(bad_length),
                ..Default::default()
            },
        };
        for all_or_nothing in [false, true] {
            let res = if all_or_nothing {
                state.execute_import_lines_all_or_nothing(
                    vec![line(0, "NewLine", 5.0, ImportPlacement::Origin)],
                    None,
                    Vec::new(),
                    vec![update.clone()],
                    VirtualShotMode::Auto,
                )
            } else {
                state.execute_import_lines(
                    vec![line(0, "NewLine", 5.0, ImportPlacement::Origin)],
                    Vec::new(),
                    None,
                    Vec::new(),
                    vec![update.clone()],
                    VirtualShotMode::Auto,
                )
            };
            assert!(
                !res.success,
                "length {bad_length} (all_or_nothing={all_or_nothing}) must be refused"
            );
            let err = res.error.as_deref().unwrap_or("");
            assert!(
                err.contains(expected_fragment),
                "length {bad_length}: expected '{expected_fragment}' in '{err}'"
            );
            let p = project(&state);
            assert_eq!(names(&p), ["Existing"], "no new line may be created");
            let current = p.line(existing_line).unwrap().shots[1].length;
            assert!(
                (current - 12.5).abs() < 1e-12,
                "old shot length must be preserved, got {current}"
            );
        }
    }

    // Positive update still lands cleanly.
    let ok = state.execute_import_lines_all_or_nothing(
        vec![line(0, "Accepted", 5.0, ImportPlacement::Origin)],
        None,
        Vec::new(),
        vec![crate::models::ExistingShotUpdate {
            line_id: existing_line,
            shot_id,
            updates: crate::models::ShotUpdates {
                length: Some(15.0),
                ..Default::default()
            },
        }],
        VirtualShotMode::Auto,
    );
    assert!(ok.success, "{:?}", ok.error);
    let p = project(&state);
    assert_eq!(names(&p), ["Existing", "Accepted"]);
    assert!((p.line(existing_line).unwrap().shots[1].length - 15.0).abs() < 1e-12);
}

/// `ImportLineConfig::landed_warnings` is skipped by serde so IPC JSON callers
/// cannot spoof receipt warnings over the wire.
#[test]
fn import_line_config_ignores_landed_warnings_from_json() {
    let raw = serde_json::json!({
        "line_index": 0,
        "name": "WireLine",
        "surveyor": null,
        "date": null,
        "color": "#ff0000",
        "direction": null,
        "quality": 1.0,
        "shots": [],
        "placement": { "type": "origin" },
        "station_comments": [],
        "station_names": [],
        "reverse": false,
        "landed_warnings": ["spoofed warning"]
    });
    let cfg: ImportLineConfig = serde_json::from_value(raw).unwrap();
    assert!(
        cfg.landed_warnings.is_empty(),
        "serde must ignore landed_warnings on deserialization: {:?}",
        cfg.landed_warnings
    );
}

/// Compass import receipt: importing a valid one-shot line, two refused lines
/// (`Refused` with `B -> C` at `-1,000,010 m` and `RefusedWithTie` with an
/// eligible tie plus an out-of-bounds shot), and an accepted disconnected line
/// at the `-1,000,000 m` exact boundary (`AcceptedBoundaryTie`) must exclude
/// both refused lines, report exactly 1 coincident tie (only from
/// `AcceptedBoundaryTie`), emit `placed at origin` for `AcceptedBoundaryTie`,
/// and never claim refused shots were tied or placed at origin.
#[test]
fn compass_import_receipt_never_credits_ties_for_refused_lines() {
    use crate::parsers::compass::{
        convert_compass_to_import_configs, parse_compass, CompassImportOptions,
    };

    let dat = "Test Cave\r\n\
               SURVEY NAME: Valid\r\n\
               SURVEY DATE: 7 10 2024\r\n\
               SURVEY TEAM:\r\n\
               Tester\r\n\
               DECLINATION: 0.00  FORMAT: DMMMLUDRLADN  CORRECTIONS: 0.00 0.00 0.00\r\n\
               \r\n\
               FROM TO LENGTH BEARING INC LEFT UP DOWN RIGHT FLAGS COMMENTS\r\n\
               \r\n\
               A1 A2 10.00 90.00 0.00 1.00 1.00 1.00 1.00\r\n\
               \x0c\r\n\
               Test Cave\r\n\
               SURVEY NAME: Refused\r\n\
               SURVEY DATE: 7 10 2024\r\n\
               SURVEY TEAM:\r\n\
               Tester\r\n\
               DECLINATION: 0.00  FORMAT: DMMMLUDRLADN  CORRECTIONS: 0.00 0.00 0.00\r\n\
               \r\n\
               FROM TO LENGTH BEARING INC LEFT UP DOWN RIGHT FLAGS COMMENTS\r\n\
               \r\n\
               B C -1000010.00 90.00 0.00 1.00 1.00 1.00 1.00\r\n\
               \x0c\r\n\
               Test Cave\r\n\
               SURVEY NAME: RefusedWithTie\r\n\
               SURVEY DATE: 7 10 2024\r\n\
               SURVEY TEAM:\r\n\
               Tester\r\n\
               DECLINATION: 0.00  FORMAT: DMMMLUDRLADN  CORRECTIONS: 0.00 0.00 0.00\r\n\
               \r\n\
               FROM TO LENGTH BEARING INC LEFT UP DOWN RIGHT FLAGS COMMENTS\r\n\
               \r\n\
               D1 D2 -4.00 90.00 0.00 1.00 1.00 1.00 1.00\r\n\
               D2 D3 -1000010.00 90.00 0.00 1.00 1.00 1.00 1.00\r\n\
               \x0c\r\n\
               Test Cave\r\n\
               SURVEY NAME: AcceptedBoundaryTie\r\n\
               SURVEY DATE: 7 10 2024\r\n\
               SURVEY TEAM:\r\n\
               Tester\r\n\
               DECLINATION: 0.00  FORMAT: DMMMLUDRLADN  CORRECTIONS: 0.00 0.00 0.00\r\n\
               \r\n\
               FROM TO LENGTH BEARING INC LEFT UP DOWN RIGHT FLAGS COMMENTS\r\n\
               \r\n\
               E1 E2 -1000000.00 90.00 0.00 1.00 1.00 1.00 1.00\r\n\
               \x0c\r\n";

    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("compass_ties.dat");
    std::fs::write(&path, dat).unwrap();

    let parsed = parse_compass(&path).unwrap();
    let (configs, closures, converter_warnings) =
        convert_compass_to_import_configs(&parsed, &CompassImportOptions::default()).unwrap();

    let state = new_state();
    let mut result = state.execute_import_lines(
        configs,
        closures,
        None,
        Vec::new(),
        Vec::new(),
        VirtualShotMode::Auto,
    );
    assert!(result.success, "{:?}", result.error);
    crate::core::command::decorate_receipt(
        &mut result,
        "Compass",
        &path,
        4,
        None,
        converter_warnings,
    );

    let p = project(&state);
    assert_eq!(names(&p), ["Valid", "AcceptedBoundaryTie"]);
    let r = receipt(&result);
    assert_eq!(r.lines_imported, 2);
    let line_problems = r.line_problems.as_deref().unwrap_or(&[]);
    assert_eq!(line_problems.len(), 2, "{line_problems:?}");
    assert!(
        line_problems
            .iter()
            .any(|w| w.contains("Refused\"") && w.contains("-1000010")),
        "{line_problems:?}"
    );
    assert!(
        line_problems.iter().any(|w| w.contains("RefusedWithTie")),
        "{line_problems:?}"
    );
    // Exactly 1 tie counted (E1 -> E2 at -1,000,000 m), never B -> C or D1 -> D2.
    assert!(
        r.warnings
            .iter()
            .any(|w| w.starts_with("1 shot with no length was given a negligible")),
        "{:?}",
        r.warnings
    );
    assert!(
        r.warnings
            .iter()
            .any(|w| w == "Shot E1 -> E2: no usable length, imported as a 1 mm tie."),
        "{:?}",
        r.warnings
    );
    assert!(
        r.warnings
            .iter()
            .any(|w| w.contains("AcceptedBoundaryTie") && w.contains("placed at origin")),
        "accepted disconnected line must still report its placed-at-origin warning: {:?}",
        r.warnings
    );
    assert!(
        !r.warnings.iter().any(|w| w.contains("B -> C")),
        "refused out-of-bounds shot must never be reported as a 1 mm tie: {:?}",
        r.warnings
    );
    assert!(
        !r.warnings.iter().any(|w| w.contains("D1 -> D2")),
        "tie on a line refused for another shot must never be reported: {:?}",
        r.warnings
    );
    assert!(
        !r.warnings.iter().any(|w| w.contains("Refused")),
        "refused lines must never claim on the receipt that they were placed at origin: {:?}",
        r.warnings
    );
}

/// Walls defers tie conversion and counting to `import_funnel`, and attaches
/// per-line placement and missing-azimuth warnings to `landed_warnings`:
/// out-of-bounds negative lengths (with or without bearing) refuse their line
/// without tie/azimuth/origin credit, while accepted anchored/unanchored lines
/// still receive their expected tie and placed-at-origin receipt notes.
#[test]
fn walls_import_receipt_counts_only_ties_on_accepted_lines() {
    use crate::parsers::walls::{convert_walls_to_import_configs, parse_walls, WallsImportOptions};

    let dir = tempfile::TempDir::new().unwrap();
    let wpj = dir.path().join("walls_ties.wpj");
    std::fs::write(
        &wpj,
        ".BOOK Ties\n\
         .NAME Ties\n\
         .REF 2258942.000 467427.000 16 0.0 30 6 20 25 42.950 87 18 44.073 19 \"WGS 1984\"\n\
         .SURVEY GoodTie\n\
         .NAME good.srv\n\
         .STATUS 8\n\
         .SURVEY UnanchoredGood\n\
         .NAME unanchored.srv\n\
         .STATUS 8\n\
         .SURVEY RefusedNeg\n\
         .NAME refused_neg.srv\n\
         .STATUS 8\n\
         .SURVEY RefusedNoBearing\n\
         .NAME refused_nobearing.srv\n\
         .STATUS 8\n\
         .SURVEY RefusedDive\n\
         .NAME refused_dive.srv\n\
         .STATUS 8\n\
         .SURVEY RefusedMixed\n\
         .NAME refused_mixed.srv\n\
         .STATUS 8\n\
         .ENDBOOK\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("good.srv"),
        "#UNITS meters order=DAV\n#FIX A1 467427 2258942 0\nA1 A2 0 90 0\nA2 A3 10 90 0\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("unanchored.srv"),
        "#UNITS meters order=DAV\nU1 U2 8 90 0\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("refused_neg.srv"),
        "#UNITS meters order=DAV\nB1 B2 -1000010 90 0\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("refused_nobearing.srv"),
        "#UNITS meters order=DAV\nN1 N2 -1000010 -- --\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("refused_dive.srv"),
        "#UNITS meters ORDER=DA Tape=SS\nD1 D2 -1000010 90 5 --\nD2 D3 -1000010 90 5 10\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("refused_mixed.srv"),
        "#UNITS meters order=DAV\nC1 C2 0 90 0\nC2 C3 1000010 90 0\n",
    )
    .unwrap();

    let parsed = parse_walls(&wpj).unwrap();
    let (configs, closures, converter_warnings) =
        convert_walls_to_import_configs(&parsed, &WallsImportOptions::default()).unwrap();

    let state = new_state();
    let mut result = state.execute_import_lines(
        configs,
        closures,
        None,
        Vec::new(),
        Vec::new(),
        VirtualShotMode::Auto,
    );
    assert!(result.success, "{:?}", result.error);
    crate::core::command::decorate_receipt(&mut result, "Walls", &wpj, 6, None, converter_warnings);

    let p = project(&state);
    assert_eq!(names(&p), ["GoodTie", "UnanchoredGood"]);
    assert!(
        (p.lines()[0].shots[0].length - crate::parsers::geo::COINCIDENT_TIE_EPSILON_M).abs()
            < 1e-12
    );
    let r = receipt(&result);
    let line_problems = r.line_problems.as_deref().unwrap_or(&[]);
    assert_eq!(line_problems.len(), 4, "{line_problems:?}");
    assert!(
        line_problems.iter().any(|w| w.contains("RefusedNeg")),
        "{line_problems:?}"
    );
    assert!(
        line_problems.iter().any(|w| w.contains("RefusedNoBearing")),
        "{line_problems:?}"
    );
    assert!(
        line_problems.iter().any(|w| w.contains("RefusedDive")),
        "{line_problems:?}"
    );
    assert!(
        line_problems.iter().any(|w| w.contains("RefusedMixed")),
        "{line_problems:?}"
    );
    assert!(
        r.warnings
            .iter()
            .any(|w| w.starts_with("1 shot with no length was given a negligible")),
        "only GoodTie's 1 tie may be counted: {:?}",
        r.warnings
    );
    assert!(
        r.warnings
            .iter()
            .any(|w| w.contains("UnanchoredGood") && w.contains("placed at origin")),
        "accepted unanchored survey must still report its placed-at-origin warning: {:?}",
        r.warnings
    );
    assert!(
        !r.warnings
            .iter()
            .any(|w| w.contains("Refused")
                || w.contains("N1->N2")
                || w.contains("D1->D2")
                || w.contains("missing a depth reading")
                || w.contains("clamped")),
        "refused Walls lines must never emit placed-at-origin, azimuth, depth, or clamp warnings: {:?}",
        r.warnings
    );
}

/// End-to-end overflow folding: >50 `landed_warnings` across accepted lines
/// (including pre-capped parser tails) plus converter warnings in
/// `decorate_receipt` must produce `MAX_WARNINGS + 1` entries with the exact
/// combined overflow total, while ignoring warnings from refused lines.
#[test]
fn landed_warnings_overflow_folds_exact_total_through_import_and_decorate() {
    let mut accepted_a = line(0, "AcceptedA", 10.0, ImportPlacement::Origin);
    for i in 0..60 {
        ImportReceipt::push_capped_warning(&mut accepted_a.landed_warnings, format!("line-a-{i}"));
    }
    let mut accepted_b = line(1, "AcceptedB", 10.0, ImportPlacement::Origin);
    for i in 0..15 {
        ImportReceipt::push_capped_warning(&mut accepted_b.landed_warnings, format!("line-b-{i}"));
    }
    let mut refused = line(2, "RefusedC", -1_000_010.0, ImportPlacement::Origin);
    for i in 0..40 {
        ImportReceipt::push_capped_warning(&mut refused.landed_warnings, format!("refused-{i}"));
    }

    let state = new_state();
    let mut result = state.execute_import_lines(
        vec![accepted_a, accepted_b, refused],
        Vec::new(),
        None,
        Vec::new(),
        Vec::new(),
        VirtualShotMode::Auto,
    );
    assert!(result.success, "{:?}", result.error);

    // 60 + 15 = 75 landed warnings from accepted lines; RefusedC's 40 are
    // dropped. Prepending 3 converter warnings yields 78 total warnings:
    // 50 kept + "... and 28 more warnings".
    crate::core::command::decorate_receipt(
        &mut result,
        "Test",
        std::path::Path::new("overflow.dat"),
        3,
        None,
        vec![
            "conv-0".to_string(),
            "conv-1".to_string(),
            "conv-2".to_string(),
        ],
    );

    let r = receipt(&result);
    assert_eq!(r.warnings.len(), ImportReceipt::MAX_WARNINGS + 1);
    assert_eq!(r.warnings[0], "conv-0");
    assert_eq!(r.warnings[2], "conv-2");
    assert_eq!(r.warnings[3], "line-a-0");
    assert_eq!(
        r.warnings.last().map(String::as_str),
        Some("... and 28 more warnings")
    );
    assert!(!r.warnings.iter().any(|w| w.contains("refused-")));
}
