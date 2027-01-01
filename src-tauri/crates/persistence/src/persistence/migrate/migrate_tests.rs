//! The migration rules one at a time, on small hand-built legacy projects
//! (built through the frozen 0.6.0 API, written by the 0.6.0 save, opened by
//! the frozen reader), plus every builder of the legacy crate's own tests.

use std::collections::BTreeMap;

use chrono::DateTime;
use stalagmight_legacy::models::{
    self as m, ClosureStrategy as OldStrategy, GpsCoordinates, LineData, LineId, ShotData,
    StationMerge, StationRef,
};
use stalagmight_legacy::persistence::ResolvedWarning;
use stalagmight_legacy::{
    open_bytes, write_v18, write_v18_with, LegacyExtras, LegacySurvey, OpenOptions, WriteOptions,
};

use crate::models::survey::{ClosureStrategy, Project};

use super::test_support::{check, edit_sqlite};
use crate::models::config::ClosureAdjustmentConfig;

use super::{migrate, migrate_bytes, AdjustedCheck, ExpectedClass, Migrated};

/// The legacy crate's shared builders, written against the alias `m`
/// (`super::m` from inside, the import above).
#[path = "../../../../legacy/tests/support/builder.rs"]
mod builder;

fn shot(azimuth: f64, length: f64, depth_in: f64, depth_out: f64, uuid: &str) -> ShotData {
    ShotData {
        uuid: Some(uuid.to_string()),
        azimuth_in: azimuth,
        azimuth_out: azimuth,
        length,
        depth_in,
        depth_out,
        ..ShotData::default()
    }
}

/// A line of `legs` (azimuth, length), depths stepping by 0.5 m.
fn line(p: &mut m::Project, name: &str, legs: &[(f64, f64)]) -> LineId {
    let n = p.lines.len();
    let shots = legs
        .iter()
        .enumerate()
        .map(|(i, &(az, len))| {
            let d = i as f64 * 0.5;
            shot(az, len, d, d + 0.5, &format!("{n:04}-{i:04}-uuid"))
        })
        .collect();
    p.add_line(LineData {
        name: Some(name.to_string()),
        surveyor: None,
        date: None,
        color: "#336699".to_string(),
        direction: None,
        quality: 1.0,
        shots,
    })
    .id
}

fn at(line: LineId, index: u32) -> StationRef {
    StationRef::new(line, index)
}

fn project() -> m::Project {
    let mut p = m::Project::new("Rules".to_string(), None);
    p.created_at = DateTime::from_timestamp(1_700_000_000, 0).unwrap();
    p.modified_at = p.created_at;
    p
}

fn open(p: &m::Project, extras: &LegacyExtras) -> LegacySurvey {
    open_bytes(&write_v18(p, extras).unwrap(), &OpenOptions::default()).unwrap()
}

/// Write, open, migrate, and run the full property check.
fn migrated(p: &m::Project) -> (LegacySurvey, Migrated) {
    let legacy = open(p, &LegacyExtras::default());
    let migrated = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
    if let Err(e) = check(&legacy, &migrated) {
        panic!("{e}\n{}", migrated.report.summary());
    }
    (legacy, migrated)
}

#[test]
fn migrated_project_id_is_stable_and_distinguishes_name_and_creation_time() {
    let mut p = project();
    line(&mut p, "Main", &[(0.0, 5.0)]);
    let id = |p: &m::Project| migrated(p).1.project.id.unwrap();
    let first = id(&p);
    assert_eq!(uuid::Uuid::parse_str(&first).unwrap().get_version_num(), 5);
    assert_eq!(id(&p), first);
    p.name.push('x');
    assert_ne!(id(&p), first);
    p.name.pop();
    p.created_at += chrono::Duration::nanoseconds(1);
    assert_ne!(id(&p), first);
}

fn station(p: &Project, line: LineId, index: u32) -> u32 {
    p.station_at(crate::models::StationRef::new(line, index))
        .unwrap()
}

fn raw_merge(p: &mut m::Project, a: StationRef, b: StationRef) {
    let station_a = p.key_for_ref(a).unwrap();
    let station_b = p.key_for_ref(b).unwrap();
    let merged_at = p.created_at;
    p.station_merges.push(StationMerge {
        station_a,
        station_b,
        merged_at,
    });
}

#[test]
fn every_legacy_builder_migrates_with_every_station_in_place() {
    for (name, project) in builder::all() {
        let legacy = open(&project, &LegacyExtras::default());
        let migrated = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
        if let Err(e) = check(&legacy, &migrated) {
            panic!("{name}: {e}\n{}", migrated.report.summary());
        }
        let r = &migrated.report;
        match name {
            // The split recorded a held gauge: the piece is placed there.
            "held_gauge" => assert_eq!(r.placements_held_gauge, 1, "{name}"),
            // The open demoted the merge torn between two datum pieces: the
            // side line's GPS fix now places its own piece, which sits where
            // the tear left it, off that GPS. A correction holds it there.
            "torn_datum_merge" => {
                assert_eq!(r.corrections_stored, 1, "{name}");
                assert_eq!(r.legacy_merges_opened, 1, "{name}");
            }
            // Every datum piece sits on its GPS: no correction.
            "kitchen_sink" => {
                assert_eq!(r.corrections_stored, 0, "{name}");
                assert_eq!(r.placements_default_gauge, 2, "{name}");
                assert_eq!(r.hand_moves_carried, 1, "{name}");
            }
            _ => {}
        }
    }
}

fn shown(s: &super::StationShown) -> String {
    format!("{} / {}", s.line, s.name)
}

/// The load's own heal is invisible to the verification, which compares with
/// the project it settled: `load_changes` is what names it. Each station goes
/// by the line and name the FILE showed, even where the closure's end now
/// shows the other one.
#[test]
fn the_load_changes_are_named_as_the_file_named_them() {
    let changes = |p: &m::Project| migrated(p).1.extras.load_changes;

    let torn = changes(&builder::torn_datum_merge());
    let [merge] = &torn.merges_opened[..] else {
        panic!("one merge opened: {torn:?}");
    };
    assert_eq!(
        (shown(&merge.a), shown(&merge.b)),
        ("Main / 2".into(), "Side / 0".into())
    );
    // Horizontally by the injected drift, and the two stations' depths differ.
    assert!(merge.apart_m >= 0.5f64.hypot(0.25), "{}", merge.apart_m);
    assert_eq!(torn.max_apart_m(), merge.apart_m);
    assert_eq!(torn.len(), 1, "nothing moved, nothing was merged: {torn:?}");

    let healed = changes(&builder::kitchen_sink());
    let [line] = &healed.lines_moved[..] else {
        panic!("one line moved: {healed:?}");
    };
    assert_eq!(&*line.line, "Loop");
    assert!((line.moved_m - 0.5f64.hypot(0.25)).abs() < 1e-9);
    assert_eq!(healed.len(), 1);

    let promoted = changes(&builder::edited());
    assert_eq!(promoted.closures_merged.len(), 1, "{promoted:?}");
    assert!(promoted.merges_opened.is_empty());

    // A settled file: many merges, nothing for the load to change.
    assert!(changes(&builder::hub(4)).is_empty());
}

/// A name of a hostile file is cleaned and cut where it is first met, so no
/// entry that names the line again scans it again.
#[test]
fn a_huge_name_is_bounded_in_the_load_changes() {
    let mut p = builder::torn_datum_merge();
    p.lines[0].name = Some("\u{1}".repeat(200_000) + &"x".repeat(200_000));
    let changes = migrated(&p).1.extras.load_changes;
    assert_eq!(&*changes.merges_opened[0].a.line, "x".repeat(120));
}

/// Every torn merge is named, and one whose pair already had a loop closure
/// is that closure, once.
#[test]
fn each_torn_merge_becomes_one_named_closure() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0), (90.0, 10.0), (90.0, 10.0)]);
    let gps = |lat, lon| GpsCoordinates::new(lat, lon, 0.0).unwrap();
    p.set_zero_datum(at(main, 0), gps(20.0, -87.0)).unwrap();
    let mut sides = Vec::new();
    for (i, name) in ["East", "West"].into_iter().enumerate() {
        let side = line(&mut p, name, &[(180.0, 5.0), (180.0, 6.0)]);
        p.set_zero_datum(at(side, 0), gps(20.001 + i as f64 * 0.001, -87.0))
            .unwrap();
        sides.push(side);
    }
    // Merged last: placing a datum would re-solve a merge already there.
    for (i, &side) in sides.iter().enumerate() {
        raw_merge(&mut p, at(main, i as u32 + 1), at(side, 2));
    }
    // The first pair also holds a closure an old build left on the merge.
    let closure = m::LoopClosure {
        id: 7,
        station_a: p.key_for_ref(at(sides[0], 2)).unwrap(),
        station_b: p.key_for_ref(at(main, 1)).unwrap(),
        path_length: 0.0,
        misclosure_distance: 0.0,
        error_percentage: 0.0,
        horizontal_misclosure: 0.0,
        vertical_misclosure: 0.0,
        strategy: m::ClosureStrategy::Batch,
        is_aligned: true,
    };
    p.loop_closures.push(closure);

    let (_, out) = migrated(&p);
    let names: Vec<(String, String)> = out
        .extras
        .load_changes
        .merges_opened
        .iter()
        .map(|merge| (shown(&merge.a), shown(&merge.b)))
        .collect();
    assert_eq!(
        names,
        [
            ("Main / 1".to_string(), "East / 2".to_string()),
            ("Main / 2".to_string(), "West / 2".to_string()),
        ]
    );
    assert_eq!(out.project.closures.len(), 2);
    assert_eq!(out.report.merges_collapsed, 0);
    // Nothing moved: both pieces sit where their datums place them.
    assert_eq!(out.report.verification.moved().slots, 0);
    assert!(out.extras.load_changes.lines_moved.is_empty());
}

/// RS 8.3: a merge group is one station that shows the member on the longest
/// line (rule K); the other member is a record naming its line with its own
/// name and comment, nothing joined. Side:0's line now shows the junction,
/// so its name and comment are declared in the notice, which says so even
/// for a comment (U-P1-2).
#[test]
fn a_merge_keeps_the_member_on_the_longest_line() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0), (80.0, 10.0), (70.0, 10.0)]);
    let side = line(&mut p, "Side", &[(180.0, 5.0), (190.0, 5.0)]);
    p.set_station_name(at(main, 2), "Junction").unwrap();
    p.merge_stations(at(side, 0), at(main, 2)).unwrap();
    let key = p.key_for_ref(at(main, 2)).unwrap();
    p.station_comments.insert(key, "sump".to_string());
    let key = p.key_for_ref(at(side, 0)).unwrap();
    p.station_comments.insert(key, "low air".to_string());
    let (legacy, out) = migrated(&p);

    let j = station(&out.project, main, 2);
    assert_eq!(j, station(&out.project, side, 0));
    let s = &out.project.stations[&j];
    let ids = &legacy.project.station_ids;
    let id_of = |sr| ids[&legacy.project.key_for_ref(sr).unwrap()];
    assert_eq!(s.id, id_of(at(main, 2)));
    assert_eq!(s.name, "Junction");
    assert_eq!(s.comment.as_deref(), Some("sump"), "never joined");
    assert_eq!(s.archived.len(), 1);
    assert_eq!(s.archived[0].id, id_of(at(side, 0)));
    assert_eq!(s.archived[0].name, "0");
    assert_eq!(s.archived[0].comment.as_deref(), Some("low air"));
    assert_eq!(s.archived[0].lines, vec![side]);
    assert_eq!(s.archived[0].into, None, "under the kept member (RS-FX4)");
    let r = &out.report;
    assert_eq!(
        (r.merges_collapsed, r.members_archived, r.kept_by_length),
        (1, 1, 0)
    );
    let changes = &out.extras.changes;
    assert_eq!(changes.names.len(), 1);
    let change = &changes.names[0];
    assert_eq!(
        (
            change.line.as_str(),
            change.from.as_str(),
            change.to.as_str()
        ),
        ("Side", "0", "Junction")
    );
    assert!(!change.lettered);
    assert_eq!(change.kept_line.as_deref(), Some("Main"));
    assert_eq!(changes.comments_hidden.len(), 1);
    assert_eq!(changes.comments_hidden[0].line, "Side");
    assert_eq!(changes.comments_hidden[0].station, "0");
    assert_eq!((r.shown_as_other, r.comments_hidden), (1, 1));
}

/// Rule K decides, not the map's label: Side is the longer line, so the
/// junction takes Side:0's identity (its Station ID, name and comment) and
/// Main:2's own identity is the record naming Main. Ids name the identities
/// they named in 0.6.0. Main then shows the junction as "0" with Side's dot
/// beside its own "0", which keeps its name (RS-FX5: a foreign slot counts
/// for no uniqueness).
#[test]
fn a_merge_on_a_longer_side_line_keeps_that_member() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0), (80.0, 10.0), (70.0, 10.0)]);
    let side = line(&mut p, "Side", &[(180.0, 20.0), (190.0, 20.0)]);
    p.set_station_name(at(main, 2), "Junction").unwrap();
    p.merge_stations(at(side, 0), at(main, 2)).unwrap();
    let key = p.key_for_ref(at(main, 2)).unwrap();
    p.station_comments.insert(key, "sump".to_string());
    let (legacy, out) = migrated(&p);

    let j = station(&out.project, main, 2);
    let s = &out.project.stations[&j];
    let ids = &legacy.project.station_ids;
    let id_of = |sr| ids[&legacy.project.key_for_ref(sr).unwrap()];
    assert_eq!(j, id_of(at(side, 0)), "the node takes the kept member's id");
    assert_eq!(s.name, "0");
    assert_eq!(s.comment, None, "Side:0 had none");
    assert_eq!(s.archived.len(), 1);
    assert_eq!(s.archived[0].id, id_of(at(main, 2)));
    assert_eq!(s.archived[0].name, "Junction");
    assert_eq!(s.archived[0].comment.as_deref(), Some("sump"));
    assert_eq!(s.archived[0].lines, vec![main]);
    assert_eq!(out.report.kept_by_length, 1);
    let names: Vec<(&str, &str, &str)> = out
        .extras
        .changes
        .names
        .iter()
        .map(|c| (c.line.as_str(), c.from.as_str(), c.to.as_str()))
        .collect();
    // Main now shows the junction as "0" too (dotted); Main's own "0" stays.
    assert_eq!(names, [("Main", "Junction", "0")]);
    assert_eq!(out.extras.changes.lettered(), 0);
    assert_eq!(out.extras.changes.comments_hidden[0].line, "Main");
}

/// Two members with the same name: nothing is shown under another name, but
/// the archived member's own comment is hidden, and the notice says so
/// (U-P1-2).
#[test]
fn a_hidden_comment_is_declared_even_when_the_names_match() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0), (80.0, 10.0), (70.0, 10.0)]);
    let side = line(&mut p, "Side", &[(180.0, 5.0), (190.0, 5.0)]);
    p.set_station_name(at(side, 0), "2").unwrap();
    p.merge_stations(at(side, 0), at(main, 2)).unwrap();
    let key = p.key_for_ref(at(side, 0)).unwrap();
    p.station_comments.insert(key, "line tied off".to_string());
    let (_, out) = migrated(&p);
    let changes = &out.extras.changes;
    assert!(changes.names.is_empty());
    assert_eq!(changes.comments_hidden.len(), 1);
    assert_eq!(changes.comments_hidden[0].line, "Side");
    let j = station(&out.project, main, 2);
    assert_eq!(
        out.project.stations[&j].archived[0].comment.as_deref(),
        Some("line tied off")
    );
}

/// RS 8.3: Main:2 is named "2" and so is Side:2. Once Side:0 joins Main:2 on
/// the longer Main, the junction shows "2" on both lines and Side:0 is a
/// record naming Side. Side shows the junction's "2" with Main's dot, and
/// its own "2" keeps its name beside it (RS-FX5): the notice lists the one
/// slot shown as another station and no letter.
#[test]
fn a_junction_shows_its_kept_name_on_every_line() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0), (80.0, 10.0), (70.0, 10.0)]);
    let side = line(&mut p, "Side", &[(180.0, 5.0), (190.0, 5.0), (200.0, 5.0)]);
    p.merge_stations(at(side, 0), at(main, 2)).unwrap();
    let (_, out) = migrated(&p);
    let j = station(&out.project, main, 2);
    let s = &out.project.stations[&j];
    assert_eq!(s.name, "2");
    assert_eq!(s.archived.len(), 1);
    assert_eq!(s.archived[0].name, "0");
    assert_eq!(s.archived[0].lines, vec![side], "Side's own station there");
    assert_eq!(out.project.shown_name(j), Some("2"));
    assert_eq!(
        out.project.stations[&station(&out.project, side, 2)].name,
        "2"
    );
    assert_eq!(out.project.validate(), Vec::new());
    let changes = &out.extras.changes;
    assert_eq!(out.report.names_changed, changes.names.len());
    assert_eq!((changes.shown_as_other(), changes.lettered()), (1, 0));
    assert_eq!(out.report.stations_renamed, 0);
}

/// A merged member whose Station ID is unusable (out of range: the frozen
/// reader heals such ids, so the loaded project is edited here) is still
/// archived: its record gets a fresh id, minted after every station's, so
/// the stations keep the ids they had.
#[test]
fn a_member_without_a_usable_id_is_archived_under_a_fresh_id() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0), (80.0, 10.0), (70.0, 10.0)]);
    let side = line(&mut p, "Side", &[(180.0, 5.0), (190.0, 5.0), (200.0, 5.0)]);
    p.merge_stations(at(side, 0), at(main, 2)).unwrap();
    let mut legacy = open(&p, &LegacyExtras::default());
    let key = legacy.project.key_for_ref(at(side, 0)).unwrap();
    legacy
        .project
        .station_ids
        .insert(key, crate::models::MAX_STATION_ID + 7);
    let out = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
    if let Err(e) = check(&legacy, &out) {
        panic!("{e}\n{}", out.report.summary());
    }
    let j = station(&out.project, main, 2);
    let s = &out.project.stations[&j];
    assert_eq!(out.report.station_ids_dropped, 1);
    assert_eq!(out.report.record_ids_minted, 1);
    assert_eq!(s.archived.len(), 1);
    assert_eq!(s.archived[0].name, "0");
    assert_eq!(s.archived[0].lines, vec![side]);
    let highest_station = out.project.stations.keys().max().copied().unwrap();
    assert!(
        s.archived[0].id > highest_station,
        "minted after every station"
    );
    assert_eq!(out.project.shown_name(j), Some("2"));
}

/// RS-FX5: Side's first station is named "5" and Side joins Main:5 further
/// along, on the longer Main. Side shows the junction "5" with Main's dot
/// beside its own "5": a foreign slot counts for no uniqueness, so nothing
/// is lettered (before RS-FX5, rule L lettered Side's own "5", never the
/// junction, which chain order would have).
#[test]
fn a_dotted_junction_letters_nothing() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0); 6]);
    let side = line(&mut p, "Side", &[(180.0, 5.0), (190.0, 5.0), (200.0, 5.0)]);
    p.set_station_name(at(side, 0), "5").unwrap();
    p.merge_stations(at(side, 2), at(main, 5)).unwrap();
    let (_, out) = migrated(&p);
    let j = station(&out.project, main, 5);
    assert_eq!(j, station(&out.project, side, 2));
    assert_eq!(out.project.stations[&j].name, "5");
    assert_eq!(
        out.project.stations[&station(&out.project, side, 0)].name,
        "5"
    );
    assert!(!out
        .project
        .is_native_slot(crate::models::StationRef::new(side, 2)));
    assert_eq!(out.report.stations_renamed, 0);
    assert_eq!(out.project.validate(), Vec::new());
}

/// RS-FX5, a native repeat: a crafted 0.6.0 file naming two stations of a
/// line alike (0.6.0's own rename refused it). The 0.6.0 load letters one of
/// them as 0.6.0 showed it, so the line already shows every name once by
/// its own stations; the migration keeps what 0.6.0 showed and its rule L
/// has nothing left to letter (on a migrated survey it fires only where
/// native slots repeat a name, which a 0.6.0 line cannot).
#[test]
fn a_name_0_6_0_repeated_is_shown_as_0_6_0_showed_it() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0); 4]);
    let key = p.key_for_ref(at(main, 3)).unwrap();
    p.station_names.insert(key, "1".to_string());
    let (legacy, out) = migrated(&p);
    let ids = &legacy.project.station_ids;
    let id_of = |sr| ids[&legacy.project.key_for_ref(sr).unwrap()];
    for index in [1, 3] {
        let shown_by_0_6_0 = legacy.project.station_name_at(at(main, index)).unwrap();
        assert_eq!(
            out.project.stations[&id_of(at(main, index))].name,
            shown_by_0_6_0
        );
    }
    let names: Vec<&str> = [1, 3]
        .iter()
        .map(|&i| out.project.stations[&id_of(at(main, i))].name.as_str())
        .collect();
    assert_ne!(names[0], names[1], "{names:?}");
    assert_eq!(out.report.stations_renamed, 0);
    assert_eq!(out.extras.changes.lettered(), 0);
    assert_eq!(out.project.validate(), Vec::new());
}

/// RS 8.3: a 0.6.0 loop closure shows its two ends as one station: the end
/// on the longer line is kept, the other end's slot shows it (its own name
/// declared in the notice), and its own identity is untouched.
#[test]
fn a_loop_closure_shows_the_end_on_the_longest_line() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0), (0.0, 10.0), (270.0, 10.0)]);
    let side = line(&mut p, "Side", &[(0.0, 4.0)]);
    p.merge_stations(at(side, 0), at(main, 0)).unwrap();
    p.set_station_name(at(side, 1), "S1").unwrap();
    p.create_loop_closure(at(side, 1), at(main, 3), OldStrategy::Batch)
        .unwrap();
    let (_, out) = migrated(&p);
    let c = *out.project.closures.last().unwrap();
    let (side_end, main_end) = (
        station(&out.project, side, 1),
        station(&out.project, main, 3),
    );
    assert_eq!((c.a, c.b), (side_end, main_end));
    assert_eq!(c.archived, Some(crate::models::survey::ClosureEnd::A));
    assert_eq!(out.project.shown(side_end), main_end);
    assert_eq!(
        out.project.stations[&side_end].name, "S1",
        "kept, not shown"
    );
    assert_eq!(out.report.closures_archived, 1);
    let names: Vec<(&str, &str, &str, Option<&str>)> = out
        .extras
        .changes
        .names
        .iter()
        .map(|n| {
            (
                n.line.as_str(),
                n.from.as_str(),
                n.to.as_str(),
                n.kept_line.as_deref(),
            )
        })
        .collect();
    assert_eq!(names, [("Side", "S1", "3", Some("Main"))]);
}

/// C1 in list order: a station two closures would archive is archived by the
/// first; the second shows both ends by their own names and the notice lists
/// it (never archiving its other end instead, U-P2-11).
#[test]
fn a_second_closure_on_an_archived_end_keeps_both_names() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0), (0.0, 10.0), (270.0, 10.0)]);
    let east = line(&mut p, "East", &[(90.0, 8.0), (0.0, 8.0)]);
    let side = line(&mut p, "Side", &[(0.0, 2.0)]);
    p.merge_stations(at(east, 0), at(main, 0)).unwrap();
    p.merge_stations(at(side, 0), at(main, 0)).unwrap();
    p.create_loop_closure(at(side, 1), at(main, 3), OldStrategy::Batch)
        .unwrap();
    p.create_loop_closure(at(side, 1), at(east, 2), OldStrategy::Batch)
        .unwrap();
    let (_, out) = migrated(&p);
    let archived: Vec<_> = out.project.closures.iter().map(|c| c.archived).collect();
    assert_eq!(
        archived[archived.len() - 2..],
        [Some(crate::models::survey::ClosureEnd::A), None],
        "Side:1 is archived once, by the first closure"
    );
    assert_eq!(
        (out.report.closures_archived, out.report.closures_keep_both),
        (1, 1)
    );
    assert_eq!(out.extras.changes.closures_keep_both.len(), 1);
}

#[test]
fn a_merge_closing_a_cycle_becomes_a_tie_at_the_front() {
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0), (0.0, 10.0), (270.0, 10.0)]);
    let b = line(&mut p, "B", &[(0.0, 10.0), (90.0, 3.0)]);
    p.create_loop_closure(at(a, 0), at(a, 3), OldStrategy::Batch)
        .unwrap();
    p.merge_stations(at(b, 0), at(a, 1)).unwrap();
    // A second merge between the same two lines: a cycle the old cascade
    // leaves torn (B's end is not where A:2 is).
    raw_merge(&mut p, at(b, 2), at(a, 2));
    let (_, out) = migrated(&p);
    assert_eq!(out.report.merges_collapsed, 1);
    assert_eq!(out.report.merges_demoted_cycle, 1);
    let first = out.project.closures[0];
    assert_eq!(first.strategy, ClosureStrategy::Tie);
    let ends = [station(&out.project, b, 2), station(&out.project, a, 2)];
    assert_eq!([first.a, first.b], ends);
    assert_eq!(first.a_via, Some(b));
    assert_eq!(first.b_via, Some(a));
    // The user's closure keeps its id, after the tie.
    assert_eq!(out.project.closures[1].strategy, ClosureStrategy::Batch);
}

#[test]
fn the_merge_the_old_cascade_left_torn_is_the_one_demoted() {
    // Three lines in a merge cycle, the merges listed C~B, B~A, C~A. The
    // 0.6.0 cascade starts at A (the lowest line) and walks A's merges: it
    // aligns B through B~A and C through C~A, and leaves C~B torn, although
    // C~B is first in the list. Taking the merges in list order would keep
    // C~B and move C by the loop's misclosure.
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0), (90.0, 10.0)]);
    let b = line(&mut p, "B", &[(0.0, 10.0)]);
    let c = line(&mut p, "C", &[(0.0, 10.0), (90.0, 7.5)]);
    raw_merge(&mut p, at(c, 2), at(b, 1));
    raw_merge(&mut p, at(b, 0), at(a, 1));
    raw_merge(&mut p, at(c, 0), at(a, 2));
    let (_, out) = migrated(&p);
    assert_eq!(out.report.merges_collapsed, 2);
    assert_eq!(out.report.merges_demoted_cycle, 1);
    let tie = out.project.closures[0];
    assert_eq!(tie.strategy, ClosureStrategy::Tie);
    assert_eq!(
        [tie.a, tie.b],
        [station(&out.project, c, 2), station(&out.project, b, 1)]
    );
    assert_eq!(station(&out.project, b, 0), station(&out.project, a, 1));
    assert_eq!(station(&out.project, c, 0), station(&out.project, a, 2));
    // D10: nothing here was eligible, so 0.6.0 showed this survey measured
    // in the Closures Computed View, with C~B 17.5 m apart. The `Tie` is
    // eligible: the view now pulls it together. Reported, not hidden.
    let AdjustedCheck::Compared(view) = &out.report.verification.adjusted else {
        panic!("the Computed View was compared");
    };
    let solved = view.expected[&ExpectedClass::TieSolved];
    assert!(
        solved.slots > 0 && solved.slots < out.report.slots,
        "the gauge stays: {solved:?}"
    );
    assert!(
        solved.max_displacement_m > 1.0 && solved.max_displacement_m < 17.5,
        "{solved:?}"
    );
    assert!(view.mismatches.is_empty() && view.failure_mismatches.is_empty());
    assert!(out.report.verification.is_clean());
}

/// A declared Computed View class explains a difference only as large as the
/// migrated solve can move anything in its component (review finding
/// D-migration-upgrade-7): here the torn C~B tie of 17.5 m is the only
/// misclosure, so a solver regression that moves the whole view a kilometre
/// is a mismatch, not `TieSolved`. A regression smaller than the misclosures
/// stays inside the class: the bound is the maximum principle, not a
/// prediction. Injection: drop the bound from `verify_adjusted` (accept any
/// magnitude, as before) and the kilometre is explained.
#[test]
fn a_declared_class_never_explains_more_than_the_component_can_move() {
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0), (90.0, 10.0)]);
    let b = line(&mut p, "B", &[(0.0, 10.0)]);
    let c = line(&mut p, "C", &[(0.0, 10.0), (90.0, 7.5)]);
    raw_merge(&mut p, at(c, 2), at(b, 1));
    raw_merge(&mut p, at(b, 0), at(a, 1));
    raw_merge(&mut p, at(c, 0), at(a, 2));
    let legacy = open(&p, &LegacyExtras::default());
    let view = |shift_m: f64| {
        super::verify::INJECTED_SHIFT_M.with(|s| s.set(shift_m));
        let out = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
        super::verify::INJECTED_SHIFT_M.with(|s| s.set(0.0));
        let AdjustedCheck::Compared(view) = out.report.verification.adjusted else {
            panic!("the Computed View was compared");
        };
        view
    };

    let honest = view(0.0);
    assert!(honest.mismatches.is_empty(), "{:?}", honest.mismatches);
    assert!(honest.expected.contains_key(&ExpectedClass::TieSolved));

    let regressed = view(1000.0);
    assert!(
        !regressed.mismatches.is_empty(),
        "a kilometre is not a torn tie of 17.5 m: {:?}",
        regressed.expected
    );
    assert!(regressed
        .mismatches
        .iter()
        .all(|m| m.displacement_m > 900.0));

    let small = view(1.0);
    assert!(small.mismatches.is_empty(), "{:?}", small.mismatches);
}

#[test]
fn same_line_self_and_repeated_merges() {
    let mut p = project();
    let a = line(
        &mut p,
        "A",
        &[(90.0, 10.0), (0.0, 10.0), (270.0, 10.0), (180.0, 4.0)],
    );
    let b = line(&mut p, "B", &[(45.0, 3.0)]);
    p.merge_stations(at(b, 0), at(a, 2)).unwrap();
    raw_merge(&mut p, at(a, 0), at(a, 3));
    raw_merge(&mut p, at(a, 1), at(a, 1));
    raw_merge(&mut p, at(b, 0), at(a, 2));
    let (_, out) = migrated(&p);
    let r = &out.report;
    assert_eq!(r.merges_collapsed, 1);
    assert_eq!(r.merges_demoted_same_line, 1);
    assert_eq!(r.merges_dropped_self, 1);
    assert_eq!(r.merges_dropped_redundant, 1);
    // The same-line tie keeps the two stations' depths averaged (Z checked
    // to 1e-9 m by `check`).
    let tie = out.project.closures[0];
    assert_eq!(tie.strategy, ClosureStrategy::Tie);
    assert_eq!(tie.a_via, tie.b_via);
}

#[test]
fn an_aligned_non_move_closure_becomes_a_tie_and_a_snap_stays_a_snap() {
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0), (0.0, 10.0), (270.0, 10.0)]);
    let c = p
        .create_loop_closure(at(a, 0), at(a, 3), OldStrategy::Batch)
        .unwrap();
    // A destructive adjust stamped it aligned; 0.6.0 trusts the stamp.
    if let Some(stored) = p.loop_closures.iter_mut().find(|x| x.id == c.id) {
        stored.is_aligned = true;
    }
    // A resurvey of A's first two legs, snapped onto A:2.
    let bypass = line(&mut p, "Bypass", &[(90.0, 10.0), (0.0, 10.0)]);
    p.merge_stations(at(bypass, 0), at(a, 0)).unwrap();
    p.create_loop_closure(at(bypass, 2), at(a, 2), OldStrategy::Move)
        .unwrap();
    let (legacy, out) = migrated(&p);
    assert_eq!(out.report.aligned_closures_to_tie, 1);
    let strategies: BTreeMap<u64, ClosureStrategy> = out
        .project
        .closures
        .iter()
        .map(|x| (x.id, x.strategy))
        .collect();
    assert_eq!(strategies[&c.id], ClosureStrategy::Tie);
    let snap = legacy
        .project
        .loop_closures
        .iter()
        .find(|x| x.strategy == OldStrategy::Move)
        .unwrap();
    assert!(snap.is_aligned);
    assert_eq!(strategies[&snap.id], ClosureStrategy::Move);
    let positions = out.project.raw_positions();
    let migrated_snap = out
        .project
        .closures
        .iter()
        .find(|x| x.id == snap.id)
        .unwrap();
    assert!(out.project.closure_is_aligned(&positions, migrated_snap));
}

#[test]
fn datum_pieces_hold_their_legacy_positions_off_gps_and_off_origin() {
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0), (0.0, 10.0)]);
    let b = line(&mut p, "B", &[(180.0, 10.0)]);
    let free = line(&mut p, "Free", &[(30.0, 5.0)]);
    p.set_zero_datum(at(a, 0), GpsCoordinates::new(20.5, -87.3, 0.0).unwrap())
        .unwrap();
    p.set_zero_datum(at(b, 1), GpsCoordinates::new(20.501, -87.299, 0.0).unwrap())
        .unwrap();
    // The frame piece off the origin and B's piece off its GPS: an older
    // build could leave both, and the 0.6.0 load keeps them where they are.
    p.adjust_rigid_group_offsets(a, 12.5, -3.25);
    p.adjust_rigid_group_offsets(b, -40.0, 7.5);
    p.adjust_rigid_group_offsets(free, 100.0, 50.0);
    let (legacy, out) = migrated(&p);
    assert_eq!(out.report.corrections_stored, 2);
    let frame = out.project.datums[0].correction.unwrap();
    let held = legacy.raw_positions[&stalagmight_legacy::Slot {
        line_id: a,
        station_index: 0,
    }];
    assert!((frame[0] - held[0]).abs() < 1e-12 && (frame[1] - held[1]).abs() < 1e-12);
    assert!(out.project.datums[1].correction.is_some());
    assert_eq!(out.project.placements.len(), 1);
    assert_eq!(out.report.placements_default_gauge, 1);
    let placement = out.project.placements[0];
    assert_eq!(placement.station, station(&out.project, free, 0));
    assert_eq!((placement.x, placement.y), (100.0, 50.0));
}

#[test]
fn hand_moves_stay_on_their_own_line_even_when_merged_members_differ() {
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0), (90.0, 10.0)]);
    let b = line(&mut p, "B", &[(0.0, 5.0)]);
    for (sr, offset) in [(at(a, 1), (1.0, 0.0, 0.5)), (at(b, 0), (0.0, 2.0, -1.0))] {
        let key = p.key_for_ref(sr).unwrap();
        p.station_offsets.insert(key, offset);
    }
    p.merge_stations(at(b, 0), at(a, 1)).unwrap();
    let (_, out) = migrated(&p);
    let j = station(&out.project, a, 1);
    assert_eq!(out.project.line(a).unwrap().hand(j), [1.0, 0.0, 0.5]);
    assert_eq!(out.project.line(b).unwrap().hand(j), [0.0, 2.0, -1.0]);
    assert_eq!(out.report.hand_moves_carried, 2);
}

#[test]
fn an_orphan_closure_promoted_by_the_load_is_one_station() {
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0)]);
    let b = line(&mut p, "B", &[(0.0, 10.0)]);
    p.adjust_rigid_group_offsets(b, 3.0, 4.0);
    let (ka, kb) = (
        p.key_for_ref(at(a, 1)).unwrap(),
        p.key_for_ref(at(b, 0)).unwrap(),
    );
    p.loop_closures.push(m::LoopClosure {
        id: 0,
        station_a: ka,
        station_b: kb,
        path_length: 0.0,
        misclosure_distance: 0.0,
        error_percentage: 0.0,
        horizontal_misclosure: 0.0,
        vertical_misclosure: 0.0,
        strategy: OldStrategy::Batch,
        is_aligned: false,
    });
    let (_, out) = migrated(&p);
    assert_eq!(out.report.legacy_merges_created, 1);
    assert_eq!(station(&out.project, a, 1), station(&out.project, b, 0));
    assert!(out.project.closures.is_empty());
}

#[test]
fn shot_uuids_and_ignores_follow_every_legacy_rule() {
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0), (0.0, 10.0)]);
    let b = line(&mut p, "B", &[(0.0, 5.0), (10.0, 6.0)]);
    let long = "x".repeat(200);
    p.lines[1].shots[1].uuid = Some(long.clone());
    let shot = |p: &m::Project, line: usize, i: usize| p.lines[line].shots[i].clone();
    let ignore = |s: &m::Shot, line: LineId, code: &str, uuid: Option<String>| ResolvedWarning {
        line_id: line,
        shot_id: s.id,
        warning_code: code.to_string(),
        resolved_at: DateTime::from_timestamp(1_700_000_000, 0).unwrap(),
        resolved_comment: None,
        shot_uuid: uuid,
    };
    let (a0, b0, b1) = (shot(&p, 0, 0), shot(&p, 1, 0), shot(&p, 1, 1));
    let extras = LegacyExtras {
        resolved_warnings: vec![
            ignore(&a0, a, "SHORT_SHOT", a0.uuid.clone()),
            // Stored under line B but naming A's shot (a split or combine
            // moved it): it lands on A's shot, which the first row already
            // ignores, so it is dropped as a repeat.
            ignore(&b0, b, "SHORT_SHOT", a0.uuid.clone()),
            // A pre-v8 row on a shot whose uuid the file lacks (pre-v6): the
            // load cannot back-fill it, so it is matched by session shot id.
            ignore(&b0, b, "LONG_SHOT", None),
            // Its shot's uuid is too long for the new model: re-keyed.
            ignore(&b1, b, "SHORT_SHOT", Some(long.clone())),
            // A shot that does not exist: dropped.
            ignore(&b1, b, "LONG_SHOT", Some("gone".to_string())),
        ],
        display_settings: BTreeMap::from([("k".to_string(), "v".to_string())]),
        ..LegacyExtras::default()
    };
    let b0_uuid = b0.uuid.unwrap();
    let bytes = edit_sqlite(&write_v18(&p, &extras).unwrap(), |conn| {
        conn.execute("UPDATE shots SET uuid = NULL WHERE uuid = ?1", [&b0_uuid])
            .unwrap();
    });
    let legacy = open_bytes(&bytes, &OpenOptions::default()).unwrap();
    let out = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
    check(&legacy, &out).unwrap();
    let r = &out.report;
    assert_eq!(r.shot_uuids_minted, 1);
    assert_eq!(r.legacy_derived_shot_uuids, 1);
    let minted = out.project.lines()[1].shots[1].uuid.clone();
    assert_ne!(minted, long);
    assert!(minted.len() <= 128);
    assert_eq!(
        (r.ignores_kept, r.ignores_rekeyed, r.ignores_dropped),
        (1, 2, 2)
    );
    let keys: Vec<(&str, &str)> = out
        .extras
        .ignored_warnings
        .iter()
        .map(|w| (w.shot.as_str(), w.code.as_str()))
        .collect();
    let b0_uuid = out.project.lines()[1].shots[0].uuid.as_str();
    assert_eq!(
        keys,
        vec![
            (out.project.lines()[0].shots[0].uuid.as_str(), "SHORT_SHOT"),
            (b0_uuid, "LONG_SHOT"),
            (minted.as_str(), "SHORT_SHOT"),
        ]
    );
    assert_eq!(out.extras.display_settings, extras.display_settings);
}

#[test]
fn history_is_dropped_and_said_so() {
    let mut p = project();
    line(&mut p, "A", &[(90.0, 10.0)]);
    let options = WriteOptions {
        undo_rows: vec![("{}".to_string(), "{}".to_string(), None)],
        ..WriteOptions::default()
    };
    let bytes = write_v18_with(&p, &LegacyExtras::default(), &options).unwrap();
    let out = migrate_bytes(&bytes).unwrap();
    assert!(out.had_history);
    assert_eq!(out.report.history_rows_dropped, 1);
    assert!(matches!(
        &out.report.verification.adjusted,
        AdjustedCheck::Compared(a) if a.slots_checked == 2 && a.mismatches.is_empty()
    ));
}

#[test]
fn a_non_sqlite_input_is_refused_with_a_printable_class() {
    let error = migrate_bytes(b"{\"format\":\"stalx\",\"version\":2}").unwrap_err();
    assert_eq!(error.class(), "legacy-not-sqlite");
}

#[test]
fn the_speleodb_link_and_validation_state_are_carried() {
    let mut p = project();
    line(&mut p, "A", &[(90.0, 10.0)]);
    let extras = LegacyExtras {
        speleo_link: Some(m::SpeleoLink {
            endpoint: "https://example.invalid".to_string(),
            project_id: "00000000-0000-4000-8000-000000000002".to_string(),
            project_name: "Synthetic".to_string(),
            base_commit_sha: Some("0123456789abcdef0123456789abcdef01234567".to_string()),
            has_unpushed_edits: true,
            last_edit_at: Some("2026-01-02T03:04:05Z".to_string()),
            last_verify_at: None,
            undo_mode: Some(m::UndoMode::Disabled),
        }),
        speleo_undo_chain: Some("89abcdef0123456789abcdef0123456789abcdef".to_string()),
        speleo_undo_watermark: Some("2026-01-01T00:00:00Z".to_string()),
        ..LegacyExtras::default()
    };
    let legacy = open(&p, &extras);
    let out = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
    let link = out.extras.speleo_link.as_ref().unwrap();
    assert_eq!(link.project_id, "00000000-0000-4000-8000-000000000002");
    assert_eq!(link.undo_mode, Some(crate::models::UndoMode::Disabled));
    assert!(link.has_unpushed_edits);
    assert_eq!(out.extras.speleo_undo_chain, extras.speleo_undo_chain);
    assert_eq!(
        out.extras.speleo_undo_watermark,
        extras.speleo_undo_watermark
    );
    // The 0.6.0 save always writes the thresholds it holds.
    assert!(out.extras.validation_stored);
}

#[test]
fn a_non_finite_reading_in_the_file_is_already_sanitised_by_the_legacy_load() {
    // The 0.6.0 reader zeroes a non-finite shot reading on load (the
    // migration's own sanitising and its `LegacyNotFinite` class are a
    // second line that a file cannot reach through the frozen reader).
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0), (0.0, 10.0), (270.0, 10.0)]);
    let bytes = edit_sqlite(&write_v18(&p, &LegacyExtras::default()).unwrap(), |conn| {
        conn.execute(
            "UPDATE shots SET length = 9e999 WHERE sequence_order = 1",
            [],
        )
        .unwrap();
    });
    let legacy = open_bytes(&bytes, &OpenOptions::default()).unwrap();
    assert_eq!(legacy.project.lines[0].shots[1].length, 0.0);
    let out = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
    check(&legacy, &out).unwrap();
    assert_eq!(out.report.numbers_sanitized, 0);
    assert_eq!(out.project.line(a).unwrap().shots[1].length, 0.0);
    assert!(out.report.verification.expected.is_empty());
}

/// A merge row whose A end lies past its line's last station: an older
/// build could leave one. 0.6.0 still joins the two lines through it for
/// datum roles (and seeding), but never for geometry.
fn dangling_merge_row(bytes: &[u8], a: LineId, b: LineId) -> Vec<u8> {
    edit_sqlite(bytes, |conn| {
        conn.execute(
            "INSERT INTO station_merges (station_a_section, station_a_index, \
             station_b_section, station_b_index, merged_at) \
             VALUES (?1, 999, ?2, 0, '2023-11-14T22:13:20+00:00')",
            [a, b],
        )
        .unwrap();
    })
}

#[test]
fn a_fix_that_a_dangling_merge_row_held_places_its_own_piece_and_is_counted() {
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0), (0.0, 10.0)]);
    let b = line(&mut p, "B", &[(0.0, 10.0), (90.0, 10.0)]);
    p.set_zero_datum(at(a, 0), GpsCoordinates::new(20.5, -87.3, 0.0).unwrap())
        .unwrap();
    p.set_zero_datum(at(b, 1), GpsCoordinates::new(20.501, -87.299, 0.0).unwrap())
        .unwrap();
    let bytes = dangling_merge_row(&write_v18(&p, &LegacyExtras::default()).unwrap(), a, b);
    let legacy = open_bytes(&bytes, &OpenOptions::default()).unwrap();
    // 0.6.0: datum 1 is a GPS fix mid-line, so not an entrance.
    assert_eq!(
        legacy.project.datum_entrances(),
        vec![Some(true), Some(false)]
    );
    let out = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
    let r = &out.report;
    assert_eq!(r.merges_dropped_dangling, 1);
    // Datum 1 now places B's piece, held where 0.6.0 showed it; as a
    // placement datum it is an entrance, which no override can undo.
    assert!(out.project.placement_datums().contains(&Some(1)));
    assert_eq!(r.datum_roles_changed, 1);
    assert_eq!(r.entrance_overrides_written, 0);
    assert_eq!(out.project.datums[1].entrance, None);
    assert!(r.verification.is_clean(), "{}", r.summary());
    assert_eq!(r.verification.moved().slots, 0);
}

#[test]
fn a_datum_whose_gps_is_not_a_number_is_dropped_and_its_piece_held() {
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0), (0.0, 10.0)]);
    p.set_zero_datum(at(a, 0), GpsCoordinates::new(20.5, -87.3, 0.0).unwrap())
        .unwrap();
    p.adjust_rigid_group_offsets(a, 4.0, -2.0);
    let bytes = edit_sqlite(&write_v18(&p, &LegacyExtras::default()).unwrap(), |conn| {
        // SQLite stores 1e999 as +Inf; the 0.6.0 reader loads it as is.
        conn.execute("UPDATE zero_datums SET latitude = 1e999", [])
            .unwrap();
    });
    let legacy = open_bytes(&bytes, &OpenOptions::default()).unwrap();
    assert!(legacy.project.zero_datums[0].gps.latitude.is_infinite());
    let out = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
    assert_eq!(out.report.datums_dropped_invalid, 1);
    assert!(out.project.datums.is_empty());
    assert_eq!(out.project.placements.len(), 1);
    assert!(
        out.report.verification.is_clean(),
        "{}",
        out.report.summary()
    );
    assert_eq!(out.report.verification.max_xy_m, 0.0);
}

#[test]
fn a_drift_the_old_load_never_resolved_is_collapsed_and_reported_as_a_move() {
    // C hangs off B; C's stored offset drifted 5 m. A merge row from A that
    // does not resolve makes A the seed of {A, B, C}, so the 0.6.0 cascade
    // never reaches B or C and shows the merge torn by 5 m. One station
    // cannot be in two places: C moves, and the report says so.
    let mut p = project();
    let a = line(&mut p, "A", &[(90.0, 10.0)]);
    let b = line(&mut p, "B", &[(0.0, 10.0), (0.0, 10.0)]);
    let c = line(&mut p, "C", &[(90.0, 10.0)]);
    p.merge_stations(at(c, 0), at(b, 1)).unwrap();
    p.adjust_line_offset(c, 5.0, 0.0);
    let bytes = dangling_merge_row(&write_v18(&p, &LegacyExtras::default()).unwrap(), a, b);
    let legacy = open_bytes(&bytes, &OpenOptions::default()).unwrap();
    let out = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
    let r = &out.report;
    assert_eq!(r.merges_collapsed_torn, 1);
    assert!((r.merges_collapsed_torn_max_m - 5.0).abs() < 1e-9);
    let v = &r.verification;
    assert!(v.is_clean(), "an expected class, not a mismatch");
    let moved = v.moved();
    assert_eq!(moved.slots, 2, "both stations of C");
    assert!((moved.max_displacement_m - 5.0).abs() < 1e-9);
}

/// 0.6.0's Delete Shot + Split on the frozen model, step for step as
/// release/0.6.0's `execute_delete_shot_and_split` ran it: truncate the line
/// before the shot, a new line from the shots after it at the deleted shot's
/// end, re-key every reference into the second half, hold the components'
/// gauges, the orphan-closure sweep, the datum layout, then the geometry
/// reconcile. Returns the sweep's conversions and the new line.
fn legacy_delete_shot_and_split(p: &mut m::Project, line: LineId, pos: usize) -> (usize, LineId) {
    let datums_before = p.datum_layout();
    let l = p.get_line(line).unwrap();
    let shot_id = l.shots[pos].id;
    let (pos, before, after) = l.split_shots_at(shot_id).unwrap();
    let deleted = l.shots[pos].to_shot_data();
    let (color, direction, quality) = (l.color.clone(), l.direction, l.quality);
    let azimuth_reference = l.azimuth_reference;
    let orientation = p.cut_orientation(line);
    let gauges = p.hold_component_gauges(&[line]);
    let reference = p.azimuth_reference_for_id(line);
    let split_station = (pos + 1) as u32;
    let original_count = l.shots.len() as u32 + 1;
    let old_refs: Vec<Option<StationRef>> = {
        let mut out = Vec::new();
        p.for_each_station_ref(|_, key| out.push(p.resolve_key(&key)));
        out
    };
    p.get_line_mut(line).unwrap().shots.truncate(pos);
    let (mut bx, mut by) = (0.0, 0.0);
    for data in before.iter().chain(std::iter::once(&deleted)) {
        let shot = m::Shot::new(0, data.clone());
        let azimuth = shot.average_azimuth_true_rad(reference);
        bx += shot.horizontal_length() * azimuth.sin();
        by += shot.horizontal_length() * azimuth.cos();
    }
    let (ox, oy) = p.line_offset(line);
    let second = p
        .add_line(LineData {
            name: Some("Main B".to_string()),
            surveyor: None,
            date: None,
            color,
            direction: Some(direction),
            quality,
            shots: after,
        })
        .id;
    p.get_line_mut(second).unwrap().azimuth_reference = azimuth_reference;
    if let Some(orientation) = &orientation {
        p.settle_cut_halves(line, second, orientation, pos, pos + 1);
    }
    p.set_line_offset(second, (ox + bx, oy + by));
    let new_keys: Vec<_> = old_refs
        .iter()
        .map(|old| {
            let sr = (*old)?;
            let moved = sr.line_id == line
                && sr.station_index >= split_station
                && sr.station_index < original_count;
            let sr = if moved {
                StationRef::new(second, sr.station_index - split_station)
            } else {
                sr
            };
            p.key_for_ref(sr)
        })
        .collect();
    let mut i = 0;
    p.map_station_refs(|old| {
        let next = new_keys.get(i).cloned().flatten();
        i += 1;
        next.unwrap_or(old)
    });
    p.restore_component_gauges(&gauges);
    let sweep = p.sweep_orphan_closures();
    p.settle_datum_layout(&datums_before);
    p.remeasure_closure_alignment();
    p.realign_merges();
    p.remeasure_closure_alignment();
    (sweep.converted, second)
}

/// Review finding UX-5: Delete Shot + Split on a shot inside a loop turns the
/// loop closure that is left as the only connection into a junction and moves
/// the stranded piece onto it by the misclosure. 0.6.0 did the same
/// (`sweep_orphan_closures` made the closure a merge, issue #8), so the port
/// keeps it, and the delete dialog says so from the preview. The survey: Main
/// east 0..6 with a zero datum at 0; Side from Main 3; Loop from Main 1 round
/// to a Batch closure at Main 5 (about 2.2 m short); Far Room from Main 6. The
/// deleted shot is Main 2 -> 3.
#[test]
fn delete_shot_and_split_welds_a_stranded_loop_closure_as_0_6_0_did() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0); 6]);
    let side = line(&mut p, "Side", &[(0.0, 8.0), (10.0, 8.0)]);
    let looped = line(&mut p, "Loop", &[(0.0, 10.0), (90.0, 38.0), (180.0, 9.0)]);
    let far = line(&mut p, "Far Room", &[(90.0, 5.0)]);
    p.merge_stations(at(side, 0), at(main, 3)).unwrap();
    p.merge_stations(at(looped, 0), at(main, 1)).unwrap();
    p.merge_stations(at(far, 0), at(main, 6)).unwrap();
    p.set_zero_datum(at(main, 0), GpsCoordinates::new(20.5, -87.3, 0.0).unwrap())
        .unwrap();
    p.create_loop_closure(at(looped, 3), at(main, 5), OldStrategy::Batch)
        .unwrap();
    let (legacy, out) = migrated(&p);

    // 0.6.0.
    let mut old = legacy.project;
    let (converted, old_b) = legacy_delete_shot_and_split(&mut old, main, 2);
    assert_eq!(
        converted, 1,
        "0.6.0 turned the stranded loop closure into a merge"
    );
    assert!(old.loop_closures.is_empty());
    let today: BTreeMap<(LineId, u32), [f64; 2]> = old
        .compute_station_coordinates()
        .into_iter()
        .map(|s| {
            let r = s.station_ref;
            (
                (r.line_id, r.station_index),
                [s.coordinates.x, s.coordinates.y],
            )
        })
        .collect();

    // The station graph, through the model operation the command runs.
    let mut new = out.project;
    let before = new.raw_positions();
    let gap = {
        let [ax, ay] = before.xy(station(&new, looped, 3)).unwrap();
        let [bx, by] = before.xy(station(&new, main, 5)).unwrap();
        (ax - bx).hypot(ay - by)
    };
    assert!(gap > 2.0, "a real misclosure: {gap}");
    let shot = new.line(main).unwrap().shots[2].id;
    // The delete dialog's preview says what Split would weld, from a dry run.
    let split = new.preview_delete_shot(main, shot).unwrap().split.unwrap();
    assert_eq!(split.promoted_closures.len(), 1);
    assert_eq!(split.layout.moves.len(), 1, "one piece moves");
    let moved = &split.layout.moves[0];
    let by = moved.east_m.hypot(moved.north_m);
    assert!((by - gap).abs() < 1e-6, "{by} vs {gap}");
    let edited = new
        .delete_shot_range(
            main,
            shot,
            shot,
            &crate::models::survey::RangeDeleteMode::Split {
                name_a: "Main A".to_string(),
                name_b: "Main B".to_string(),
            },
        )
        .unwrap();
    assert!(new.closures.is_empty(), "the closure is now a junction");
    assert_eq!(edited.report.sweep.promoted.len(), 1);
    let new_b = edited.value.new_line.unwrap();
    let loop_end = station(&new, looped, 3);
    assert_eq!(
        loop_end,
        station(&new, new_b, 2),
        "Loop's end is Main 5 now"
    );
    let after = new.raw_positions();
    let mut moved_most = 0.0_f64;
    for slot in after.slots(&new) {
        let key = (slot.slot.line_id, slot.slot.station_index);
        let old_key = if key.0 == new_b { (old_b, key.1) } else { key };
        let [x, y] = today[&old_key];
        assert!(
            (slot.x - x).hypot(slot.y - y) < 1e-6,
            "{key:?} at ({}, {}), 0.6.0 ({x}, {y})",
            slot.x,
            slot.y
        );
        let s = new.station_at(slot.slot).unwrap();
        if let (Some([bx, by]), Some([ax, ay])) = (before.xy(s), after.xy(s)) {
            moved_most = moved_most.max((ax - bx).hypot(ay - by));
        }
    }
    // The stranded piece moved by the whole misclosure, as in 0.6.0.
    assert!((moved_most - gap).abs() < 1e-6, "{moved_most} vs {gap}");
}

/// Review finding B-derived-solver-3: version 2 bounds a distance at
/// `MAX_MEASUREMENT_M`. A 0.6.0 file with a finite but absurd shot (which
/// 0.6.0 laid out at infinity, NaN across) still converts: the reading is
/// clamped to the bound with its sign and counted as sanitized, the result is
/// valid, and every position is finite.
#[test]
fn an_absurd_legacy_distance_is_clamped_to_the_bound() {
    use crate::models::survey::MAX_MEASUREMENT_M;
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0), (90.0, 10.0), (0.0, 10.0)]);
    p.get_line_mut(main).unwrap().shots[1].length = 1e200;
    p.get_line_mut(main).unwrap().shots[2].left = Some(-1e300);
    let legacy = open(&p, &LegacyExtras::default());
    let out = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
    let shots = &out.project.line(main).unwrap().shots;
    assert_eq!(shots[1].length, MAX_MEASUREMENT_M);
    assert_eq!(shots[2].left, Some(-MAX_MEASUREMENT_M));
    assert_eq!(out.project.validate(), Vec::new());
    assert!(
        out.report.numbers_sanitized >= 2,
        "{}",
        out.report.summary()
    );
    let raw = out.project.raw_positions();
    assert!(raw.iter().all(|(_, c)| c.iter().all(|v| v.is_finite())));
}

/// Review finding UX-4 on a converted file: Side's start was merged on
/// Main:2 in 0.6.0. The junction keeps Main:2's id and name; Side:0's id and
/// name are an alias naming Side. Detaching Side gives it back its own
/// station: that id and the name "0", as the field notes have it.
#[test]
fn detaching_a_converted_merge_gives_the_line_its_own_station_back() {
    let mut p = project();
    let main = line(&mut p, "Main", &[(90.0, 10.0), (80.0, 10.0), (70.0, 10.0)]);
    let side = line(&mut p, "Side", &[(180.0, 5.0), (190.0, 5.0), (200.0, 5.0)]);
    p.merge_stations(at(side, 0), at(main, 2)).unwrap();
    let (legacy, out) = migrated(&p);
    let ids = &legacy.project.station_ids;
    let side0_id = ids[&legacy.project.key_for_ref(at(side, 0)).unwrap()];
    let mut project = out.project;
    let j = station(&project, main, 2);
    let naming = project.detach_naming(j, side, None).unwrap();
    assert_eq!((naming.id, naming.name.as_str()), (side0_id, "0"));
    let detached = project.detach_line_auto(j, side, None).unwrap();
    assert!(detached.value.restored);
    assert_eq!(station(&project, side, 0), side0_id);
    assert_eq!(project.stations[&side0_id].name, "0");
    assert_eq!(station(&project, main, 2), j, "Main keeps the junction");
    assert_eq!(project.validate(), Vec::new());
}

#[test]
fn an_untrusted_file_is_migrated_under_its_caps() {
    // Review G-speleodb-4: a SpeleoDB download is read under the caps 0.6.0 read
    // it under, not the local open's one hour and 1 GiB.
    use super::{migrate_untrusted_path_for_app, MigrateError, UntrustedCaps};
    let mut p = project();
    line(&mut p, "Main", &[(0.0, 10.0), (90.0, 12.0)]);
    let bytes = write_v18(&p, &LegacyExtras::default()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("download.stalx");
    std::fs::write(&path, &bytes).unwrap();
    let adjustment = ClosureAdjustmentConfig::default();
    let caps = UntrustedCaps {
        max_file_bytes: 64 * 1024 * 1024,
        sqlite_deadline: std::time::Duration::from_secs(30),
    };
    let migrated = migrate_untrusted_path_for_app(&path, &adjustment, caps).unwrap();
    assert_eq!(migrated.project.lines().len(), 1);
    let small = UntrustedCaps {
        max_file_bytes: bytes.len() as u64 - 1,
        ..caps
    };
    assert!(matches!(
        migrate_untrusted_path_for_app(&path, &adjustment, small),
        Err(MigrateError::Legacy(
            stalagmight_legacy::LegacyError::TooLarge { .. }
        ))
    ));
    let expired = UntrustedCaps {
        sqlite_deadline: std::time::Duration::ZERO,
        ..caps
    };
    assert!(
        migrate_untrusted_path_for_app(&path, &adjustment, expired).is_err(),
        "the deadline interrupts the load"
    );
}

#[test]
fn legacy_header_enforces_file_size_boundary() {
    use super::{legacy_header_with, LegacyHeaderOptions};
    let mut p = project();
    line(&mut p, "Main", &[(0.0, 10.0), (90.0, 12.0)]);
    let bytes = write_v18(&p, &LegacyExtras::default()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("legacy.stalx");
    std::fs::write(&path, &bytes).unwrap();
    let exact_len = bytes.len() as u64;

    let ok = legacy_header_with(
        &path,
        &LegacyHeaderOptions {
            max_file_bytes: exact_len,
            ..LegacyHeaderOptions::default()
        },
    )
    .unwrap();
    assert_eq!(ok.summary.as_ref().unwrap().lines, 1);

    let err = legacy_header_with(
        &path,
        &LegacyHeaderOptions {
            max_file_bytes: exact_len - 1,
            ..LegacyHeaderOptions::default()
        },
    )
    .unwrap_err();
    assert!(
        matches!(err, stalagmight_legacy::LegacyError::TooLarge { max } if max == exact_len - 1),
        "{err}"
    );
}

#[test]
fn legacy_header_enforces_value_size_cap() {
    use super::{legacy_header_with, LegacyHeaderOptions};
    let long_name = "A".repeat(4096);
    let mut p = stalagmight_legacy::LegacyProject::new(long_name.clone(), None);
    line(&mut p, "Main", &[(0.0, 10.0)]);
    let bytes = write_v18(&p, &LegacyExtras::default()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("long-name.stalx");
    std::fs::write(&path, &bytes).unwrap();

    let err = legacy_header_with(
        &path,
        &LegacyHeaderOptions {
            max_value_bytes: 1024,
            ..LegacyHeaderOptions::default()
        },
    )
    .unwrap_err();
    assert!(
        matches!(err, stalagmight_legacy::LegacyError::Corrupt(_)),
        "expected SQLITE_TOOBIG failure under 1 KiB cap, got: {err}"
    );

    let ok = super::legacy_header(&path).unwrap();
    assert_eq!(ok.project.unwrap().name, long_name);
}

#[test]
fn legacy_header_enforces_deadline_and_interrupts_long_queries() {
    use super::{legacy_header_with, open_legacy_header_connection, LegacyHeaderOptions};
    use std::time::{Duration, Instant};

    let mut p = project();
    line(&mut p, "Main", &[(0.0, 10.0)]);
    let bytes = write_v18(&p, &LegacyExtras::default()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("deadline.stalx");
    std::fs::write(&path, &bytes).unwrap();

    let err = legacy_header_with(
        &path,
        &LegacyHeaderOptions {
            sqlite_deadline: Duration::ZERO,
            ..LegacyHeaderOptions::default()
        },
    )
    .unwrap_err();
    assert!(
        matches!(&err, stalagmight_legacy::LegacyError::Corrupt(msg) if msg.contains("interrupted")),
        "expected deadline interrupt, got: {err}"
    );

    let conn = open_legacy_header_connection(
        &path,
        &LegacyHeaderOptions::default(),
        Some(Instant::now() + Duration::from_millis(100)),
    )
    .unwrap();
    let query_err = conn
        .query_row(
            "WITH RECURSIVE cnt(x) AS (
                SELECT 1 UNION ALL SELECT x + 1 FROM cnt
             ) SELECT SUM(x) FROM cnt",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap_err();
    assert_eq!(
        query_err.sqlite_error_code(),
        Some(rusqlite::ErrorCode::OperationInterrupted),
        "expected progress_handler to interrupt long query, got: {query_err}"
    );
}

#[test]
fn legacy_header_refuses_hostile_schema_and_keeps_missing_optional_tables_readable() {
    let mut p = project();
    line(&mut p, "Main", &[(0.0, 10.0)]);
    let bytes = write_v18(&p, &LegacyExtras::default()).unwrap();
    let dir = tempfile::tempdir().unwrap();

    let hostile = dir.path().join("hostile.stalx");
    std::fs::write(&hostile, &bytes).unwrap();
    rusqlite::Connection::open(&hostile)
        .unwrap()
        .execute_batch("CREATE VIEW sneaky AS SELECT 1;")
        .unwrap();
    let err = super::legacy_header(&hostile).unwrap_err();
    assert!(
        matches!(&err, stalagmight_legacy::LegacyError::RefusedSchema(r) if r.name == "sneaky"),
        "expected RefusedSchema, got: {err}"
    );

    let minimal = dir.path().join("minimal.stalx");
    std::fs::write(&minimal, &bytes).unwrap();
    rusqlite::Connection::open(&minimal)
        .unwrap()
        .execute_batch("DROP TABLE speleo_link; DROP TABLE zero_datums;")
        .unwrap();
    let header = super::legacy_header(&minimal).unwrap();
    assert_eq!(header.summary.as_ref().unwrap().lines, 1);
    assert!(header.summary.as_ref().unwrap().center.is_none());
    assert!(header.speleodb.is_none());

    // Pre-kind schema: `shots` exists without a `kind` column.
    let pre_kind = dir.path().join("pre-kind.stalx");
    std::fs::write(&pre_kind, &bytes).unwrap();
    rusqlite::Connection::open(&pre_kind)
        .unwrap()
        .execute_batch(
            "CREATE TABLE shots_old AS SELECT id, section_id, length FROM shots;
             DROP TABLE shots;
             ALTER TABLE shots_old RENAME TO shots;",
        )
        .unwrap();
    let pre_kind_header = super::legacy_header(&pre_kind).unwrap();
    assert_eq!(pre_kind_header.summary.as_ref().unwrap().shots, 1);
    assert_eq!(pre_kind_header.summary.as_ref().unwrap().length, Some(10.0));

    let interrupted = rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_INTERRUPT),
        Some("interrupted".to_string()),
    );
    assert!(!super::is_missing_schema_error(&interrupted));
}

#[test]
fn legacy_header_counts_wal_sidecar_against_max_file_bytes() {
    use super::{legacy_header_with, LegacyHeaderOptions};
    let mut p = project();
    line(&mut p, "Main", &[(0.0, 10.0)]);
    let bytes = write_v18(&p, &LegacyExtras::default()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("wal-legacy.stalx");
    std::fs::write(&path, &bytes).unwrap();
    let main_len = bytes.len() as u64;

    let mut wal_name = path.as_os_str().to_owned();
    wal_name.push("-wal");
    let wal_path = std::path::PathBuf::from(wal_name);
    let wal_len = 4096u64;
    std::fs::write(&wal_path, vec![0u8; wal_len as usize]).unwrap();

    let combined = main_len + wal_len;
    let err = legacy_header_with(
        &path,
        &LegacyHeaderOptions {
            max_file_bytes: combined - 1,
            ..LegacyHeaderOptions::default()
        },
    )
    .unwrap_err();
    assert!(
        matches!(
            err,
            stalagmight_legacy::LegacyError::TooLarge { max } if max == combined - 1
        ),
        "expected TooLarge when main + -wal exceeds cap, got: {err}"
    );
}

#[test]
fn legacy_header_enforces_datum_row_cap_for_valid_and_invalid_rows() {
    use super::{legacy_header_with, LegacyHeaderOptions};
    let mut p = project();
    let section_id = line(&mut p, "Main", &[(0.0, 10.0), (90.0, 12.0), (180.0, 8.0)]);
    let bytes = write_v18(&p, &LegacyExtras::default()).unwrap();
    let dir = tempfile::tempdir().unwrap();

    let valid_path = dir.path().join("datums-valid.stalx");
    std::fs::write(&valid_path, &bytes).unwrap();
    rusqlite::Connection::open(&valid_path)
        .unwrap()
        .execute_batch(&format!(
            "INSERT INTO zero_datums (section_id, station_index, latitude, longitude, depth_reference)
             VALUES ({section_id}, 0, 20.0, -87.0, 0.0), ({section_id}, 1, 20.1, -87.1, 0.0);"
        ))
        .unwrap();

    // Exact boundary: 2 rows under max_datums = 2 succeeds; max_datums = 1 fails.
    let ok = legacy_header_with(
        &valid_path,
        &LegacyHeaderOptions {
            max_datums: 2,
            ..LegacyHeaderOptions::default()
        },
    )
    .unwrap();
    assert_eq!(ok.summary.as_ref().unwrap().center, Some([-87.0, 20.0]));

    let err = legacy_header_with(
        &valid_path,
        &LegacyHeaderOptions {
            max_datums: 1,
            ..LegacyHeaderOptions::default()
        },
    )
    .unwrap_err();
    assert!(
        matches!(&err, stalagmight_legacy::LegacyError::Corrupt(msg) if msg.contains("zero_datums exceeds")),
        "expected datum row cap error, got: {err}"
    );

    // Invalid (out-of-range) rows still count toward max_datums.
    let invalid_path = dir.path().join("datums-invalid.stalx");
    std::fs::write(&invalid_path, &bytes).unwrap();
    rusqlite::Connection::open(&invalid_path)
        .unwrap()
        .execute_batch(&format!(
            "INSERT INTO zero_datums (section_id, station_index, latitude, longitude, depth_reference)
             VALUES ({section_id}, 0, 999.0, 999.0, 0.0), ({section_id}, 1, 999.0, 999.0, 0.0), ({section_id}, 2, 999.0, 999.0, 0.0);"
        ))
        .unwrap();
    let inv_err = legacy_header_with(
        &invalid_path,
        &LegacyHeaderOptions {
            max_datums: 2,
            ..LegacyHeaderOptions::default()
        },
    )
    .unwrap_err();
    assert!(
        matches!(&inv_err, stalagmight_legacy::LegacyError::Corrupt(msg) if msg.contains("zero_datums exceeds")),
        "invalid rows must still trip max_datums, got: {inv_err}"
    );
}

#[test]
fn legacy_distribution_closures_only_constrain_aligned_loops() {
    for strategy in [
        OldStrategy::ProportionalByLength,
        OldStrategy::EqualDistribution,
    ] {
        let mut p = project();
        let a = line(&mut p, "Loop", &[(90.0, 10.0), (0.0, 10.0), (270.0, 10.0)]);
        p.create_loop_closure(at(a, 0), at(a, 3), OldStrategy::Batch)
            .unwrap();
        p.loop_closures[0].strategy = strategy;
        p.loop_closures[0].is_aligned = false;
        let (legacy, out) = migrated(&p);
        assert_eq!(legacy.project.loop_closures[0].strategy, strategy);
        assert_eq!(out.project.closures[0].strategy, ClosureStrategy::Move);
        let AdjustedCheck::Compared(view) = out.report.verification.adjusted else {
            panic!("missing adjusted comparison");
        };
        assert_eq!(view.slots_checked, 4);
        assert!(view.max_xy_m < 1e-8 && view.max_z_m < 1e-8);
        p.loop_closures[0].is_aligned = true;
        let (_, tied) = migrated(&p);
        assert_eq!(tied.project.closures[0].strategy, ClosureStrategy::Tie);
    }
}

#[test]
fn legacy_credit_text_is_cut_only_at_utf8_boundaries() {
    let prefix = "洞".repeat(170);
    for (input, expected, truncated) in [
        (format!("{prefix}ab"), format!("{prefix}ab"), 0),
        (format!("{prefix}水"), prefix, 2),
    ] {
        let mut p = project();
        line(&mut p, "Main", &[(0.0, 5.0)]);
        p.lines[0].shots[0].credit = Some(std::sync::Arc::new(m::SurveyCredit {
            surveyors: vec![m::Person {
                name: input.clone(),
                email: Some(input.clone()),
            }],
            ..Default::default()
        }));
        let legacy = open(&p, &LegacyExtras::default());
        let original = &legacy.project.lines[0].shots[0]
            .credit
            .as_ref()
            .unwrap()
            .surveyors[0];
        assert_eq!(original.name, input);
        assert_eq!(original.email.as_ref(), Some(&input));
        let out = migrate(&legacy, &ClosureAdjustmentConfig::default()).unwrap();
        assert_eq!(out.report.credit_fields_truncated, truncated);
        check(&legacy, &out).unwrap();
        let person = &out.project.lines()[0].shots[0]
            .credit
            .as_ref()
            .unwrap()
            .surveyors[0];
        assert_eq!(person.name, expected);
        assert_eq!(person.email.as_ref(), Some(&expected));
    }
}

#[test]
fn infinite_merge_gap_cannot_explain_a_later_finite_displacement() {
    let mut p = project();
    let a = line(&mut p, "A", &[(90., 10.)]);
    let b = line(&mut p, "B", &[(0., 10.)]);
    p.merge_stations(at(b, 0), at(a, 1)).unwrap();
    let mut legacy = open(&p, &LegacyExtras::default());
    let built = super::assemble::build(&legacy, &mut super::MigrationReport::default()).unwrap();
    for (slot, pos) in &mut legacy.raw_positions {
        if slot.line_id == b {
            if slot.station_index == 0 {
                pos[0] = f64::INFINITY;
            } else {
                pos[0] += 42.;
            }
        }
    }
    let report = super::verify::verify(&built, &legacy, &ClosureAdjustmentConfig::default());
    assert!(!report.is_clean());
    assert!(report.unplaced() > 0);
    assert!(report
        .mismatches
        .iter()
        .any(|m| m.line_id == b && m.station_index == 1 && m.displacement_m.is_finite()));
}

#[test]
fn non_finite_depth_and_wrong_horizontal_are_both_flagged_in_both_views() {
    let mut p = project();
    line(&mut p, "A", &[(90., 10.)]);
    let mut legacy = open(&p, &LegacyExtras::default());
    let built = super::assemble::build(&legacy, &mut super::MigrationReport::default()).unwrap();
    for positions in [
        &mut legacy.raw_positions,
        legacy.adjusted_positions.as_mut().unwrap(),
    ] {
        let pos = positions.values_mut().next_back().unwrap();
        pos[0] += 50.;
        pos[2] = f64::NAN;
    }
    let report = super::verify::verify(&built, &legacy, &ClosureAdjustmentConfig::default());
    let AdjustedCheck::Compared(adjusted) = &report.adjusted else {
        panic!("missing adjusted view")
    };
    for errors in [&report.mismatches, &adjusted.mismatches] {
        assert!(errors
            .iter()
            .any(|m| m.axis == super::Axis::Depth && !m.displacement_m.is_finite()));
        assert!(errors
            .iter()
            .any(|m| m.axis == super::Axis::Horizontal && m.displacement_m > 49.));
    }
}

#[test]
fn legacy_header_includes_gps_fixes_in_bounds_and_budget() {
    let mut p = project();
    let id = line(&mut p, "Main", &[(0., 10.)]);
    p.set_zero_datum(at(id, 0), GpsCoordinates::new(20., -87., 0.).unwrap())
        .unwrap();
    p.set_zero_datum(at(id, 1), GpsCoordinates::new(21., -86., 0.).unwrap())
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("fix.stalx");
    std::fs::write(&path, write_v18(&p, &LegacyExtras::default()).unwrap()).unwrap();
    let summary = super::legacy_header(&path).unwrap().summary.unwrap();
    assert_eq!(summary.center, Some([-87., 20.]));
    assert_eq!(summary.bounds, Some([-87., 20., -86., 21.]));
    assert!(super::legacy_header_with(
        &path,
        &super::LegacyHeaderOptions {
            max_datums: 1,
            ..Default::default()
        }
    )
    .is_err());
}

#[test]
fn adjusted_tie_changes_explain_depth_only_at_the_affected_stations() {
    let mut p = project();
    let a = line(&mut p, "A", &[(90., 10.), (0., 10.)]);
    let b = line(&mut p, "B", &[(90., 10.), (0., 10.)]);
    p.merge_stations(at(b, 0), at(a, 0)).unwrap();
    let snap = p
        .create_loop_closure(at(b, 2), at(a, 2), OldStrategy::Move)
        .unwrap();
    let mut legacy = open(&p, &LegacyExtras::default());
    let mut built =
        super::assemble::build(&legacy, &mut super::MigrationReport::default()).unwrap();
    built.legacy_snap_alignment.insert(snap.id, false);
    for (slot, pos) in legacy.adjusted_positions.as_mut().unwrap() {
        if slot.line_id == b && slot.station_index > 0 {
            pos[2] += 5.;
        }
    }
    let report = super::verify::verify(&built, &legacy, &ClosureAdjustmentConfig::default());
    let AdjustedCheck::Compared(adjusted) = &report.adjusted else {
        panic!("missing adjusted view")
    };
    assert_eq!(
        adjusted.expected[&ExpectedClass::SnapAlignmentChanged].slots,
        1
    );
    assert_eq!(adjusted.mismatches.len(), 1);
    let mismatch = &adjusted.mismatches[0];
    assert_eq!(
        (mismatch.line_id, mismatch.station_index, mismatch.axis),
        (b, 1, super::Axis::Depth)
    );
}

#[test]
fn legacy_header_limits_unindexed_fixes_before_sorting() {
    let mut p = project();
    let id = line(&mut p, "Main", &[(0., 10.)]);
    p.ensure_shot_uuids();
    let shot_uuid = p.lines[0].shots[0].uuid.clone().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("fix.stalx");
    std::fs::write(&path, write_v18(&p, &LegacyExtras::default()).unwrap()).unwrap();
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(&format!(
            "DROP TABLE zero_datum_extras;
             CREATE TABLE zero_datum_extras(
                 position INTEGER,
                 section_id INTEGER,
                 station_index INTEGER,
                 shot_uuid TEXT,
                 in_zero_datums INTEGER,
                 latitude REAL,
                 longitude REAL,
                 depth_reference REAL,
                 start_shot_uuid TEXT
             );
             INSERT INTO zero_datum_extras VALUES
                 (2, {id}, 1, '{shot_uuid}', 0, 22, -86, 0, NULL),
                 (1, {id}, 0, NULL, 0, 21, -87, 0, '{shot_uuid}');"
        ))
        .unwrap();
    let read = |max_datums| {
        super::legacy_header_with(
            &path,
            &super::LegacyHeaderOptions {
                max_datums,
                ..Default::default()
            },
        )
    };
    assert!(read(1).unwrap_err().to_string().contains("exceeds"));
    assert_eq!(read(2).unwrap().summary.unwrap().center, Some([-87., 21.]));
}

#[test]
fn legacy_header_ignores_stale_distant_extra_fix_matching_full_migration() {
    let mut p = project();
    let id = line(&mut p, "Main", &[(0., 10.), (90., 10.)]);
    p.set_zero_datum(at(id, 0), GpsCoordinates::new(20., -87., 0.).unwrap())
        .unwrap();
    p.set_zero_datum(at(id, 1), GpsCoordinates::new(20.1, -87.1, 0.).unwrap())
        .unwrap();
    p.set_zero_datum(at(id, 2), GpsCoordinates::new(-45., 170., 0.).unwrap())
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("stale-fix.stalx");
    std::fs::write(&path, write_v18(&p, &LegacyExtras::default()).unwrap()).unwrap();
    // Corrupt the distant fix's shot_uuid so full migration drops it as stale.
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE zero_datum_extras SET shot_uuid = 'stale-uuid' WHERE station_index = 2",
            [],
        )
        .unwrap();

    let migrated = super::migrate_path(&path).unwrap();
    assert_eq!(migrated.project.datums.len(), 2);
    let summary = super::legacy_header(&path).unwrap().summary.unwrap();
    assert_eq!(summary.bounds, Some([-87.1, 20., -87., 20.1]));

    // Also verify a missing placement mirror discards the entire extras table.
    let broken_path = dir.path().join("broken-mirror.stalx");
    std::fs::copy(&path, &broken_path).unwrap();
    rusqlite::Connection::open(&broken_path)
        .unwrap()
        .execute("DELETE FROM zero_datum_extras WHERE in_zero_datums = 1", [])
        .unwrap();
    let migrated_broken = super::migrate_path(&broken_path).unwrap();
    assert_eq!(migrated_broken.project.datums.len(), 1);
    let broken_summary = super::legacy_header(&broken_path).unwrap().summary.unwrap();
    assert_eq!(broken_summary.bounds, Some([-87., 20., -87., 20.]));
}

#[cfg(unix)]
#[test]
fn legacy_header_resolves_symlink_target_sidecars_and_rejects_fifo() {
    use super::{legacy_header, legacy_header_with, LegacyHeaderOptions};

    let mut p = project();
    line(&mut p, "Main", &[(0.0, 10.0)]);
    let dir = tempfile::tempdir().unwrap();
    let target_dir = dir.path().join("target");
    let link_dir = dir.path().join("links");
    std::fs::create_dir(&target_dir).unwrap();
    std::fs::create_dir(&link_dir).unwrap();

    let target = target_dir.join("real.stalx");
    std::fs::write(&target, write_v18(&p, &LegacyExtras::default()).unwrap()).unwrap();
    {
        let conn = rusqlite::Connection::open(&target).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA wal_autocheckpoint = 0;
             UPDATE project SET name = 'CommittedInWal';
             INSERT OR REPLACE INTO speleo_link (id, endpoint, project_id, project_name)
             VALUES (1, 'https://sdb.example', 'proj-wal', 'CommittedInWal');",
        )
        .unwrap();
        conn.set_db_config(
            rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE,
            true,
        )
        .unwrap();
    }
    let target_wal = super::sidecar_path(&target, "-wal");
    assert!(target_wal.exists());

    let alias = link_dir.join("alias.stalx");
    std::os::unix::fs::symlink(&target, &alias).unwrap();

    // Reading through the symlink must see the target's WAL-committed name and link.
    let header = legacy_header(&alias).unwrap();
    assert_eq!(header.project.unwrap().name, "CommittedInWal");
    assert_eq!(header.speleodb.unwrap().project_id, "proj-wal");

    // And count the target's `-wal` against `max_file_bytes`.
    let main_len = std::fs::metadata(&target).unwrap().len();
    let err = legacy_header_with(
        &alias,
        &LegacyHeaderOptions {
            max_file_bytes: main_len,
            ..Default::default()
        },
    )
    .unwrap_err();
    assert!(matches!(
        err,
        stalagmight_legacy::LegacyError::TooLarge { .. }
    ));

    // Likewise an oversized `-journal` beside the symlink target.
    let target_j = target_dir.join("journaled.stalx");
    std::fs::write(&target_j, write_v18(&p, &LegacyExtras::default()).unwrap()).unwrap();
    let j_len = std::fs::metadata(&target_j).unwrap().len();
    std::fs::write(super::sidecar_path(&target_j, "-journal"), vec![0u8; 4096]).unwrap();
    let alias_j = link_dir.join("alias-j.stalx");
    std::os::unix::fs::symlink(&target_j, &alias_j).unwrap();
    let j_err = legacy_header_with(
        &alias_j,
        &LegacyHeaderOptions {
            max_file_bytes: j_len,
            ..Default::default()
        },
    )
    .unwrap_err();
    assert!(matches!(
        j_err,
        stalagmight_legacy::LegacyError::TooLarge { .. }
    ));

    // A FIFO must fail immediately without blocking on open.
    let fifo = dir.path().join("pipe.stalx");
    assert!(std::process::Command::new("mkfifo")
        .arg(&fifo)
        .status()
        .unwrap()
        .success());
    let fifo_err = legacy_header(&fifo).unwrap_err();
    assert!(
        matches!(fifo_err, stalagmight_legacy::LegacyError::Io(ref e) if e.kind() == std::io::ErrorKind::InvalidInput),
        "expected InvalidInput on FIFO, got: {fifo_err:?}"
    );
}

#[test]
fn legacy_header_on_cleanly_closed_wal_db_leaves_no_sidecars() {
    let mut p = project();
    line(&mut p, "Main", &[(0.0, 10.0), (90.0, 12.0)]);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("clean-wal.stalx");
    std::fs::write(&path, write_v18(&p, &LegacyExtras::default()).unwrap()).unwrap();
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        let mode: String = conn
            .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode.to_ascii_lowercase(), "wal");
        conn.close().unwrap();
    }
    let wal = super::sidecar_path(&path, "-wal");
    let shm = super::sidecar_path(&path, "-shm");
    assert!(!wal.exists(), "cleanly closed WAL DB should have no -wal");
    assert!(!shm.exists(), "cleanly closed WAL DB should have no -shm");

    let header = super::legacy_header(&path).unwrap();
    assert_eq!(header.summary.as_ref().unwrap().lines, 1);
    assert!(!wal.exists(), "legacy_header must not create -wal");
    assert!(!shm.exists(), "legacy_header must not create -shm");
}

#[test]
fn legacy_header_caps_datum_extra_uuid_memory_and_bails_past_stations_total() {
    // Line with 25 shots (26 stations) so rows stay below stations_total while
    // testing oversized shot_uuid values across many rows.
    let mut p = project();
    let shots: Vec<_> = (0..25).map(|i| (f64::from(i), 5.0)).collect();
    let id = line(&mut p, "Main", &shots);
    p.set_zero_datum(at(id, 0), GpsCoordinates::new(20., -87., 0.).unwrap())
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let oversized_path = dir.path().join("oversized-uuids.stalx");
    std::fs::write(
        &oversized_path,
        write_v18(&p, &LegacyExtras::default()).unwrap(),
    )
    .unwrap();
    {
        let conn = rusqlite::Connection::open(&oversized_path).unwrap();
        let huge = "x".repeat(4096);
        for pos in 1..=20 {
            conn.execute(
                "INSERT INTO zero_datum_extras
                    (position, section_id, station_index, shot_uuid, in_zero_datums, latitude, longitude, depth_reference, start_shot_uuid)
                 VALUES (?1, ?2, ?3, ?4, 0, 20.1, -87.1, 0.0, NULL)",
                rusqlite::params![pos, id, pos, huge],
            )
            .unwrap();
        }
    }
    let err = super::legacy_header(&oversized_path).unwrap_err();
    assert!(
        err.to_string().contains("256-byte cap"),
        "expected per-UUID cap refusal, got: {err}"
    );

    // Oversized start_shot_uuid is also refused before allocation.
    let oversized_start = dir.path().join("oversized-start-uuid.stalx");
    std::fs::write(
        &oversized_start,
        write_v18(&p, &LegacyExtras::default()).unwrap(),
    )
    .unwrap();
    rusqlite::Connection::open(&oversized_start)
        .unwrap()
        .execute(
            "INSERT INTO zero_datum_extras
                (position, section_id, station_index, shot_uuid, in_zero_datums, latitude, longitude, depth_reference, start_shot_uuid)
             VALUES (0, ?1, 0, NULL, 1, NULL, NULL, NULL, ?2)",
            rusqlite::params![id, "s".repeat(512)],
        )
        .unwrap();
    let err = super::legacy_header(&oversized_start).unwrap_err();
    assert!(
        err.to_string().contains("256-byte cap"),
        "expected start_shot_uuid cap refusal, got: {err}"
    );

    // When rows exceed stations_total, read_validated_datum_extras bails early
    // before reading later poisoned rows and falls back to zero_datums.
    let mut small = project();
    let sid = line(&mut small, "Small", &[(0.0, 5.0)]);
    small
        .set_zero_datum(at(sid, 0), GpsCoordinates::new(20., -87., 0.).unwrap())
        .unwrap();
    let over_stations = dir.path().join("over-stations.stalx");
    std::fs::write(
        &over_stations,
        write_v18(&small, &LegacyExtras::default()).unwrap(),
    )
    .unwrap();
    {
        let conn = rusqlite::Connection::open(&over_stations).unwrap();
        // stations_total = 2 (1 shot); insert 3 rows so row 3 triggers early bail
        // before decoding row 3's oversized UUID.
        conn.execute(
            "INSERT INTO zero_datum_extras
                (position, section_id, station_index, shot_uuid, in_zero_datums, latitude, longitude, depth_reference, start_shot_uuid)
             VALUES (0, ?1, 0, NULL, 1, NULL, NULL, NULL, NULL)",
            [sid],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO zero_datum_extras
                (position, section_id, station_index, shot_uuid, in_zero_datums, latitude, longitude, depth_reference, start_shot_uuid)
             VALUES (1, ?1, 1, 'ok-uuid', 0, 20.1, -87.1, 0.0, NULL)",
            [sid],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO zero_datum_extras
                (position, section_id, station_index, shot_uuid, in_zero_datums, latitude, longitude, depth_reference, start_shot_uuid)
             VALUES (2, ?1, 1, ?2, 0, 20.2, -87.2, 0.0, NULL)",
            rusqlite::params![sid, "y".repeat(4096)],
        )
        .unwrap();
    }
    let summary = super::legacy_header(&over_stations)
        .unwrap()
        .summary
        .unwrap();
    assert_eq!(summary.bounds, Some([-87., 20., -87., 20.]));
}

#[test]
fn legacy_header_skips_station_zero_datum_on_leading_gap_to_match_migration() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("leading-gap-datum.stalx");
    let mut legacy = stalagmight_legacy::LegacyProject::new("LeadingGapBounds".to_string(), None);
    let line_a = legacy
        .add_line(LineData {
            name: Some("Broken".to_string()),
            shots: vec![
                shot(90.0, 10.0, 5.0, 5.0, "a-0"),
                shot(90.0, 12.0, 5.0, 5.0, "a-1"),
            ],
            ..Default::default()
        })
        .id;
    let line_b = legacy
        .add_line(LineData {
            name: Some("Intact".to_string()),
            shots: vec![shot(0.0, 8.0, 5.0, 5.0, "b-0")],
            ..Default::default()
        })
        .id;
    legacy.zero_datums = vec![
        stalagmight_legacy::models::ZeroDatum {
            station_ref: stalagmight_legacy::models::StationKey::positional(line_a, 0),
            gps: GpsCoordinates::new(10.0, -80.0, 0.0).unwrap(),
            accuracy_m: None,
            entrance: None,
        },
        stalagmight_legacy::models::ZeroDatum {
            station_ref: stalagmight_legacy::models::StationKey::positional(line_b, 0),
            gps: GpsCoordinates::new(20.5, -87.25, 0.0).unwrap(),
            accuracy_m: None,
            entrance: None,
        },
    ];
    let bytes = write_v18(&legacy, &LegacyExtras::default()).unwrap();
    std::fs::write(&path, bytes).unwrap();
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute(
            "DELETE FROM shots WHERE section_id = ?1 AND sequence_order = 0",
            [line_a],
        )
        .unwrap();
    }

    let migrated = super::migrate_path(&path).unwrap();
    let migrated_summary = super::super::stalx_v2::Summary::of(&migrated.project, None);
    let header_summary = super::legacy_header(&path).unwrap().summary.unwrap();
    assert_eq!(header_summary.center, migrated_summary.center);
    assert_eq!(header_summary.bounds, migrated_summary.bounds);
    assert_eq!(header_summary.center, Some([-87.25, 20.5]));
}

#[test]
fn legacy_header_rejects_oversized_db_via_limit_pages() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("oversized-pages.stalx");
    let legacy = stalagmight_legacy::LegacyProject::new("PageCap".to_string(), None);
    let bytes = write_v18(&legacy, &LegacyExtras::default()).unwrap();
    std::fs::write(&path, &bytes).unwrap();

    // Open through open_legacy_header_connection with a byte cap smaller than
    // the database's actual page_count * page_size so limit_pages rejects it.
    let small_opts = super::LegacyHeaderOptions {
        max_file_bytes: 4096,
        ..Default::default()
    };
    let err = super::open_legacy_header_connection(&path, &small_opts, None).unwrap_err();
    assert!(
        matches!(err, super::LegacyError::TooLarge { max: 4096 }),
        "expected TooLarge from limit_pages, got {err:?}"
    );
}
