//! What a 0.6.0 file's own load changed in the survey is said and counts as
//! an unsaved change: a merge torn between two datum-placed pieces opened
//! into a loop closure, a drifted line moved back to its merge. Synthetic
//! files only, written by the frozen 0.6.0 save.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tempfile::TempDir;

use super::conversion_notice::{ConversionFile, ConversionNotice, NAMES_INLINE};
use super::legacy_fixture_kit::{old, slot, write_legacy_file, write_legacy_file_with, Legacy};
use super::legacy_upgrade_tests::{forget_backups, unique_stem};
use super::project_save_tests::{write_legacy_drift, write_legacy_unchanged};
use super::{AppState, ConversionNoticeView};
use crate::core::command::Command;
use crate::models::{prose, LineId, LineUpdates, StationRef};
use crate::persistence::migrate::{
    IdentityChanges, LoadChanges, MigratedExtras, MigrationReport, MovedLine, NameChange,
    OpenedMerge, StationShown,
};

/// Main (its datum at station 0) and one side line per `sides`, 8 m long,
/// whose last station is merged with Main / 1, 2, ... and which its own datum
/// keeps about 100 m away from it.
fn torn(sides: &[&str]) -> Legacy {
    let mut p = Legacy::new("Torn".to_string(), None);
    let mut add = |name: &str, shots: usize| -> LineId {
        p.add_line(old::LineData {
            name: Some(name.to_owned()),
            color: "#336699".to_owned(),
            quality: 1.0,
            shots: vec![
                old::ShotData {
                    azimuth_in: 90.0,
                    azimuth_out: 90.0,
                    length: 4.0,
                    ..Default::default()
                };
                shots
            ],
            ..Default::default()
        })
        .id
    };
    let main = add("Main", 4);
    let lines: Vec<LineId> = sides.iter().map(|name| add(name, 2)).collect();
    let gps = |step: usize| old::GpsCoordinates::new(20.0 + 0.001 * step as f64, -87.0, 0.0);
    p.set_zero_datum(slot(main, 0), gps(0).unwrap()).unwrap();
    for (i, &line) in lines.iter().enumerate() {
        p.set_zero_datum(slot(line, 0), gps(i + 1).unwrap())
            .unwrap();
    }
    // What the past bug left: the merge row alone, neither side moved.
    for (i, &line) in lines.iter().enumerate() {
        let merge = old::StationMerge {
            station_a: p.key_for_ref(slot(main, i as u32 + 1)).unwrap(),
            station_b: p.key_for_ref(slot(line, 2)).unwrap(),
            merged_at: p.created_at,
        };
        p.station_merges.push(merge);
    }
    p
}

pub(super) fn torn_file(dir: &Path, stem: &str, sides: &[&str]) -> PathBuf {
    let path = dir.join(format!("{stem}.stalx"));
    write_legacy_file(&path, &torn(sides));
    path
}

fn open(state: &AppState, path: &Path) -> Option<ConversionNoticeView> {
    let opened = state.open_project(path.to_path_buf());
    assert!(opened.success, "{:?}", opened.error);
    state.take_conversion_notice()
}

/// `(closures, merged stations)` of the open project.
fn connections(state: &AppState) -> (usize, usize) {
    let guard = state.project.lock().unwrap();
    let project = guard.as_ref().unwrap();
    let topology = project.topology();
    let merged = project
        .stations
        .keys()
        .filter(|&&id| topology.lines_of(id).len() > 1)
        .count();
    (project.closures.len(), merged)
}

fn in_isolation(test: impl FnOnce(&Path, &str)) {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("load-change");
        test(dir.path(), &stem);
        forget_backups(&stem);
    });
}

#[test]
fn a_dropped_out_of_range_datum_is_reported_on_open() {
    in_isolation(|dir, stem| {
        let path = torn_file(dir, stem, &[]);
        let rows = rusqlite::Connection::open(&path)
            .unwrap()
            .execute("UPDATE zero_datums SET latitude = 91", [])
            .unwrap();
        assert_eq!(rows, 1);
        let state = AppState::new().unwrap();
        let notice = open(&state, &path).expect("dropped GPS datum");
        assert!(notice.unsaved);
        assert!(state.has_unsaved_changes());
        assert!(notice
            .changes
            .iter()
            .any(|c| c.contains("1 GPS datum was dropped")));
        assert!(state.get_project_state().unwrap().datums.is_empty());
    });
}

/// The torn merge is named with its gap, the project is modified, and the file
/// stays as it was until the user saves; the save settles it for good.
/// Injections: drop the demoted pairs in the legacy crate and there is no
/// notice; drop `conversion_unsaved` and the open reads as unmodified.
#[test]
fn a_torn_merge_is_said_and_the_project_is_modified_until_a_save() {
    in_isolation(|dir, stem| {
        let path = torn_file(dir, stem, &["Side"]);
        let original = std::fs::read(&path).unwrap();
        let state = AppState::new().unwrap();

        let notice = open(&state, &path).expect("the torn merge raises the notice");
        assert_eq!(connections(&state), (1, 0), "a loop closure, no merge");
        let clause = &notice.changes[0];
        assert!(
            clause.starts_with("the merge of Main / 1 and Side / 2, 11")
                && clause.ends_with(" m apart, is now a loop closure"),
            "{clause}"
        );
        // Both stations are drawn as names, in the same words.
        assert_eq!(&prose::plain(&notice.change_parts[0]), clause);
        let names = notice.change_parts[0].iter().filter(|p| p.is_name());
        assert_eq!(names.count(), 2);
        assert!(notice.merges_opened);
        assert!(notice.unsaved);
        assert_eq!(notice.file, ConversionFile::NotYetSaved);
        assert!(state.has_unsaved_changes(), "opens as modified");
        assert_eq!(std::fs::read(&path).unwrap(), original, "nothing written");

        let saved = state.save_project(None);
        assert!(saved.success, "{:?}", saved.error);
        assert_eq!(saved.legacy_converted, Some(ConversionFile::Saved));
        assert!(!state.has_unsaved_changes());

        let reopened = AppState::new().unwrap();
        assert_eq!(open(&reopened, &path), None, "settled: said once");
        assert_eq!(connections(&reopened), (1, 0));
        assert!(!reopened.has_unsaved_changes());
    });
}

/// The steps the banner gives join the two stations again: the Merge tool
/// refuses the pair while the closure is there, and allows it once it is gone.
#[test]
fn the_banners_steps_join_the_stations_again() {
    in_isolation(|dir, stem| {
        let state = AppState::new().unwrap();
        open(&state, &torn_file(dir, stem, &["Side"])).expect("a notice");
        let check = || {
            let guard = state.project.lock().unwrap();
            let project = guard.as_ref().unwrap();
            let [a, b] = [slot(0, 1), slot(1, 2)].map(|s| {
                project
                    .station_at(StationRef::new(s.line_id, s.station_index))
                    .unwrap()
            });
            project.merge_check(a, b).map(|c| c.can_merge)
        };
        assert!(check().is_err(), "a closure still joins them");
        let closure_id = state.project.lock().unwrap().as_ref().unwrap().closures[0].id;
        let removed = state.execute(Command::RemoveLoopClosure {
            closure_id,
            renames: None,
        });
        assert!(removed.success, "{:?}", removed.error);
        assert_eq!(check(), Ok(true));
    });
}

/// Closing without a save keeps the old file, so the next open says it again.
/// Undoing every edit leaves the change the open made, so it still asks.
#[test]
fn an_undone_edit_leaves_the_opens_own_change_unsaved() {
    in_isolation(|dir, stem| {
        let path = torn_file(dir, stem, &["Side"]);
        let state = AppState::new().unwrap();
        open(&state, &path).expect("a notice");
        let edited = state.execute(Command::UpdateLineMetadata {
            line_id: 0,
            updates: LineUpdates {
                color: Some("#112233".to_owned()),
                ..LineUpdates::default()
            },
        });
        assert!(edited.success, "{:?}", edited.error);
        assert!(state.undo().success);
        assert!(state.has_unsaved_changes());
        assert_eq!(connections(&state), (1, 0), "undo stops at the open");

        assert!(open(&AppState::new().unwrap(), &path).is_some());
    });
}

/// A line the load moved back to its merge is said, and is an unsaved change.
#[test]
fn a_line_the_load_moved_is_said_and_unsaved() {
    in_isolation(|dir, stem| {
        let mut p = torn(&["Side"]);
        let side = p.lines[1].id;
        p.zero_datums.retain(|d| d.station_ref.line_id != side);
        let path = dir.join(format!("{stem}.stalx"));
        write_legacy_file(&path, &p);
        let state = AppState::new().unwrap();
        let notice = open(&state, &path).expect("the moved line raises the notice");
        assert!(
            notice.changes[0].starts_with("Side moved by 11")
                && notice.changes[0].ends_with(" m to meet the station it is connected to"),
            "{notice:?}"
        );
        assert!(!notice.merges_opened, "nothing to merge again");
        assert!(notice.unsaved && state.has_unsaved_changes());
        assert_eq!(connections(&state), (0, 1), "still one merged station");
    });
}

/// An old file whose survey the open leaves alone is not modified: neither one
/// that says nothing, nor one that only shows a station under another name.
#[test]
fn a_file_the_open_leaves_alone_is_not_modified() {
    in_isolation(|dir, stem| {
        let path = dir.join(format!("{stem}.stalx"));
        write_legacy_unchanged(&path);
        let state = AppState::new().unwrap();
        assert_eq!(open(&state, &path), None);
        assert!(!state.has_unsaved_changes());

        let renames = dir.join(format!("{stem}-names.stalx"));
        write_legacy_drift(&renames, false);
        let notice = open(&state, &renames).expect("a station shown by another name");
        assert!(!notice.unsaved && !notice.merges_opened, "{notice:?}");
        assert!(!state.has_unsaved_changes());
    });
}

/// A SpeleoDB copy says it too, but its file belongs to the sync and it may
/// only be open for viewing: it is never marked as modified by the open.
#[test]
fn a_speleodb_copy_says_it_without_being_modified() {
    in_isolation(|dir, stem| {
        let path = dir.join(format!("{stem}.stalx"));
        let extras = stalagmight_legacy::LegacyExtras {
            speleo_link: Some(old::SpeleoLink {
                endpoint: "http://x/".to_owned(),
                project_id: "11111111-1111-1111-1111-111111111111".to_owned(),
                project_name: "Linked".to_owned(),
                base_commit_sha: Some("abc123".to_owned()),
                has_unpushed_edits: false,
                last_edit_at: None,
                last_verify_at: None,
                undo_mode: None,
            }),
            ..Default::default()
        };
        write_legacy_file_with(&path, &torn(&["Side"]), &extras);
        let state = AppState::new().unwrap();
        let notice = open(&state, &path).expect("a notice");
        assert!(notice.merges_opened);
        assert!(!notice.unsaved);
        assert!(!state.has_unsaved_changes());
    });
}

/// A closed file upgraded by a Recents rename is already saved: its next open
/// says what changed and has nothing left to save.
#[test]
fn a_closed_files_upgrade_leaves_nothing_unsaved() {
    in_isolation(|dir, stem| {
        let path = torn_file(dir, stem, &["Side"]);
        let state = AppState::new().unwrap();
        let renamed = state.set_project_name_for_path(path.clone(), "Renamed".to_owned());
        assert!(renamed.success, "{:?}", renamed.error);
        let notice = open(&state, &path).expect("the notice waited for the open");
        assert!(notice.merges_opened);
        assert_eq!(notice.file, ConversionFile::Saved);
        assert!(!notice.unsaved && !state.has_unsaved_changes());
    });
}

/// Added to another project, the survey change is a warning (the receipt stays
/// on screen); a name shown differently stays a note.
#[test]
fn an_added_file_warns_about_the_survey_it_changed() {
    in_isolation(|dir, stem| {
        let state = AppState::new().unwrap();
        assert!(open(&state, &torn_file(dir, stem, &["Side"])).is_some());
        let receipt = |path: PathBuf| {
            let added = state.execute(Command::add_project_file(path));
            assert!(added.success, "{:?}", added.error);
            added.import_receipt.expect("a receipt")
        };

        let torn_receipt = receipt(torn_file(dir, &format!("{stem}-add"), &["A", "B"]));
        let [warning] = &torn_receipt.warnings[..] else {
            panic!("one warning: {torn_receipt:?}");
        };
        assert!(
            warning.contains("2 merges of stations up to")
                && warning.contains(" m apart are now loop closures"),
            "{warning}"
        );
        assert!(torn_receipt.info.is_empty(), "said once: {torn_receipt:?}");

        let renames = dir.join(format!("{stem}-names.stalx"));
        write_legacy_drift(&renames, false);
        let names = receipt(renames);
        assert!(names.warnings.is_empty(), "{names:?}");
        assert_eq!(names.info.len(), 1);

        let path = dir.join(format!("{stem}-credit.stalx"));
        let mut source = torn(&[]);
        source.lines[0].shots[0].credit = Some(Arc::new(old::SurveyCredit {
            surveyors: vec![old::Person {
                // Fits the legacy character limit but exceeds the UTF-8 byte limit.
                name: "洞".repeat(171),
                email: None,
            }],
            ..Default::default()
        }));
        write_legacy_file(&path, &source);
        let credit = receipt(path);
        assert!(
            credit.warnings.iter().any(|w| w.contains("shortened")),
            "{credit:?}"
        );
        assert!(credit.info.is_empty());
    });
}

/// Merge Projects writes a new file with no banner of its own: its warning per
/// source counts what that source's open changed.
#[test]
fn a_merged_source_says_what_its_open_changed() {
    in_isolation(|dir, stem| {
        let merged = AppState::new().unwrap().execute(Command::MergeProjects {
            source_paths: vec![
                torn_file(dir, &format!("{stem}-a"), &["Side"]),
                torn_file(dir, &format!("{stem}-b"), &["Side"]),
            ],
            output_path: dir.join(format!("{stem}-merged.stalx")),
            output_name: "Merged".to_owned(),
            archive_originals: false,
        });
        assert!(merged.success, "{:?}", merged.error);
        let said = merged
            .warnings
            .iter()
            .filter(|w| w.code == "SOURCE_CONVERTED")
            .filter(|w| w.message.contains("1 merge of stations 11"))
            .count();
        assert_eq!(said, 2, "one per source: {:?}", merged.warnings);
    });
}

fn station(line: &str, name: &str) -> StationShown {
    StationShown {
        line_id: 0,
        line: Arc::from(line),
        name: Arc::from(name),
        identity: 1,
    }
}

fn opened(n: usize) -> Vec<OpenedMerge> {
    (0..n)
        .map(|i| OpenedMerge {
            a: station("Main", &i.to_string()),
            b: station("Side", &i.to_string()),
            apart_m: 1.5 + i as f64,
        })
        .collect()
}

fn renames(n: usize) -> IdentityChanges {
    IdentityChanges {
        names: (0..n)
            .map(|i| NameChange {
                line: "Side".to_owned(),
                from: i.to_string(),
                to: format!("{i}a"),
                lettered: true,
                ..NameChange::default()
            })
            .collect(),
        lines: vec!["Side".to_owned()],
        ..IdentityChanges::default()
    }
}

fn notice(load_changes: LoadChanges, changes: IdentityChanges) -> ConversionNotice {
    let migrated = MigratedExtras {
        load_changes,
        changes,
        ..MigratedExtras::default()
    };
    ConversionNotice::of_migration(&MigrationReport::default(), &migrated).expect("a notice")
}

/// Every kind of change, one and several, reads in the right number, and the
/// counts hold no comma (an Add's note joins them with commas).
#[test]
fn each_load_change_reads_in_the_right_number() {
    let moved = |n: usize| -> Vec<MovedLine> {
        (0..n)
            .map(|i| MovedLine {
                line_id: 0,
                line: Arc::from("Side"),
                moved_m: 0.25 + i as f64,
            })
            .collect()
    };
    let merged = |n: usize| vec![(station("Main", "1"), station("Side", "2")); n];
    let of = |n: usize| {
        let load = LoadChanges {
            merges_opened: opened(n),
            closures_merged: merged(n),
            lines_moved: moved(n),
            ..Default::default()
        };
        notice(load, IdentityChanges::default())
    };
    // Three are too many to name in one sentence: counted there, named behind
    // Details.
    let view = of(1).view(false);
    assert_eq!(view.changes, of(1).counts());
    assert_eq!(
        view.details,
        [
            "the merge of Main / 0 and Side / 0, 1.50 m apart, is now a loop closure",
            "the loop closure between Main / 1 and Side / 2, their only connection, is now a merge",
            "Side moved by 0.25 m to meet the station it is connected to",
        ]
    );
    for (detail, parts) in view.details.iter().zip(&view.detail_parts) {
        assert_eq!(&prose::plain(parts), detail);
    }
    assert_eq!(
        of(1).counts(),
        [
            "1 merge of stations 1.50 m apart is now a loop closure",
            "1 loop closure that was the only connection between its stations is now a merge",
            "1 line moved by 0.25 m to meet the station it is connected to",
        ]
    );
    assert_eq!(
        of(2).counts(),
        [
            "2 merges of stations up to 2.50 m apart are now loop closures",
            "2 loop closures that were the only connection between their stations are now merges",
            "2 lines moved by up to 1.25 m to meet the stations they are connected to",
        ]
    );
}

/// One change of the load's is named, first; more are counted. The names lines
/// show differently take the places left, or are counted. Details list what
/// was counted, never what the sentence already names.
#[test]
fn survey_changes_have_the_first_claim_on_the_banners_names() {
    let with = |merges: usize, names: usize| {
        let load = LoadChanges {
            merges_opened: opened(merges),
            ..LoadChanges::default()
        };
        notice(load, renames(names)).view(false)
    };
    let fits = with(1, NAMES_INLINE - 1);
    assert_eq!(fits.changes.len(), NAMES_INLINE);
    assert!(fits.changes[0].starts_with("the merge of Main / 0"));
    assert!(fits.details.is_empty());

    let names_counted = with(1, NAMES_INLINE);
    assert_eq!(
        names_counted.changes[1..],
        ["3 stations now have a letter suffix"]
    );
    assert_eq!(names_counted.details.len(), NAMES_INLINE);

    let merges_counted = with(2, 1);
    assert_eq!(
        merges_counted.changes,
        [
            "2 merges of stations up to 2.50 m apart are now loop closures",
            "Side / 0 is now shown as 0a",
        ]
    );
    assert_eq!(merges_counted.details.len(), 2);
}

/// A name or a comment is shown differently; the survey is the same.
#[test]
fn only_a_changed_survey_is_an_unsaved_change() {
    let names_only = notice(LoadChanges::default(), renames(2));
    assert!(!names_only.changes_survey());
    let load = LoadChanges {
        merges_opened: opened(1),
        ..LoadChanges::default()
    };
    assert!(notice(load, IdentityChanges::default()).changes_survey());
}

/// File text reaches the notice bounded and without bidi controls.
#[test]
fn a_hostile_line_name_is_shown_bounded() {
    let load = LoadChanges {
        merges_opened: vec![OpenedMerge {
            a: station(&format!("\u{202e}{}", "x".repeat(5000)), "1"),
            b: station("Side", "2"),
            apart_m: 1.0,
        }],
        ..LoadChanges::default()
    };
    let view = notice(load, IdentityChanges::default()).view(false);
    assert!(!view.changes[0].contains('\u{202e}'));
    assert!(view.changes[0].len() < 1000, "{}", view.changes[0].len());
}

#[test]
fn shortened_credit_text_alone_raises_a_conversion_notice() {
    for n in [1, 2] {
        let report = MigrationReport {
            credit_fields_truncated: n,
            ..Default::default()
        };
        let notice = ConversionNotice::of_migration(&report, &MigratedExtras::default()).unwrap();
        assert!(notice.changes_survey());
        let changes = notice.view(false).changes;
        assert_eq!(changes.len(), 1);
        assert!(changes[0].starts_with(&format!("{n} name")));
        assert!(changes[0].contains("survey credits"));
        assert!(changes[0].contains("shortened"));
        assert_eq!(notice.counts(), changes);
    }
}

#[test]
fn missing_shots_surface_in_the_conversion_notice() {
    in_isolation(|dir, stem| {
        let path = torn_file(dir, stem, &[]);
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute("DELETE FROM shots WHERE sequence_order=1", [])
            .unwrap();
        let notice = open(&AppState::new().unwrap(), &path).expect("split notice");
        assert!(notice.unsaved);
        assert!(notice
            .changes
            .iter()
            .any(|text| text.contains("1 line was split")));
    });
}

#[test]
fn sole_line_missing_first_shot_surfaces_notice_and_preserves_endpoint_positions() {
    in_isolation(|dir, stem| {
        let mut legacy = Legacy::new("SoleLine".to_owned(), None);
        let line_id = legacy
            .add_line(old::LineData {
                name: Some("Main".to_owned()),
                color: "#336699".to_owned(),
                shots: vec![
                    old::ShotData {
                        azimuth_in: 90.0,
                        azimuth_out: 90.0,
                        length: 10.0,
                        depth_in: 5.0,
                        depth_out: 5.0,
                        ..Default::default()
                    },
                    old::ShotData {
                        azimuth_in: 90.0,
                        azimuth_out: 90.0,
                        length: 15.0,
                        depth_in: 5.0,
                        depth_out: 5.0,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            })
            .id;
        let path = dir.join(format!("{stem}.stalx"));
        write_legacy_file(&path, &legacy);
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch(&format!(
                "DELETE FROM shots WHERE section_id = {line_id} AND sequence_order = 0;
                 INSERT INTO station_comments VALUES
                     ({line_id}, 1, 'start comment'),
                     ({line_id}, 2, 'end comment');
                 INSERT INTO zero_datums (section_id, station_index, latitude, longitude, depth_reference)
                     VALUES ({line_id}, 1, 20.5, -87.25, 0.0),
                            ({line_id}, 2, 20.5002, -87.2498, 0.0);"
            ))
            .unwrap();
        let state = AppState::new().unwrap();
        let notice = open(&state, &path).expect("missing leading shot notice");
        assert!(notice.unsaved);
        assert!(
            notice
                .changes
                .iter()
                .any(|text| text.contains("missing its first shots")),
            "{:?}",
            notice.changes
        );
        let project = state.get_project_state().unwrap();
        let line = &project.lines()[0];
        let start = project.station(line.start).unwrap();
        let end = project.station(line.shots[0].to).unwrap();
        assert_eq!(start.comment.as_deref(), Some("start comment"));
        assert_eq!(end.comment.as_deref(), Some("end comment"));
        assert_eq!(project.datums.len(), 2);
        assert_eq!(project.datums[0].station, start.id);
        assert_eq!(project.datums[1].station, end.id);
        let positions = project.raw_positions();
        let p0 = positions.xy(start.id).unwrap();
        let p1 = positions.xy(end.id).unwrap();
        assert!(((p1[0] - p0[0]).hypot(p1[1] - p0[1]) - 15.0).abs() < 1e-6);
    });
}
