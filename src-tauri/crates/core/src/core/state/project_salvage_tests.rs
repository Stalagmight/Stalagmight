//! Salvage (plan 6.6): the recovery dialog's "Attempt Repair" and "Export
//! Salvageable Data" on a version 2 file the load refuses, and the legacy
//! SQLite route they keep.
//!
//! All data is synthetic: projects built in memory, saved by this build, then
//! damaged by editing the canonical text.
#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tempfile::TempDir;

use super::AppState;
use crate::core::events::EventSink;
use crate::core::Command;
use crate::models::survey::{LineMeta, Project, StartAt};
use crate::models::ShotData;
use crate::persistence::plnx::{PlanOwner, PlnxStore};

use crate::persistence::stalx_v2::{self, Extras, Mode, SpeleoDbLink};

fn legacy_owner(created_at: &str) -> PlanOwner {
    PlanOwner {
        project_id: None,
        created_at: created_at.into(),
    }
}

struct NullSink;

impl EventSink for NullSink {
    fn emit(&self, _event: &str, _payload: serde_json::Value) {}

    fn with_app_state(&self, _f: Box<dyn FnOnce(&AppState) + Send>) -> bool {
        false
    }
}

fn state() -> AppState {
    let state = AppState::new().unwrap();
    state.set_event_sink(Arc::new(NullSink));
    state
}

/// Two lines, the second hanging off the first's last station, placed.
fn survey() -> Project {
    let shot = |length: f64| ShotData {
        length,
        azimuth_in: 45.0,
        azimuth_out: 45.0,
        ..ShotData::default()
    };
    let mut p = Project::new("Salvage", None);
    let main = p
        .add_line(
            LineMeta::default(),
            StartAt::New,
            vec![shot(3.0), shot(4.0)],
        )
        .unwrap();
    let end = p.line(main).unwrap().station(2).unwrap();
    p.add_line(LineMeta::default(), StartAt::Station(end), vec![shot(2.0)])
        .unwrap();
    let start = p.line(main).unwrap().start;
    p.set_placement(start, 0.0, 0.0).unwrap();
    p
}

/// The canonical text of [`survey`] with `extras`.
fn text(extras: &Extras) -> String {
    String::from_utf8(stalx_v2::encode(&survey(), extras, Mode::Normal).unwrap()).unwrap()
}

/// `text` without its `member` (from `"<member>":[` to the `],` line end).
fn without(text: &str, member: &str) -> String {
    let at = text.find(&format!("\"{member}\":[")).unwrap();
    let end = at + text[at..].find("],\n").unwrap() + 3;
    format!("{}{}", &text[..at], &text[end..])
}

/// A file whose piece has no anchor (the placement is gone): the load
/// refuses it, salvage places the piece at the origin.
fn damaged(dir: &Path, extras: &Extras) -> PathBuf {
    let path = dir.join("cave.stalx");
    std::fs::write(&path, without(&text(extras), "placements")).unwrap();
    path
}

/// [`damaged`] without extras, for the other tests of the recovery dialog.
pub(super) fn damaged_file(dir: &Path) -> PathBuf {
    damaged(dir, &Extras::default())
}

#[test]
fn the_load_refuses_the_damaged_file_and_points_at_salvage() {
    let dir = TempDir::new().unwrap();
    let path = damaged(dir.path(), &Extras::default());

    let Err(err) = state().do_load_project_full(path) else {
        unreachable!("the load must refuse a survey that breaks an invariant");
    };

    assert_eq!(err.code, "CORRUPT");
    assert!(
        err.message.contains("cannot be opened normally"),
        "{}",
        err.message
    );
}

/// Attempt Repair: the damaged file is kept as `.backup`, the repaired one
/// takes its place, opens, and lists what was repaired.
#[test]
fn attempt_repair_repairs_in_place_behind_a_backup() {
    let dir = TempDir::new().unwrap();
    let path = damaged(dir.path(), &Extras::default());
    let original = std::fs::read(&path).unwrap();

    let result = state().repair_project_file(&path).unwrap();

    assert!(result.success, "{}", result.message);
    let backup = dir.path().join("cave.stalx.backup");
    assert_eq!(Path::new(&result.backup_path), backup);
    assert_eq!(std::fs::read(&backup).unwrap(), original);
    assert!(
        result
            .message
            .starts_with("Repair succeeded: 1 fix(es): placed the piece of station"),
        "{}",
        result.message
    );
    assert!(
        result
            .message
            .ends_with("The damaged original is kept as cave.stalx.backup."),
        "{}",
        result.message
    );
    let opened = state();
    opened.do_load_project_full(path).unwrap();
    let repaired = opened.get_project_state().unwrap();
    assert_eq!(repaired.placements.len(), 1);
    assert_eq!(repaired.lines().len(), 2);
    assert!(
        !opened.can_undo(),
        "the history describes the file before the repair"
    );
}

#[test]
fn repair_keeps_legacy_display_until_the_first_open() {
    let dir = TempDir::new().unwrap();
    let path = damaged_file(dir.path());
    super::stalx_fixtures::set_display(&path, "showGrid", "true");
    let result = state().repair_project_file(&path).unwrap();
    assert!(result.success, "{}", result.message);

    let opened = state();
    opened.set_display_dir_for_tests(dir.path().join("empty-store"));
    assert!(opened.open_project(path).success);
    assert_eq!(
        opened.get_display_setting("showGrid").unwrap().as_deref(),
        Some("true")
    );
}

/// A second repair never overwrites the first backup.
#[test]
fn attempt_repair_numbers_its_backups() {
    let dir = TempDir::new().unwrap();
    let path = damaged(dir.path(), &Extras::default());
    std::fs::write(dir.path().join("cave.stalx.backup"), b"an older backup").unwrap();

    let result = state().repair_project_file(&path).unwrap();

    assert_eq!(
        Path::new(&result.backup_path),
        dir.path().join("cave.stalx.backup.1")
    );
    assert_eq!(
        std::fs::read(dir.path().join("cave.stalx.backup")).unwrap(),
        b"an older backup"
    );
}

/// A SpeleoDB-managed copy keeps its link and is marked as having unpushed
/// edits: it no longer matches the revision it was based on.
#[test]
fn a_repaired_unwound_copy_reopens_as_a_forward_edit() {
    let dir = TempDir::new().unwrap();
    let mut extras = Extras {
        speleodb: Some(SpeleoDbLink {
            undo_mode_raw: None,
            endpoint: "https://sdb.example".to_string(),
            project_id: "11111111-2222-3333-4444-555555555555".to_string(),
            project_name: "Remote".to_string(),
            undo_mode: None,
        }),
        ..Extras::default()
    };
    extras.local.speleodb.unwound_from = Some("previous-tip".into());
    extras.local.speleodb.unpushed_edits = true;
    let path = damaged(dir.path(), &extras);
    let probe = stalx_v2::probe_path(&path).unwrap();
    assert_eq!(
        probe.local.unwrap().speleodb.unwound_from.as_deref(),
        Some("previous-tip")
    );

    assert!(state().repair_project_file(&path).unwrap().success);

    let decoded = stalx_v2::decode(
        &std::fs::read(&path).unwrap(),
        &stalx_v2::DecodeOptions::default(),
    )
    .unwrap();
    assert_eq!(decoded.extras.speleodb, extras.speleodb);
    assert!(decoded.extras.local.speleodb.unpushed_edits);
    assert_eq!(decoded.extras.local.speleodb.unwound_from, None);
    let reopened = state();
    let opened = reopened.read_project_file(&path).unwrap();
    reopened
        .commit_opened(opened, super::project_load::IfChanged::ReadAgain)
        .unwrap();
    assert_eq!(reopened.speleodb_unwound_from(), None);
    assert!(reopened.speleodb_open_link().unwrap().has_unpushed_edits);
}

/// A file salvage cannot rebuild (torn: it does not parse) is reported as
/// not repaired, and nothing is written.
#[test]
fn a_file_that_cannot_be_rebuilt_is_left_as_it_is() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("cave.stalx");
    let full = text(&Extras::default());
    std::fs::write(&path, &full[..full.len() / 2]).unwrap();
    let before = std::fs::read(&path).unwrap();

    let result = state().repair_project_file(&path).unwrap();

    assert!(!result.success);
    assert!(result.backup_path.is_empty());
    assert!(
        result
            .message
            .starts_with("Repair could not rebuild the project ("),
        "{}",
        result.message
    );
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert!(!dir.path().join("cave.stalx.backup").exists());
}

/// A file that opens normally needs nothing: no backup, no write.
#[test]
fn a_sound_file_needs_no_repair() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("cave.stalx");
    std::fs::write(&path, text(&Extras::default())).unwrap();
    let before = std::fs::read(&path).unwrap();

    let result = state().repair_project_file(&path).unwrap();

    assert!(result.success);
    assert_eq!(
        result.message,
        "The project opens normally: nothing needed repairing."
    );
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert!(!dir.path().join("cave.stalx.backup").exists());
}

/// Never the open project, and never a file a newer Stalagmight wrote (#649).
#[test]
fn the_open_project_and_newer_files_are_refused() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("cave.stalx");
    std::fs::write(&path, text(&Extras::default())).unwrap();
    let state = state();
    state.do_load_project_full(path.clone()).unwrap();
    let err = state.repair_project_file(&path).unwrap_err();
    assert_eq!(
        err,
        "Not repaired: cave.stalx is open in Stalagmight. Close it, then repair."
    );

    let newer = dir.path().join("newer.stalx");
    let content = without(&text(&Extras::default()), "placements").replacen(
        "\"version\":2,",
        "\"version\":3,",
        1,
    );
    std::fs::write(&newer, &content).unwrap();
    let err = AppState::new()
        .unwrap()
        .repair_project_file(&newer)
        .unwrap_err();
    assert!(
        err.starts_with("Repair failed: \"newer.stalx\" was saved by a newer version"),
        "{err}"
    );
    assert_eq!(std::fs::read_to_string(&newer).unwrap(), content);
}

/// A 0.6.0 file that opens needs no repair: Attempt Repair writes nothing
/// and says so (0.6.0's REINDEX and VACUUM would only rewrite a healthy
/// original; review finding D-migration-upgrade-9).
#[test]
fn a_legacy_file_that_opens_is_not_repaired() {
    crate::app_dirs::init_for_test();
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("legacy.stalx");
    super::stalx_fixtures::legacy_linked_project(&path, None);
    let before = std::fs::read(&path).unwrap();

    let result = state().repair_project_file(&path).unwrap();

    assert!(result.success, "{}", result.message);
    assert!(
        result.message.starts_with("Nothing to repair"),
        "{}",
        result.message
    );
    assert_eq!(result.backup_path, "");
    assert_eq!(std::fs::read(&path).unwrap(), before, "nothing written");
    assert_eq!(
        std::fs::read_dir(dir.path()).unwrap().count(),
        1,
        "no backup"
    );
}

/// A 0.6.0 file the open refuses for a merge naming lines that do not exist:
/// REINDEX and VACUUM leave that as it is, so the repair does not say it
/// succeeded, and the file is not replaced by a copy that opens no better. The
/// salvage leaves the merge out and saves the rest.
/// Injection: report success on the integrity check alone and this reads
/// "Repair succeeded".
#[test]
fn a_repair_that_does_not_help_changes_nothing() {
    crate::app_dirs::init_for_test();
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("legacy.stalx");
    super::stalx_fixtures::legacy_linked_project(&path, None);
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(
        "PRAGMA foreign_keys = OFF;
         INSERT INTO station_merges (station_a_section, station_a_index, \
         station_b_section, station_b_index, merged_at) \
         VALUES (9998, 0, 9999, 0, '2023-11-14T22:13:20+00:00');",
    )
    .unwrap();
    drop(conn);
    let before = std::fs::read(&path).unwrap();
    assert!(
        !state().open_project(path.clone()).success,
        "the open refuses it"
    );

    let result = state().repair_project_file(&path).unwrap();

    assert!(!result.success, "{}", result.message);
    assert!(
        result
            .message
            .contains("the project still cannot be opened"),
        "{}",
        result.message
    );
    assert_eq!(result.backup_path, "");
    assert_eq!(std::fs::read(&path).unwrap(), before, "nothing written");
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);

    let salvaged = AppState::salvage_project_file(&path).unwrap();
    assert!(salvaged.full_project_json.is_some());
    assert_eq!(
        salvaged.errors,
        ["Left out because the line they belong to could not be read: station merges (1)."]
    );
}

/// A file this build cannot convert is not damaged: no repair runs, and the
/// message says what it needs. A damaged one is repaired.
#[test]
fn a_conversion_refusal_is_never_repaired() {
    use crate::persistence::migrate::{LegacyError, MigrateError};
    let refused =
        super::project_salvage::legacy_without_repair(Err(&MigrateError::StationIdsExhausted))
            .expect("no repair");
    assert!(!refused.success);
    assert!(
        refused
            .message
            .starts_with("Not repaired: the file is not damaged."),
        "{}",
        refused.message
    );
    assert!(
        refused.message.contains("no station id is left"),
        "{}",
        refused.message
    );
    assert!(
        super::project_salvage::legacy_without_repair(Err(&MigrateError::Legacy(
            LegacyError::Corrupt("damaged".to_owned())
        )))
        .is_none()
    );
}

/// A migration refusal of a file 0.6.0 opened is "this file needs ...", with
/// the reason, never `CORRUPT` (which opens the recovery dialog and its
/// repair); real damage stays `CORRUPT` (review findings
/// D-migration-upgrade-9, J-docs-tests-truth-6). Injection: map every
/// migration error but the three typed ones to `LoadError::corrupt`, as
/// before.
#[test]
fn a_conversion_refusal_opens_as_cannot_convert_never_corrupt() {
    use crate::models::LineId;
    use crate::persistence::migrate::{LegacyError, MigrateError};
    let path = Path::new("/surveys/cave.stalx");
    for refusal in [
        MigrateError::StationIdsExhausted,
        MigrateError::DuplicateLineId(7),
        MigrateError::LineIdOutOfRange(LineId::MAX),
        MigrateError::Invalid(Vec::new()),
        MigrateError::Legacy(LegacyError::TooLarge { max: 1 << 30 }),
    ] {
        let error = super::project_load::migrate_error(path, &refusal);
        assert_eq!(error.code, "CANNOT_CONVERT", "{refusal}");
        assert!(
            error.message.starts_with("This file needs converting"),
            "{}",
            error.message
        );
        assert!(!error.message.contains("corrupt"), "{}", error.message);
        assert_eq!(error.details.as_deref(), Some("/surveys/cave.stalx"));
    }
    let too_large = super::project_load::migrate_error(
        path,
        &MigrateError::Legacy(LegacyError::TooLarge { max: 1 << 30 }),
    );
    assert!(
        too_large
            .message
            .contains("larger than the 1024 MiB this version reads"),
        "{}",
        too_large.message
    );
    let damaged = super::project_load::migrate_error(
        path,
        &MigrateError::Legacy(LegacyError::Corrupt("damaged".to_owned())),
    );
    assert_eq!(damaged.code, "CORRUPT");
}

#[test]
fn open_rename_repair_and_export_explain_the_same_invalid_version() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("invalid.stalx");
    let text = br#"{"format":"stalx","version":2.0,"end":true}"#;
    std::fs::write(&path, text).unwrap();
    let state = state();
    let open = state
        .do_load_project_full(path.clone())
        .err()
        .unwrap()
        .message;
    assert_eq!(open, "format version 2.0 is not one Stalagmight ever wrote");
    let rename = state.set_project_name_for_path(path.clone(), "Renamed".into());
    assert_eq!(
        rename.error.unwrap(),
        format!("Failed to open project: {open}")
    );
    assert_eq!(
        state.repair_project_file(&path).unwrap_err(),
        format!("Repair failed: {open}")
    );
    assert_eq!(
        AppState::salvage_project_file(&path).unwrap_err(),
        format!("Salvage failed: {open}")
    );
    assert_eq!(std::fs::read(path).unwrap(), text);
}

#[test]
fn something_that_is_no_project_is_refused() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("notes.stalx");
    std::fs::write(&path, b"shopping list").unwrap();

    let err = state().repair_project_file(&path).unwrap_err();

    assert_eq!(err, "Repair failed: this is not a Stalagmight project file");
}

/// Export Salvageable Data: the repaired project as canonical version 2 JSON
/// (it opens once renamed to `.stalx`), counts, the repairs as warnings,
/// nothing written.
#[test]
fn salvage_returns_the_repaired_project_and_writes_nothing() {
    let dir = TempDir::new().unwrap();
    let path = damaged(dir.path(), &Extras::default());
    let before = std::fs::read(&path).unwrap();

    let salvaged = AppState::salvage_project_file(&path).unwrap();

    assert_eq!(salvaged.project_name.as_deref(), Some("Salvage"));
    assert_eq!(
        (
            salvaged.line_count,
            salvaged.shot_count,
            salvaged.merge_count
        ),
        (2, 3, 1),
        "one junction"
    );
    let lines: serde_json::Value = serde_json::from_str(&salvaged.lines_json.unwrap()).unwrap();
    assert_eq!(lines.as_array().unwrap().len(), 2);
    let copy = dir.path().join("salvaged.stalx");
    std::fs::write(&copy, salvaged.full_project_json.unwrap()).unwrap();
    let opened = state();
    opened.do_load_project_full(copy).unwrap();
    assert_eq!(opened.get_project_state().unwrap().lines().len(), 2);
    assert_eq!(salvaged.errors.len(), 1, "{:?}", salvaged.errors);
    assert!(salvaged.errors[0].starts_with("Repaired: placed the piece"));
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

/// When nothing can be rebuilt, the header still names the project and its
/// counts, and the reason is a warning.
#[test]
fn salvage_of_a_torn_file_reports_what_the_header_says() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("cave.stalx");
    let full = text(&Extras::default());
    let cut = full.find("\"stations\":[").unwrap() + 20;
    std::fs::write(&path, &full[..cut]).unwrap();

    let salvaged = AppState::salvage_project_file(&path).unwrap();

    assert_eq!(salvaged.project_name.as_deref(), Some("Salvage"));
    assert_eq!((salvaged.line_count, salvaged.shot_count), (2, 3));
    assert!(salvaged.full_project_json.is_none());
    assert!(
        salvaged.errors[0].starts_with("The project could not be rebuilt: "),
        "{:?}",
        salvaged.errors
    );
}

/// Pre-PR review finding 4: Export Salvageable Data read the whole file
/// before any size check (Attempt Repair already refused a file over the
/// cap). A sparse file one byte over it is refused before it is read.
/// Injection: `std::fs::read` again reads it whole and then refuses it as
/// "not a Stalagmight project file", a different message. Unix only: the
/// file is sparse there, and NTFS may allocate its whole length.
#[cfg(unix)]
#[test]
fn salvage_refuses_a_file_over_the_size_cap_without_reading_it() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("huge.stalx");
    std::fs::File::create(&path)
        .unwrap()
        .set_len(stalx_v2::MAX_PROJECT_FILE_BYTES + 1)
        .unwrap();
    let err = AppState::salvage_project_file(&path).unwrap_err();
    assert!(
        err.starts_with("Salvage failed:") && err.contains("larger than"),
        "{err}"
    );
}

#[test]
fn export_lists_a_bounded_sample_of_repairs_and_counts_the_rest() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("many.stalx");
    let duplicates = r#"[0,"duplicate"],"#.repeat(40);
    let broken = text(&Extras::default()).replacen(
        r#""stations":["#,
        &format!(r#""stations":[{duplicates}"#),
        1,
    );
    std::fs::write(&path, broken).unwrap();
    let data = AppState::salvage_project_file(&path).unwrap();
    assert!(data.full_project_json.is_some());
    assert_eq!(data.errors.len(), 6);
    assert_eq!(data.errors[5], "and 35 more repairs");
}

#[test]
fn export_bounds_display_metadata_and_line_list_but_keeps_the_whole_project() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("export.stalx");
    let mut project = survey();
    let label = format!("Cave\n\u{202e}{}", "水".repeat(500));
    project.name.clone_from(&label);
    project.location = Some(label.clone());
    project.lines_mut()[0].name = Some("x".repeat(16 * 1024 * 1024));
    let bytes = stalx_v2::encode(&project, &Extras::default(), Mode::Normal).unwrap();
    std::fs::write(&path, &bytes).unwrap();
    let data = AppState::salvage_project_file(&path).unwrap();
    let expected = crate::core::loading::clamp_quoted_error(&label);
    assert_eq!(data.project_name.as_ref(), Some(&expected));
    assert_eq!(data.project_location.as_ref(), Some(&expected));
    let list = data.lines_json.unwrap();
    assert!(list.len() <= 16 * 1024 * 1024);
    assert_eq!(
        serde_json::from_str::<Vec<serde_json::Value>>(&list)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(data.line_count, 2);
    assert!(data.full_project_json.unwrap().len() > 16 * 1024 * 1024);
    assert!(data.errors.iter().any(|e| e.contains("too large")));

    let text = std::str::from_utf8(&bytes).unwrap();
    let header = &text[..text.find("\"stations\":[").unwrap() + 15];
    std::fs::write(&path, header).unwrap();
    let torn = AppState::salvage_project_file(&path).unwrap();
    assert_eq!(torn.project_name.as_ref(), Some(&expected));
    assert_eq!(torn.project_location.as_ref(), Some(&expected));
    for refused in [
        header.replace(r#""version":2"#, r#""version":3"#),
        header.replace(r#""length":"m""#, r#""length":"ft""#),
    ] {
        std::fs::write(&path, refused).unwrap();
        let data = AppState::salvage_project_file(&path).unwrap();
        assert!(data.project_name.is_none() && data.project_location.is_none());
        assert_eq!(data.line_count, 0);
    }
}

fn damaged_with_records(records: &str) -> (Project, String) {
    let mut original = survey();
    original.id = Some("old-id".to_owned());
    let bytes = stalx_v2::encode(&original, &Extras::default(), Mode::Normal).unwrap();
    let (header, _) = std::str::from_utf8(&bytes)
        .unwrap()
        .split_once(r#""counters":"#)
        .unwrap();
    (original, format!(r#"{header}{records},"end":true}}"#))
}

fn recycled_survey() -> (Project, String) {
    damaged_with_records(
        r##""counters":{"line":42949,"station":2147483648},
        "stations":[[2147483648,"New"]],"lines":[{"id":42949,"start":2147483648,"color":"#000"}],
        "placements":[{"station":2147483648,"x":1,"y":1}]"##,
    )
}

const PIN: &str = r#"{"origin":{"line_id":0,"station":0}}"#;

fn save_pin(path: &Path, owner: &str, pin: &str) -> i64 {
    let store = PlnxStore::open(&path.with_extension("plnx")).unwrap();
    store.ensure_identity(owner, "Salvage").unwrap();
    store.insert("Old pin", "now", 2, pin).unwrap().id
}

pub(super) fn recycled_with_plans(path: &Path) -> Project {
    let (original, damaged) = recycled_survey();
    std::fs::write(path, damaged).unwrap();
    save_pin(path, &original.created_at.to_rfc3339(), PIN);
    original
}

#[test]
fn duplicate_shot_ids_isolate_terminal_pins_and_drop_ambiguous_ignores() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("pins.stalx");
    let (original, damaged) = damaged_with_records(
        r##""stations":[[0,"J"],[1,"A"],[2,"B"]],
        "lines":[{"id":1,"start":0,"color":"#000"},["shared",1,5,0,0,0,0],
                 {"id":2,"start":0,"color":"#000"},["shared",2,5,0,0,0,0]],
        "placements":[{"station":0,"x":0,"y":0}],
        "ignored_warnings":[{"shot":"shared","code":"short","at":"2026-01-01T00:00:00Z"}]"##,
    );
    std::fs::write(&path, &damaged).unwrap();
    let pin = r#"{"origin":{"line_id":2,"a":"shared","after_a":true}}"#;
    let id = save_pin(&path, &original.created_at.to_rfc3339(), pin);
    let (_, report) = stalx_v2::decode_salvage(damaged.as_bytes());
    assert!(report.recycled_ids);
    assert!(report.extras.unwrap().ignored_warnings.is_empty());
    let loss = "dropped 1 ignored warning for duplicate shot IDs";
    let export = AppState::salvage_project_file(&path).unwrap();
    assert!(export.errors.iter().any(|message| message.contains(loss)));

    let state = state();
    let result = state.repair_project_file(&path).unwrap();
    assert!(result.success, "{}", result.message);
    assert!(result.message.contains(loss), "{}", result.message);
    let backup = dir.path().join("pins.plnx.backup");
    assert!(!path.with_extension("plnx").exists());
    assert_eq!(
        PlnxStore::open(&backup)
            .unwrap()
            .get(id)
            .unwrap()
            .unwrap()
            .snapshot_json,
        pin
    );
    let fixed = stalx_v2::decode(
        &std::fs::read(&path).unwrap(),
        &stalx_v2::DecodeOptions::default(),
    )
    .unwrap();
    assert_ne!(fixed.project.created_at, original.created_at);
    assert_eq!(fixed.project.line(1).unwrap().shots[0].uuid, "shared");
    assert_ne!(fixed.project.line(2).unwrap().shots[0].uuid, "shared");
    assert!(fixed.extras.ignored_warnings.is_empty());
    state.do_load_project_full(path).unwrap();
    assert!(state.list_dive_plans().unwrap().is_empty());
}

#[test]
fn discarded_references_above_inferred_counters_cannot_rebind_pins_on_the_next_edit() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("pins.stalx");
    let (original, damaged) = damaged_with_records(
        r##""stations":[[0,"A"]],"lines":[{"id":0,"start":0,"color":"#000"}],
        "placements":[{"station":0,"x":1,"y":1}],
        "datums":[{"station":1,"via":1,"lat":1,"lon":2}]"##,
    );
    std::fs::write(&path, damaged).unwrap();
    let id = save_pin(
        &path,
        &original.created_at.to_rfc3339(),
        r#"{"origin":{"line_id":1,"station":1}}"#,
    );
    let state = state();
    assert!(state.repair_project_file(&path).unwrap().success);
    state.do_load_project_full(path.clone()).unwrap();
    let result = state.execute(Command::CreateLine {
        name: Some("New".into()),
        surveyor: None,
        date: None,
        color: "#111111".into(),
        direction: None,
        shots: Vec::new(),
        cave_section_id: None,
        placement: None,
    });
    assert!(result.success, "{:?}", result.error);
    assert_eq!(state.get_project_state().unwrap().line(1).unwrap().start, 1);
    assert!(state.list_dive_plans().unwrap().is_empty());
    std::fs::copy(
        dir.path().join("pins.plnx.backup"),
        path.with_extension("plnx"),
    )
    .unwrap();
    assert!(state
        .load_dive_plan(id)
        .unwrap_err()
        .contains("different project"));
}

#[test]
fn repair_resets_embedded_and_path_based_views_only_for_the_new_identity() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("pins.stalx");
    let (original, damaged) = recycled_survey();
    let damaged = damaged.replace(
        r#""counters":"#,
        r#""local":{"display":{"showGrid":true}},"counters":"#,
    );
    std::fs::write(&path, damaged).unwrap();
    let state = state();
    state.set_display_dir_for_tests(dir.path().join("store"));
    let path_only = super::display_store::DisplayKeys::for_project(None, Some(&path));
    let old_id = super::display_store::DisplayKeys::for_project(original.id.as_deref(), None);
    let settings = std::collections::BTreeMap::from([("showGrid".into(), "true".into())]);
    state.display_store.save(&path_only, &settings).unwrap();
    state.display_store.save(&old_id, &settings).unwrap();
    let assert_reset = |bytes: &[u8]| {
        let doc: serde_json::Value = serde_json::from_slice(bytes).unwrap();
        assert!(doc.pointer("/local/display").is_none());
    };
    let export = AppState::salvage_project_file(&path).unwrap();
    assert_reset(export.full_project_json.unwrap().as_bytes());
    assert_eq!(state.display_store.load(&path_only), Some(settings.clone()));
    assert!(state.repair_project_file(&path).unwrap().success);
    assert_reset(&std::fs::read(&path).unwrap());
    assert_eq!(state.display_store.load(&old_id), Some(settings));
    assert!(state.display_store.load(&path_only).is_none());
    state.do_load_project_full(path).unwrap();
    assert!(state.get_display_setting("showGrid").unwrap().is_none());
}

#[test]
fn restoring_the_pre_damage_survey_recovers_its_matching_plans_without_overwriting_files() {
    for blocker in [None, Some("cave.plnx"), Some("cave.plnx-wal")] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("cave.stalx");
        let plans = path.with_extension("plnx");
        let original = recycled_with_plans(&path);
        let backup = dir.path().join("cave.stalx.backup");
        let bytes = stalx_v2::encode(&original, &Extras::default(), Mode::Normal).unwrap();
        std::fs::write(&backup, &bytes).unwrap();
        let saved = dir.path().join("cave.plnx.backup");
        let state = state();
        assert!(state.repair_project_file(&path).unwrap().success);
        assert!(saved.exists() && !plans.exists());
        let before = std::fs::read(&saved).unwrap();
        // A later numbered backup for a different survey must not be selected.
        save_pin(&path, "other survey", PIN);
        let foreign = PlnxStore::move_owned_to_backup(&plans, &legacy_owner("other survey"))
            .unwrap()
            .unwrap();
        let keep = if blocker == Some("cave.plnx") {
            std::fs::read(foreign).unwrap()
        } else {
            b"keep".to_vec()
        };
        if let Some(name) = blocker {
            std::fs::write(dir.path().join(name), &keep).unwrap();
        }
        let message = state.restore_project_from_backup(&path, &backup).unwrap();
        assert!(message.contains("cave.plnx.backup"), "{message}");
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(std::fs::read(&saved).unwrap(), before);
        if let Some(name) = blocker {
            assert!(message.contains("Could not restore"), "{message}");
            assert_eq!(std::fs::read(dir.path().join(name)).unwrap(), keep);
        } else {
            assert_eq!(std::fs::read(&plans).unwrap(), before);
            state.do_load_project_full(path).unwrap();
            let list = state.list_dive_plans().unwrap();
            assert_eq!(list.len(), 1);
            assert_eq!(list[0].name, "Old pin");
            assert_eq!(state.load_dive_plan(list[0].id).unwrap().stale_ref_count, 0);
        }
    }
}

#[test]
fn restoring_again_keeps_live_plans_without_a_failure_message() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("cave.stalx");
    let original = recycled_with_plans(&path);
    let backup = dir.path().join("cave.stalx.backup");
    let bytes = stalx_v2::encode(&original, &Extras::default(), Mode::Normal).unwrap();
    std::fs::write(&backup, bytes).unwrap();
    let state = state();
    assert!(state.repair_project_file(&path).unwrap().success);
    state.restore_project_from_backup(&path, &backup).unwrap();
    state.do_load_project_full(path.clone()).unwrap();
    let first = state.list_dive_plans().unwrap()[0].id;
    let plan = state.load_dive_plan(first).unwrap();
    let new = state
        .save_dive_plan(None, "New plan".into(), plan.snapshot)
        .unwrap();
    assert!(state.execute(Command::CloseProject).success);
    let message = state.restore_project_from_backup(&path, &backup).unwrap();
    assert!(!message.contains("Could not restore"), "{message}");
    state.do_load_project_full(path).unwrap();
    assert_eq!(state.load_dive_plan(new.id).unwrap().meta.name, "New plan");
}

#[test]
fn restoring_an_older_survey_leaves_future_pins_in_the_backup() {
    check_future_pins(false);
}

#[test]
fn restoring_an_older_survey_sets_aside_live_pins_before_ids_are_reused() {
    check_future_pins(true);
}

fn check_future_pins(live: bool) {
    for (line, station) in [(1, 1), (0, 1), (1, 0)] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("cave.stalx");
        let backup = dir.path().join("cave.stalx.backup");
        let (original, older) = damaged_with_records(
            r##""counters":{"line":1,"station":1},"stations":[[0,"A"]],
            "lines":[{"id":0,"start":0,"color":"#000"}],
            "placements":[{"station":0,"x":1,"y":1}]"##,
        );
        std::fs::write(&path, "damaged").unwrap();
        std::fs::write(&backup, older).unwrap();
        let owner = original.created_at.to_rfc3339();
        save_pin(&path, &owner, PIN);
        let future = format!(
            r#"{{"marked_points":[{{"station":{{"line_id":{line},"station":{station}}}}}]}}"#
        );
        save_pin(&path, &owner, &future);
        let plans = path.with_extension("plnx");
        let before = std::fs::read(&plans).unwrap();
        let saved = dir.path().join("cave.plnx.backup");
        if !live {
            assert_eq!(
                PlnxStore::move_owned_to_backup(&plans, &legacy_owner(&owner)).unwrap(),
                Some(saved.clone())
            );
        }
        let state = state();
        let message = state.restore_project_from_backup(&path, &backup).unwrap();
        assert!(
            message.contains("cave.plnx.backup") && message.contains("newer"),
            "{message}"
        );
        assert_eq!(std::fs::read(&saved).unwrap(), before);
        assert!(!plans.exists());
        state.do_load_project_full(path).unwrap();
        let edit = state.execute(Command::CreateLine {
            name: Some("New".into()),
            surveyor: None,
            date: None,
            color: "#111111".into(),
            direction: None,
            shots: Vec::new(),
            cave_section_id: None,
            placement: None,
        });
        assert!(edit.success, "{:?}", edit.error);
        assert_eq!(state.get_project_state().unwrap().line(1).unwrap().start, 1);
        assert!(state.list_dive_plans().unwrap().is_empty());
    }
}

#[test]
fn recycled_ids_separate_deleted_station_pins_from_the_repaired_survey() {
    let (original, damaged) = recycled_survey();
    for owned in [true, false] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("pins.stalx");
        let plans = path.with_extension("plnx");
        let first = dir.path().join("pins.plnx.backup");
        let next = dir.path().join("pins.plnx.backup.1");
        std::fs::write(&path, &damaged).unwrap();
        std::fs::write(&first, "keep").unwrap();
        let owner = if owned {
            original.created_at.to_rfc3339()
        } else {
            "another project".to_string()
        };
        let id = save_pin(&path, &owner, PIN);
        let shm = dir.path().join("pins.plnx-shm");
        std::fs::write(&shm, b"old index").unwrap();
        let before = std::fs::read(&plans).unwrap();
        let state = state();
        let result = state.repair_project_file(&path).unwrap();
        assert!(result.success, "{}", result.message);
        assert!(result.message.contains("resets view settings"));
        assert_eq!(std::fs::read(&first).unwrap(), b"keep");
        state.do_load_project_full(path).unwrap();
        let repaired = state.get_project_state().unwrap();
        assert!(repaired.id.is_some() && repaired.id != original.id);
        assert_ne!(repaired.created_at, original.created_at);
        assert_eq!(repaired.line(0).unwrap().start, 0);
        assert!(state.list_dive_plans().unwrap().is_empty());
        if owned {
            assert!(result.message.contains("pins.plnx.backup.1"));
            assert!(!plans.exists() && !shm.exists());
            assert_eq!(std::fs::read(&next).unwrap(), before);
            assert_eq!(
                PlnxStore::open(&next)
                    .unwrap()
                    .get(id)
                    .unwrap()
                    .unwrap()
                    .snapshot_json,
                PIN
            );
            std::fs::copy(&next, &plans).unwrap();
            assert!(state.list_dive_plans().unwrap().is_empty());
            assert!(state
                .load_dive_plan(id)
                .unwrap_err()
                .contains("different project"));
        } else {
            assert!(!next.exists());
            assert_eq!(std::fs::read(&plans).unwrap(), before);
            assert_eq!(std::fs::read(&shm).unwrap(), b"old index");
        }
    }
}

#[test]
fn retrying_an_interrupted_repair_identifies_only_the_matching_plan_backup() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("pins.stalx");
    let plans = path.with_extension("plnx");
    let original = recycled_with_plans(&path);
    let owner = original.created_at.to_rfc3339();
    std::fs::write(dir.path().join("pins.plnx.backup"), "unreadable").unwrap();
    let saved = PlnxStore::move_owned_to_backup(&plans, &legacy_owner(&owner))
        .unwrap()
        .unwrap();
    let before = std::fs::read(&saved).unwrap();
    save_pin(&path, "different project", PIN);
    PlnxStore::move_owned_to_backup(&plans, &legacy_owner("different project"))
        .unwrap()
        .unwrap();

    let result = state().repair_project_file(&path).unwrap();
    assert!(result.success, "{}", result.message);
    assert!(result
        .message
        .contains("already exists as pins.plnx.backup.1"));
    assert!(!result.message.contains("pins.plnx.backup.2"));
    assert!(result.message.contains("resets view settings"));
    assert!(!plans.exists());
    assert_eq!(std::fs::read(saved).unwrap(), before);
}

#[test]
fn unstamped_plans_must_be_moved_aside_before_reusing_ids() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("pins.stalx");
    let plans = path.with_extension("plnx");
    let (_, damaged) = recycled_survey();
    std::fs::write(&path, &damaged).unwrap();
    PlnxStore::open(&plans)
        .unwrap()
        .insert("Old pin", "now", 2, PIN)
        .unwrap();
    let before = std::fs::read(&plans).unwrap();
    let refusal = state().repair_project_file(&path).unwrap_err();
    assert!(refusal.contains("no project identity"), "{refusal}");
    assert_eq!(std::fs::read(&plans).unwrap(), before);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), damaged);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[test]
fn reusing_a_section_id_keeps_the_survey_and_its_pins_together() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("pins.stalx");
    let plans = path.with_extension("plnx");
    let (original, damaged) = damaged_with_records(
        r##""counters":{"section":2147483648},
        "local":{"display":{"hiddenSections":"[0]","showGrid":true}},
        "sections":[{"id":7,"name":"A","color":"#fff"},{"id":7,"name":"B","color":"#fff"}],
        "stations":[[0,"A"]],"lines":[{"id":0,"start":0,"color":"#000"}]"##,
    );
    std::fs::write(&path, damaged).unwrap();
    let id = save_pin(&path, &original.created_at.to_rfc3339(), PIN);
    let before = std::fs::read(&plans).unwrap();
    let state = state();
    state.set_display_dir_for_tests(dir.path().join("store"));
    let keys = super::display_store::DisplayKeys::for_project(original.id.as_deref(), Some(&path));
    state
        .display_store
        .save(
            &keys,
            &std::collections::BTreeMap::from([
                ("hiddenSections".into(), "[0]".into()),
                ("showGrid".into(), "true".into()),
            ]),
        )
        .unwrap();
    assert!(state.repair_project_file(&path).unwrap().success);
    let settings = state.display_store.load(&keys).unwrap();
    assert!(!settings.contains_key("hiddenSections"));
    assert_eq!(settings["showGrid"], "true");
    let embedded = super::stalx_fixtures::display_at(&path);
    assert!(!embedded.contains_key("hiddenSections"));
    assert_eq!(embedded["showGrid"], "true");
    assert_eq!(std::fs::read(&plans).unwrap(), before);
    assert!(!dir.path().join("pins.plnx.backup").exists());
    state.do_load_project_full(path).unwrap();
    let fixed = state.get_project_state().unwrap();
    assert_eq!(fixed.sections[1].id, 0);
    assert_eq!(fixed.id, original.id);
    assert_eq!(fixed.created_at, original.created_at);
    let plan = state.load_dive_plan(id).unwrap();
    assert!(plan.snapshot.origin.is_some());
    assert_eq!(plan.stale_ref_count, 0);
}

#[test]
fn a_section_renumbered_export_does_not_inherit_the_original_hidden_sections() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("original.stalx");
    let (original, damaged) = damaged_with_records(
        r##""counters":{"section":2147483648},
        "sections":[{"id":7,"name":"A","color":"#fff"},{"id":7,"name":"B","color":"#fff"}],
        "stations":[[0,"A"]],"lines":[{"id":0,"start":0,"color":"#000"}]"##,
    );
    std::fs::write(&path, damaged).unwrap();
    let state = state();
    state.set_display_dir_for_tests(dir.path().join("store"));
    let keys = super::display_store::DisplayKeys::for_project(original.id.as_deref(), Some(&path));
    let settings = std::collections::BTreeMap::from([("hiddenSections".into(), "[0]".into())]);
    state.display_store.save(&keys, &settings).unwrap();
    let export = AppState::salvage_project_file(&path).unwrap();
    let copy = dir.path().join("export.stalx");
    std::fs::write(&copy, export.full_project_json.unwrap()).unwrap();
    let id = save_pin(&copy, &original.created_at.to_rfc3339(), PIN);
    state.do_load_project_full(copy).unwrap();
    let fixed = state.get_project_state().unwrap();
    assert_eq!(fixed.sections[1].id, 0);
    assert!(fixed.id.is_some() && fixed.id != original.id);
    assert_eq!(fixed.created_at, original.created_at);
    assert!(!state
        .load_display_settings()
        .unwrap()
        .contains_key("hiddenSections"));
    assert_eq!(state.display_store.load(&keys), Some(settings));
    assert_eq!(state.load_dive_plan(id).unwrap().stale_ref_count, 0);
}

#[test]
fn colliding_alias_and_repeated_terminal_station_isolate_pins_with_healthy_counters() {
    for (records, pin) in [
        (
            r##""counters":{"line":1,"station":2},
            "stations":[[0,"A",{"archived":[{"id":1,"name":"Alias","lines":[0]}]}],[1,"B"]],
            "lines":[{"id":0,"start":0,"color":"#000"},["out",1,1,0,0,0,0]],
            "placements":[{"station":0,"x":0,"y":0}]"##,
            r#"{"origin":{"line_id":0,"station":1,"b":"out"}}"#,
        ),
        (
            r##""counters":{"line":1,"station":2},"stations":[[0,"A"],[1,"B"]],
            "lines":[{"id":0,"start":0,"color":"#000"},["out",1,1,0,0,0,0],["back",0,1,0,0,0,0]],
            "placements":[{"station":0,"x":0,"y":0}]"##,
            r#"{"origin":{"line_id":0,"station":0,"a":"back","after_a":true}}"#,
        ),
    ] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("pins.stalx");
        let (original, damaged) = damaged_with_records(records);
        let (_, report) = stalx_v2::decode_salvage(damaged.as_bytes());
        assert!(report.recycled_ids, "{report:?}");
        assert!(matches!(
            report.repairs.first(),
            Some(
                stalx_v2::Repair::DroppedArchived {
                    station: 0,
                    archived: 1
                } | stalx_v2::Repair::ReplacedChainStation {
                    index: 2,
                    from: 0,
                    to: 2,
                    ..
                }
            )
        ));
        std::fs::write(&path, damaged).unwrap();
        let id = save_pin(&path, &original.created_at.to_rfc3339(), pin);
        let state = state();
        assert!(state.repair_project_file(&path).unwrap().success);
        assert!(!path.with_extension("plnx").exists());
        let saved = dir.path().join("pins.plnx.backup");
        assert_eq!(
            PlnxStore::open(&saved)
                .unwrap()
                .get(id)
                .unwrap()
                .unwrap()
                .snapshot_json,
            pin
        );
        state.do_load_project_full(path).unwrap();
        assert_ne!(
            state.get_project_state().unwrap().created_at,
            original.created_at
        );
        assert!(state.list_dive_plans().unwrap().is_empty());
    }
}

#[test]
fn ambiguous_line_ids_and_damaged_counters_isolate_pins_even_above_live_ids() {
    for (records, pin) in [
        (
            r##""counters":{"line":20,"station":30},"stations":[[0,"A"],[1,"B"]],
            "lines":[{"id":7,"start":0,"color":"#000"},{"id":7,"start":1,"color":"#000"}],
            "placements":[{"station":0,"x":1,"y":1},{"station":1,"x":2,"y":2}]"##,
            r#"{"origin":{"line_id":7,"station":1}}"#,
        ),
        (
            r##""counters":{"line":2,"station":2},"stations":[[0,"A"],[1,"B"],[2,"Orphan"]],
            "lines":[{"id":0,"start":0,"color":"#000"},["a",1,1,0,0,0,0],
                     {"id":1,"start":0,"color":"#000"},["b",1,1,0,0,0,0]]"##,
            r#"{"origin":{"line_id":1,"station":2}}"#,
        ),
        (
            r##""counters":{"line":0},"stations":[[1,"A"]],
            "lines":[{"id":7,"start":1,"color":"#000"},{"id":7,"start":1,"color":"#000"}]"##,
            r#"{"origin":{"line_id":8,"station":1}}"#,
        ),
        (
            r##""counters":{"station":5},"stations":[[100,"A"]],
            "lines":[{"id":7,"start":100,"color":"#000"},["a",100,1,0,0,0,0]]"##,
            r#"{"origin":{"line_id":7,"station":101}}"#,
        ),
    ] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("pins.stalx");
        let (original, damaged) = damaged_with_records(records);
        std::fs::write(&path, damaged).unwrap();
        let id = save_pin(&path, &original.created_at.to_rfc3339(), pin);
        let state = state();
        assert!(state.repair_project_file(&path).unwrap().success);
        let saved = dir.path().join("pins.plnx.backup");
        assert_eq!(
            PlnxStore::open(&saved)
                .unwrap()
                .get(id)
                .unwrap()
                .unwrap()
                .snapshot_json,
            pin
        );
        assert!(!path.with_extension("plnx").exists());
        state.do_load_project_full(path).unwrap();
        assert_ne!(
            state.get_project_state().unwrap().created_at,
            original.created_at
        );
    }
}

#[test]
fn counter_only_repairs_protect_pins_from_the_next_edit() {
    for (counters, pin, line_id, edit) in [
        (
            r#"{"line":8,"station":5}"#,
            r#"{"origin":{"line_id":7,"station":101}}"#,
            7,
            Command::CreateShot {
                line_id: 7,
                shot: ShotData {
                    length: 1.0,
                    ..Default::default()
                },
                after_shot_id: None,
                before_shot_id: None,
            },
        ),
        (
            r#"{"line":0,"station":101}"#,
            r#"{"origin":{"line_id":8,"station":101}}"#,
            8,
            Command::CreateLine {
                name: Some("New".into()),
                surveyor: None,
                date: None,
                color: "#111111".into(),
                direction: None,
                shots: Vec::new(),
                cave_section_id: None,
                placement: None,
            },
        ),
    ] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("pins.stalx");
        let (original, damaged) = damaged_with_records(&format!(
            r##""counters":{counters},"stations":[[100,"A"]],
            "lines":[{{"id":7,"start":100,"color":"#000"}}],
            "placements":[{{"station":100,"x":1,"y":1}}]"##
        ));
        let (_, report) = stalx_v2::decode_salvage(damaged.as_bytes());
        assert!(matches!(
            report.repairs.as_slice(),
            [stalx_v2::Repair::RaisedCounter { .. }]
        ));
        assert!(report.recycled_ids);
        std::fs::write(&path, damaged).unwrap();
        let id = save_pin(&path, &original.created_at.to_rfc3339(), pin);
        let state = state();
        assert!(state.repair_project_file(&path).unwrap().success);
        state.do_load_project_full(path.clone()).unwrap();
        let result = state.execute(edit);
        assert!(result.success, "{:?}", result.error);
        let fixed = state.get_project_state().unwrap();
        assert_ne!(fixed.id, original.id);
        let line = fixed.line(line_id).unwrap();
        assert_eq!(line.station(line.shots.len()), Some(101));
        assert!(state.list_dive_plans().unwrap().is_empty());
        std::fs::copy(
            dir.path().join("pins.plnx.backup"),
            path.with_extension("plnx"),
        )
        .unwrap();
        assert!(state
            .load_dive_plan(id)
            .unwrap_err()
            .contains("different project"));
    }
}

#[test]
fn exported_recycled_ids_do_not_claim_the_original_plan_file() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("pins.stalx");
    let plans = path.with_extension("plnx");
    let original = recycled_with_plans(&path);
    let before = std::fs::read(&plans).unwrap();
    let export = AppState::salvage_project_file(&path).unwrap();
    assert!(export
        .errors
        .iter()
        .any(|e| e.contains("IDs may be reused") && e.contains("Old dive plans")));
    let json = path.with_extension("json");
    std::fs::write(&json, export.full_project_json.unwrap()).unwrap();
    std::fs::rename(&path, dir.path().join("original.stalx")).unwrap();
    std::fs::rename(json, &path).unwrap();
    let state = state();
    state.do_load_project_full(path).unwrap();
    let reopened = state.get_project_state().unwrap();
    assert!(reopened.id.is_some() && reopened.id != original.id);
    assert_ne!(reopened.created_at, original.created_at);
    assert_eq!(reopened.line(0).unwrap().start, 0);
    assert!(state.list_dive_plans().unwrap().is_empty());
    assert_eq!(std::fs::read(plans).unwrap(), before);
}

#[test]
fn unreadable_plans_stop_repair_with_a_way_to_retry() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("pins.stalx");
    let plans = path.with_extension("plnx");
    let (_, damaged) = recycled_survey();
    std::fs::write(&path, &damaged).unwrap();
    std::fs::write(&plans, "garbage").unwrap();
    let error = state().repair_project_file(&path).unwrap_err();
    assert!(
        error.contains("pins.plnx") && error.contains("Move that file aside"),
        "{error}"
    );
    assert!(error.contains("retry repair") && !error.contains("Your survey is not affected"));
    assert_eq!(std::fs::read_to_string(path).unwrap(), damaged);
    assert_eq!(std::fs::read(plans).unwrap(), b"garbage");
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[cfg(unix)]
#[test]
fn repair_v2_under_cache_root_enforces_private_permissions() {
    use std::os::unix::fs::PermissionsExt as _;

    let dir = TempDir::new().unwrap();
    let cache_root = dir.path().join("cache");
    let project_dir = cache_root.join("proj-v2");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::set_permissions(&project_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    let _cache = super::speleodb_local_state::TestCacheRoot::set(&cache_root);

    let path = project_dir.join("project.stalx");
    let damaged = without(&text(&Extras::default()), "placements");
    std::fs::write(&path, &damaged).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();

    let result = state().repair_project_file(&path).unwrap();
    assert!(result.success, "{}", result.message);
    assert_eq!(
        std::fs::symlink_metadata(&path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600,
        "repaired v2 file under cache_root must be 0o600"
    );
    assert_eq!(
        std::fs::symlink_metadata(&project_dir)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700,
        "cache directory must be tightened to 0o700"
    );
}
