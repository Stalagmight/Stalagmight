//! The JSON (version 2) path, the format sniff, and the two formats against
//! each other. Inputs are synthetic surveys built with the station-graph
//! construction API and written by the app's own encoder.

#![expect(clippy::unwrap_used, reason = "test assertions")]

use stalagmight_models::survey::{
    ClosureEnd, ClosureStrategy, LineMeta, Project, StartAt, ZeroDatum,
};
use stalagmight_models::{GpsCoordinates, ShotData};
use stalagmight_persistence::persistence::stalx_v2::{self, Extras, Mode};
use tempfile::TempDir;

use super::tests::{after_load, invalid_kind, name_at};
use super::{
    read_bytes, read_file_with, CountLimits, FileFormat, InvalidKind, Limit, ReadError,
    ReadOptions, StationId, Survey, SUPPORTED_FORMAT_VERSION,
};

fn leg(depth: f64) -> ShotData {
    ShotData {
        azimuth_in: 90.0,
        azimuth_out: 90.0,
        length: 10.0,
        depth_in: depth,
        depth_out: depth + 5.0,
        pitch_in: Some(30.0),
        ..Default::default()
    }
}

fn meta(name: &str) -> LineMeta {
    LineMeta {
        name: Some(name.to_string()),
        color: "#ff5733".to_string(),
        ..LineMeta::default()
    }
}

/// The ids of what [`hub_project`] builds.
struct Hub {
    main: u32,
    side: u32,
    branch: u32,
    loose: u32,
    closure: u64,
}

/// Main (4 shots) with a datum at its start; Side and Branch both start at
/// Main 2, a junction of three sections; a closure from Main 4 to Side 2;
/// comments on the junction and on Side 2; Main 4 renamed; a Loose section
/// placed on its own.
fn hub_project() -> (Project, Hub) {
    let mut p = Project::new("Hub", Some("Nowhere".to_string()));
    let main = p
        .add_line(
            meta("Main"),
            StartAt::New,
            (0..4).map(|i| leg(5.0 * f64::from(i))).collect(),
        )
        .unwrap();
    let chain = p.line_stations(main).unwrap().to_vec();
    let side = p
        .add_line(
            meta("Side"),
            StartAt::Station(chain[2]),
            vec![leg(10.0), leg(15.0)],
        )
        .unwrap();
    let branch = p
        .add_line(meta("Branch"), StartAt::Station(chain[2]), vec![leg(10.0)])
        .unwrap();
    let loose = p
        .add_line(meta("Loose"), StartAt::New, vec![leg(0.0), leg(5.0)])
        .unwrap();
    let mut datum = ZeroDatum::new(chain[0], GpsCoordinates::new(20.5, -87.4, 0.0).unwrap());
    datum.via = Some(main);
    p.push_datum(datum);
    let loose_start = p.line_stations(loose).unwrap()[0];
    p.set_placement(loose_start, 500.0, 250.0).unwrap();
    let side_end = *p.line_stations(side).unwrap().last().unwrap();
    let closure = p.push_closure(
        chain[4],
        Some(main),
        side_end,
        Some(side),
        ClosureStrategy::Batch,
    );
    p.station_mut(chain[2]).unwrap().comment = Some("hub".to_string());
    p.station_mut(side_end).unwrap().comment = Some("lead".to_string());
    p.station_mut(chain[4]).unwrap().name = "17".to_string();
    assert!(p.validate().is_empty(), "{:?}", p.validate());
    (
        p,
        Hub {
            main,
            side,
            branch,
            loose,
            closure,
        },
    )
}

fn encoded(project: &Project) -> Vec<u8> {
    stalx_v2::encode(project, &Extras::default(), Mode::Normal).unwrap()
}

fn at(section_id: u32, index: u32) -> StationId {
    StationId { section_id, index }
}

fn with_stations() -> ReadOptions {
    ReadOptions::default().with_stations(true)
}

/// `bytes` with `from` replaced by `to` (once; it must be there).
fn edited(bytes: &[u8], from: &str, to: &str) -> Vec<u8> {
    let text = String::from_utf8(bytes.to_vec()).unwrap();
    assert!(text.contains(from), "{from} is not in the file");
    text.replacen(from, to, 1).into_bytes()
}

#[test]
fn reads_every_part_of_a_json_file() {
    let (project, hub) = hub_project();

    let survey = read_bytes(&encoded(&project), &with_stations()).unwrap();

    assert_eq!(survey.format, FileFormat::Json);
    assert_eq!(survey.format_version, SUPPORTED_FORMAT_VERSION);
    assert_eq!(survey.schema_version, 0);
    assert_eq!(survey.newer_content, None);
    assert_eq!(survey.unresolved_references, 0);
    assert_eq!(survey.name, "Hub");
    assert_eq!(survey.location.as_deref(), Some("Nowhere"));
    let ids: Vec<u32> = survey.sections.iter().map(|s| s.id).collect();
    let mut sorted = vec![hub.main, hub.side, hub.branch, hub.loose];
    sorted.sort_unstable();
    assert_eq!(ids, sorted);
    let section = |id: u32| survey.sections.iter().find(|s| s.id == id).unwrap();
    let (main, side, branch) = (section(hub.main), section(hub.side), section(hub.branch));
    assert_eq!(main.shots.len(), 4);
    assert_eq!(main.shots[0].pitch_in, Some(30.0));
    assert!(main.shots.iter().all(|s| !s.uuid_derived));

    // One station at the hub: one Station ID on all three sections, the
    // positions paired from the first one.
    assert_eq!(side.station_ids[0], main.station_ids[2]);
    assert_eq!(branch.station_ids[0], main.station_ids[2]);
    let hub_at = at(hub.main, 2);
    let mut merges: Vec<(StationId, StationId)> =
        survey.station_merges.iter().map(|m| (m.a, m.b)).collect();
    merges.sort_unstable();
    assert_eq!(
        merges,
        [(hub_at, at(hub.side, 0)), (hub_at, at(hub.branch, 0))]
    );

    // Names at every position (the hub's one name on each section); the
    // hub's comment once, at its first position.
    assert_eq!(name_at(&survey, at(hub.main, 4)), "17");
    assert_eq!(name_at(&survey, at(hub.side, 0)), "2");
    assert_eq!(name_at(&survey, at(hub.branch, 0)), "2");
    assert_eq!(survey.station_names.len(), 5 + 3 + 2 + 3);
    let comments: Vec<(StationId, &str)> = survey
        .station_comments
        .iter()
        .map(|c| (c.station, c.text.as_str()))
        .collect();
    assert_eq!(comments, [(hub_at, "hub"), (at(hub.side, 2), "lead")]);
    assert!(survey.shown_as.is_empty(), "no closure archives an end");

    assert_eq!(survey.zero_datums.len(), 1);
    assert_eq!(survey.zero_datums[0].station, at(hub.main, 0));
    assert_eq!(survey.frame_datum, Some(at(hub.main, 0)));
    assert_eq!(survey.loop_closures.len(), 1);
    let closure = survey.loop_closures[0];
    assert_eq!(
        (closure.id, closure.a, closure.b, closure.tie),
        (hub.closure, at(hub.main, 4), at(hub.side, 2), false)
    );

    // Positions are the station-graph solver's, slot for slot.
    let raw = project.raw_positions();
    let stations = survey.stations.unwrap();
    let mut want: Vec<(StationId, u32, [f64; 3])> = raw
        .slots(&project)
        .into_iter()
        .map(|s| (StationId::from(s.slot), s.station, [s.x, s.y, s.z]))
        .collect();
    want.sort_by_key(|w| w.0);
    let got: Vec<(StationId, u32, [f64; 3])> = stations
        .iter()
        .map(|p| (p.station, p.station_id, [p.x, p.y, p.z]))
        .collect();
    assert_eq!(got, want);
    for p in &stations {
        if p.station.section_id == hub.loose {
            assert_eq!(p.anchor, None);
            assert!(p.latitude.is_none());
        } else {
            assert_eq!(p.anchor, Some(at(hub.main, 0)), "{:?}", p.station);
            assert!(p.latitude.is_some());
        }
    }
    let loose_start = stations
        .iter()
        .find(|p| p.station == at(hub.loose, 0))
        .unwrap();
    assert_eq!((loose_start.x, loose_start.y), (500.0, 250.0));
    assert!(survey.zero_datums[0].residual_m.unwrap() < 1e-9);
}

/// A loop end a closure archives (RS 9): its positions keep its own Station
/// ID (it is a point of its own), they show the kept end's name, its own
/// comment is hidden, and `shown_as` maps it to the kept end. Injection: read
/// node names, and Side 2 reads its own name.
#[test]
fn a_closure_archived_end_reads_as_its_kept_end() {
    let (mut project, hub) = hub_project();
    let closure = project
        .closures
        .iter_mut()
        .find(|c| c.id == hub.closure)
        .unwrap();
    closure.archived = Some(ClosureEnd::B);
    let (kept, archived) = (closure.a, closure.b);
    assert!(project.validate().is_empty(), "{:?}", project.validate());
    assert_ne!(project.station(archived).unwrap().name, "17");

    let survey = read_bytes(&encoded(&project), &with_stations()).unwrap();

    let side = survey.sections.iter().find(|s| s.id == hub.side).unwrap();
    assert_eq!(side.station_ids[2], archived);
    assert_eq!(name_at(&survey, at(hub.side, 2)), "17");
    assert_eq!(name_at(&survey, at(hub.main, 4)), "17");
    assert_eq!(
        survey.shown_as,
        std::collections::BTreeMap::from([(archived, kept)])
    );
    let comments: Vec<(StationId, &str)> = survey
        .station_comments
        .iter()
        .map(|c| (c.station, c.text.as_str()))
        .collect();
    assert_eq!(comments, [(at(hub.main, 2), "hub")]);
    assert_eq!(survey.loop_closures.len(), 1);
    super::tests::assert_names_unique_per_section(&survey);
    let stations = survey.stations.unwrap();
    let own = stations
        .iter()
        .find(|p| p.station == at(hub.side, 2))
        .unwrap();
    assert_eq!(own.station_id, archived, "its own point");
}

#[test]
fn a_json_file_reads_the_same_every_time_from_a_file_or_bytes() {
    let (project, _) = hub_project();
    let bytes = encoded(&project);
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("hub.stalx");
    std::fs::write(&path, &bytes).unwrap();

    let first = read_file_with(&path, &with_stations()).unwrap();
    let second = read_bytes(&bytes, &with_stations()).unwrap();

    assert_eq!(first, second);
    assert!(first
        .station_names
        .windows(2)
        .all(|w| w[0].station < w[1].station));
}

#[test]
fn whitespace_between_the_prefix_tokens_is_tolerated() {
    let (project, _) = hub_project();
    let bytes = edited(
        &encoded(&project),
        "{\"format\":\"stalx\",\"version\":",
        "{\n  \"format\" : \"stalx\" ,\n  \"version\" : ",
    );

    let survey = read_bytes(&bytes, &ReadOptions::default()).unwrap();

    assert_eq!(survey.format, FileFormat::Json);
    assert_eq!(survey.sections.len(), 4);
}

#[test]
fn a_newer_major_format_version_is_refused() {
    let (project, _) = hub_project();
    let bytes = edited(&encoded(&project), "\"version\":2,", "\"version\":3,");

    let err = read_bytes(&bytes, &ReadOptions::default()).unwrap_err();

    assert!(
        matches!(err, ReadError::NewerFormat { found: 3, supported } if supported == SUPPORTED_FORMAT_VERSION),
        "{err}"
    );
}

#[test]
fn malformed_truncated_and_inconsistent_json_is_corrupt() {
    let (project, _) = hub_project();
    let bytes = encoded(&project);
    let text = String::from_utf8(bytes.clone()).unwrap();
    // A closure onto a station the file does not hold.
    let closure_line = text
        .lines()
        .find(|l| l.contains("\"strategy\""))
        .unwrap()
        .to_string();
    let dangling = closure_line.replacen("\"b\":", "\"b\":999999,\"was_b\":", 1);
    for (what, input) in [
        ("truncated", bytes[..bytes.len() / 2].to_vec()),
        ("no end", edited(&bytes, ",\n\"end\":true}", "}")),
        (
            "a NaN",
            edited(&bytes, "\"sigma_scale\":1", "\"sigma_scale\":NaN"),
        ),
        (
            "a dangling closure",
            edited(&bytes, &closure_line, &dangling),
        ),
        (
            "other conventions",
            edited(&bytes, "\"length\":\"m\"", "\"length\":\"ft\""),
        ),
    ] {
        let err = read_bytes(&input, &ReadOptions::default()).unwrap_err();
        assert_eq!(
            invalid_kind(&err),
            Some(InvalidKind::Corrupt),
            "{what}: {err}"
        );
    }
}

/// A file that requires a feature this crate does not know and, read without
/// it, breaks a rule is made with a newer Stalagmight, never corrupt (review
/// finding C-file-format-2); without the unknown feature the same survey is.
#[test]
fn a_rule_broken_under_an_unknown_feature_is_newer_not_corrupt() {
    let (project, _) = hub_project();
    let bytes = encoded(&project);
    let text = String::from_utf8(bytes.clone()).unwrap();
    let closure_line = text
        .lines()
        .find(|l| l.contains("\"strategy\""))
        .unwrap()
        .to_string();
    let dangling = closure_line.replacen("\"b\":", "\"b\":999999,\"was_b\":", 1);
    let broken = edited(&bytes, &closure_line, &dangling);
    let newer = edited(&broken, "\"requires\":[]", "\"requires\":[\"zz-future\"]");
    let err = read_bytes(&newer, &ReadOptions::default()).unwrap_err();
    assert_eq!(
        invalid_kind(&err),
        Some(InvalidKind::NewerFeatures),
        "{err}"
    );
    assert!(err.to_string().contains("newer Stalagmight"), "{err}");
    let err = read_bytes(&broken, &ReadOptions::default()).unwrap_err();
    assert_eq!(invalid_kind(&err), Some(InvalidKind::Corrupt), "{err}");
}

#[test]
fn json_caps_refuse_with_the_readers_limit_names() {
    let (project, _) = hub_project();
    let bytes = encoded(&project);
    for (limits, want, max) in [
        (CountLimits::default().shots(3), Limit::Shots, 3),
        (CountLimits::default().sections(2), Limit::Sections, 2),
        (
            CountLimits::default().loop_closures(0),
            Limit::LoopClosures,
            0,
        ),
        (CountLimits::default().station_ids(4), Limit::StationIds, 4),
        (
            CountLimits::default().zero_datum_extras(0),
            Limit::ZeroDatumExtras,
            0,
        ),
        (CountLimits::default().placements(0), Limit::Placements, 0),
    ] {
        let err = read_bytes(&bytes, &ReadOptions::default().count_limits(limits)).unwrap_err();
        assert!(
            matches!(err, ReadError::TooComplex { what, count, max: m }
                if what == want && m == max && count == max + 1),
            "{want:?}: {err}"
        );
    }
    // The junction pairs are capped after the decode, like an SQLite file's
    // merges after its load.
    let err = read_bytes(
        &bytes,
        &ReadOptions::default().count_limits(CountLimits::default().station_merges(1)),
    )
    .unwrap_err();
    assert!(
        matches!(
            err,
            ReadError::TooComplex {
                what: Limit::StationMerges,
                count: 2,
                max: 1
            }
        ),
        "{err}"
    );
}

#[test]
fn an_unknown_required_feature_is_read_and_flagged() {
    let (project, _) = hub_project();
    let bytes = edited(
        &encoded(&project),
        "\"requires\":[]",
        "\"requires\":[\"from-the-future\"]",
    );

    let survey = read_bytes(&bytes, &ReadOptions::default()).unwrap();

    let note = survey.newer_content.unwrap();
    assert!(note.contains("from-the-future"), "{note}");
    assert_eq!(survey.sections.len(), 4);
}

#[test]
#[expect(clippy::panic, reason = "the panic is the input under test")]
fn the_json_path_keeps_the_deadline_and_panic_containment() {
    let (project, _) = hub_project();
    let bytes = encoded(&project);
    after_load(|| std::thread::sleep(std::time::Duration::from_millis(1_500)));
    let err = read_bytes(
        &bytes,
        &ReadOptions::default().deadline(std::time::Duration::from_secs(1)),
    )
    .unwrap_err();
    assert_eq!(invalid_kind(&err), Some(InvalidKind::Deadline), "{err}");

    after_load(|| panic!("boom"));
    let err = read_bytes(&bytes, &ReadOptions::default()).unwrap_err();
    assert!(
        matches!(&err, ReadError::Internal(m) if m == "boom"),
        "{err}"
    );
}

#[test]
fn an_oversized_json_file_is_refused_before_it_is_read() {
    let (project, _) = hub_project();
    let bytes = encoded(&project);
    let max = bytes.len() as u64 - 1;

    let err = read_bytes(&bytes, &ReadOptions::default().max_file_bytes(max)).unwrap_err();

    assert!(
        matches!(err, ReadError::TooLarge { max: m } if m == max),
        "{err}"
    );
}

#[test]
fn bytes_that_look_like_json_but_are_no_stalx_are_not_a_stalx() {
    for bytes in [
        b"{}".as_slice(),
        b"{\"format\":\"stalx\"}".as_slice(),
        b"\xef\xbb\xbf{\"format\":\"stalx\",\"version\":2}".as_slice(),
    ] {
        let err = read_bytes(bytes, &ReadOptions::default()).unwrap_err();
        assert!(
            matches!(
                invalid_kind(&err),
                Some(InvalidKind::NotSqlite | InvalidKind::Corrupt)
            ),
            "{:?}: {err}",
            String::from_utf8_lossy(bytes)
        );
    }
}

/// The station-graph survey an SQLite file converts to, saved as JSON, reads
/// to the same survey: the reader's model does not depend on the format.
#[test]
fn an_old_file_and_its_json_conversion_read_the_same() {
    let dir = TempDir::new().unwrap();
    let (mut original, loose) = super::tests::project_with_a_fix();
    original.surface_elevation = Some(12.5);
    original.zero_datums[1].entrance = Some(false);
    let section = original.add_section("North".to_owned(), "#aabbcc".to_owned());
    original.set_line_section(loose, Some(section));
    original.add_line(stalagmight_legacy::models::LineData {
        name: Some("Empty".to_owned()),
        surveyor: Some("Ada".to_owned()),
        date: "2025-03-04".parse().ok(),
        color: "#112233".to_owned(),
        ..Default::default()
    });
    let path = super::tests::save(&dir, &original);
    let from_sqlite = read_file_with(&path, &with_stations()).unwrap();
    let migrated = stalagmight_persistence::persistence::migrate::migrate_path(&path).unwrap();
    let json = encoded(&migrated.project);

    let from_json = read_bytes(&json, &with_stations()).unwrap();

    assert_eq!(from_sqlite.surface_elevation, Some(12.5));
    assert_eq!(from_sqlite.cave_sections[0].name, "North");
    assert_eq!(
        from_sqlite
            .sections
            .iter()
            .find(|line| line.id == loose)
            .unwrap()
            .cave_section_id,
        Some(section)
    );
    let empty = from_sqlite
        .sections
        .iter()
        .find(|line| line.shots.is_empty())
        .unwrap();
    assert_eq!(empty.surveyor.as_deref(), Some("Ada"));
    assert_eq!(empty.date.as_deref(), Some("2025-03-04"));
    assert_eq!(from_sqlite.zero_datums[1].station.index, 2);
    assert_eq!(from_sqlite.zero_datums[1].accuracy_m, Some(3.0));
    assert_eq!(from_sqlite.zero_datums[1].entrance, Some(false));
    assert_eq!(
        from_sqlite.zero_datums[1].correction,
        migrated.project.datums[1].correction
    );
    assert_eq!(
        from_sqlite.loop_closures[0].strategy,
        super::ClosureStrategy::Batch
    );
    assert_eq!(from_sqlite.format, FileFormat::Sqlite);
    assert_eq!(from_json.format, FileFormat::Json);
    let same = |survey: &Survey| {
        let mut s = survey.clone();
        s.format = FileFormat::Json;
        s.format_version = SUPPORTED_FORMAT_VERSION;
        s.schema_version = 0;
        for section in &mut s.sections {
            for shot in &mut section.shots {
                shot.uuid_derived = false;
            }
        }
        s
    };
    assert_eq!(same(&from_sqlite), same(&from_json));
}

/// A version 2 file an earlier build wrote (no `archived-stations`, a U1
/// alias row) reads as the app upgrades it: the junction keeps the station
/// on its longest line (Main, 30 m) on both sections, and Side's own "M2",
/// which the earlier build showed beside the junction's alias "S0", keeps
/// its name beside the junction's M2 (RS-FX5: Side shows the junction with
/// Main's dot, which counts for no uniqueness); the Station IDs tell them
/// apart.
#[test]
fn an_earlier_version_2_file_reads_upgraded() {
    let text = "{\"format\":\"stalx\",\"version\":2,\"solver\":1,\"requires\":[],\n\
        \"conventions\":{\"length\":\"m\",\"angles\":\"deg\",\"azimuth\":\"cw-from-north\",\
        \"inclination\":\"+down\",\"depth\":\"+down\",\"local\":\"enu-m\",\
        \"gps\":\"wgs84-deg\",\"temperature\":\"degC\"},\n\
        \"project\":{\"name\":\"Earlier\",\"created\":\"2026-11-01T00:00:00Z\",\
        \"modified\":\"2026-11-01T00:00:00Z\"},\n\
        \"counters\":{\"station\":20,\"closure\":1,\"section\":0},\n\
        \"stations\":[\n[0,\"M0\"],\n[1,\"M1\"],\n\
        [2,\"M2\",{\"aliases\":[[9,\"S0\",1]]}],\n[3,\"M2\"],\n[4,\"S2\"]\n],\n\
        \"lines\":[\n\
        {\"id\":0,\"name\":\"Main\",\"color\":\"#f00\",\"start\":0},\n\
        [\"u1\",1,15.0,0.0,0.0,0.0,0.0],\n[\"u2\",2,15.0,0.0,0.0,0.0,0.0],\n\
        {\"id\":1,\"name\":\"Side\",\"color\":\"#0f0\",\"start\":2},\n\
        [\"u3\",3,5.0,90.0,90.0,0.0,0.0],\n[\"u4\",4,5.0,90.0,90.0,0.0,0.0]\n],\n\
        \"placements\":[\n{\"station\":0,\"x\":0.0,\"y\":0.0}\n],\n\
        \"end\":true}\n";
    let survey = read_bytes(text.as_bytes(), &ReadOptions::default()).unwrap();
    assert_eq!(survey.newer_content, None);
    let (main, side) = (survey.sections[0].id, survey.sections[1].id);
    assert_eq!(name_at(&survey, at(main, 2)), "M2");
    assert_eq!(name_at(&survey, at(side, 0)), "M2");
    assert_eq!(name_at(&survey, at(side, 1)), "M2");
    let side_ids = &survey.sections[1].station_ids;
    assert_ne!(side_ids[0], side_ids[1]);
}

/// Record owners (RS-FX4): a junction merged into another with a record of
/// its own reads as the junction it is (each slot shows the kept station,
/// the archived ones nowhere), and a file whose record owners cycle is
/// corrupt, refused at once. Injection: drop A6 from `validate` and the
/// cycle reads.
#[test]
fn record_owners_read_and_a_cycle_is_corrupt() {
    let (mut project, hub) = hub_project();
    let far = project
        .add_line(meta("Far"), StartAt::New, vec![leg(0.0)])
        .unwrap();
    let far_start = project.line(far).unwrap().start;
    project.set_placement(far_start, -400.0, 90.0).unwrap();
    let loose_start = project.line(hub.loose).unwrap().start;
    let far_end = *project.line_stations(far).unwrap().last().unwrap();
    let branch_end = *project.line_stations(hub.branch).unwrap().last().unwrap();
    // Far's end merged into Loose's start (Loose's kept), then that junction
    // into Branch's end (Branch's kept): Far's station is archived inside
    // Loose's, which is archived in Branch's end.
    project
        .merge_stations_auto(far_end, loose_start, loose_start)
        .unwrap();
    project
        .merge_stations_auto(loose_start, branch_end, branch_end)
        .unwrap();
    assert!(project.validate().is_empty(), "{:?}", project.validate());
    let records = &project.station(branch_end).unwrap().archived;
    assert_eq!(
        records.iter().map(|r| (r.id, r.into)).collect::<Vec<_>>(),
        [(far_end, Some(loose_start)), (loose_start, None)]
    );
    let bytes = encoded(&project);
    let survey = read_bytes(&bytes, &ReadOptions::default()).unwrap();
    let kept = project.station(branch_end).unwrap().name.clone();
    for (section, index) in [(hub.loose, 0), (far, 1), (hub.branch, 1)] {
        assert_eq!(name_at(&survey, at(section, index)), kept);
    }
    let loose = survey.sections.iter().find(|s| s.id == hub.loose).unwrap();
    assert_eq!(loose.station_ids[0], branch_end);
    super::tests::assert_names_unique_per_section(&survey);

    let own = format!("{{\"id\":{loose_start},\"name\":");
    let cycle = edited(
        &bytes,
        &own,
        &format!("{{\"id\":{loose_start},\"into\":{far_end},\"name\":"),
    );
    let err = read_bytes(&cycle, &ReadOptions::default()).unwrap_err();
    assert_eq!(invalid_kind(&err), Some(InvalidKind::Corrupt), "{err}");
}

/// RS-FX5, the user's example: Main / 12 is kept at Branch's start (Branch's
/// own station there archived), and Branch's own 13th station keeps its
/// surveyed name "12". The reader lists "12" at both Branch positions, as
/// the app shows them, and the Station IDs keep them apart: Branch's start
/// is the junction's id (merged with Main's 12), its 12th position its own.
#[test]
fn a_sections_own_12_reads_apart_from_its_dotted_junction() {
    let mut p = Project::new("Dotted", None);
    let main = p
        .add_line(
            meta("Main"),
            StartAt::New,
            (0..14).map(|_| leg(0.0)).collect(),
        )
        .unwrap();
    let branch = p
        .add_line(
            meta("Branch"),
            StartAt::New,
            (0..12).map(|_| leg(0.0)).collect(),
        )
        .unwrap();
    let start = p.line(branch).unwrap().start;
    p.set_placement(start, 500.0, 500.0).unwrap();
    for line in [main, branch] {
        let chain: Vec<u32> = p.line(line).unwrap().stations().collect();
        for (i, s) in chain.into_iter().enumerate() {
            p.station_mut(s).unwrap().name = i.to_string();
        }
    }
    let m12 = p.line(main).unwrap().station(12).unwrap();
    let b0 = p.line(branch).unwrap().station(0).unwrap();
    let own_12 = p.line(branch).unwrap().station(12).unwrap();
    let out = p.merge_stations(b0, m12, m12, &[]).unwrap();
    assert!(out.identities.lettered.is_empty());
    assert!(p.validate().is_empty(), "{:?}", p.validate());

    let survey = read_bytes(&encoded(&p), &ReadOptions::default()).unwrap();
    assert_eq!(name_at(&survey, at(branch, 0)), "12");
    assert_eq!(name_at(&survey, at(branch, 12)), "12");
    assert_eq!(name_at(&survey, at(main, 12)), "12");
    let section = survey.sections.iter().find(|s| s.id == branch).unwrap();
    assert_eq!(section.station_ids[0], m12, "the junction's id");
    assert_eq!(section.station_ids[12], own_12, "Branch's own");
    assert_ne!(m12, own_12);
    assert!(survey
        .station_merges
        .iter()
        .any(|m| [m.a, m.b] == [at(main, 12), at(branch, 0)]
            || [m.a, m.b] == [at(branch, 0), at(main, 12)]));
    super::tests::assert_names_unique_per_section(&survey);
}

/// MECI-01: `georeference()` treats the frame datum's GPS as local `(0, 0)`
/// (solver v1) so a non-zero correction on the frame datum places the frame
/// datum station at its corrected offset `local_to_gps(cx, cy, frame_gps)`
/// (with `residual_m == hypot(cx, cy)`) and does NOT shift other datums by
/// `-frame.correction`.
#[test]
fn georeference_does_not_shift_frame_datum_by_its_own_correction() {
    use stalagmight_models::GpsCoordinates;
    let mut p = Project::new("Geo", None);
    let l1 = p
        .add_line(meta("Main"), StartAt::New, vec![leg(90.0)])
        .unwrap();
    let s0 = p.line(l1).unwrap().start;
    let frame_gps = GpsCoordinates::new(20.5, -87.25, 0.0).unwrap();
    p.set_datum(s0, None, frame_gps, None).unwrap();
    p.datums[0].correction = Some([10.0, -5.0]);

    // Second disconnected component anchored by an uncorrected datum: its
    // station must land on its own GPS without any `-frame.correction` shift.
    let l2 = p
        .add_line(meta("Other"), StartAt::New, vec![leg(0.0)])
        .unwrap();
    let s1 = p.line(l2).unwrap().start;
    let other_gps = GpsCoordinates::new(20.501, -87.249, 0.0).unwrap();
    p.set_datum(s1, None, other_gps, None).unwrap();

    let bytes = encoded(&p);
    let survey = read_bytes(&bytes, &with_stations()).unwrap();
    let stations = survey.stations.as_ref().unwrap();

    let pos0 = stations.iter().find(|st| st.station == at(l1, 0)).unwrap();
    let (exp_lat0, exp_lon0) =
        stalagmight_models::geo::local_to_gps(10.0, -5.0, &frame_gps).unwrap();
    assert!(
        (pos0.latitude.unwrap() - exp_lat0).abs() < 1e-9,
        "frame datum lat mismatch: got {:?}, expected {exp_lat0}",
        pos0.latitude
    );
    assert!(
        (pos0.longitude.unwrap() - exp_lon0).abs() < 1e-9,
        "frame datum lon mismatch: got {:?}, expected {exp_lon0}",
        pos0.longitude
    );
    let frame_datum = survey
        .zero_datums
        .iter()
        .find(|d| d.station == at(l1, 0))
        .unwrap();
    assert!(
        (frame_datum.residual_m.unwrap() - 10.0_f64.hypot(-5.0)).abs() < 1e-6,
        "frame datum residual should reflect its correction: {:?}",
        frame_datum.residual_m
    );

    let pos1 = stations.iter().find(|st| st.station == at(l2, 0)).unwrap();
    assert!(
        (pos1.latitude.unwrap() - other_gps.latitude).abs() < 1e-6,
        "other datum lat shifted by -frame.correction: {:?}",
        pos1.latitude
    );
    assert!(
        (pos1.longitude.unwrap() - other_gps.longitude).abs() < 1e-6,
        "other datum lon shifted by -frame.correction: {:?}",
        pos1.longitude
    );
}

/// C1: a hub station with a large name referenced across many lines is refused
/// with `ReadError::TooComplex { what: Limit::StationNames, .. }` before
/// cloning strings.
#[test]
fn hub_station_name_amplification_is_refused_before_allocating() {
    let mut p = Project::new("Amp", None);
    let first = p
        .add_line(meta("L0"), StartAt::New, vec![leg(0.0)])
        .unwrap();
    let hub = p.line(first).unwrap().start;
    p.station_mut(hub).unwrap().name = "N".repeat(20 * 1024);
    for i in 1..100 {
        p.add_line(meta(&format!("L{i}")), StartAt::Station(hub), Vec::new())
            .unwrap();
    }
    p.set_placement(hub, 0.0, 0.0).unwrap();
    let bytes = encoded(&p);
    // 100 lines * 20 KiB = 2 MiB > 1 MiB cap when max_file_bytes = 256 KiB.
    let opts = ReadOptions::default().max_file_bytes(256 * 1024);
    let err = read_bytes(&bytes, &opts).unwrap_err();
    assert!(
        matches!(
            err,
            ReadError::TooComplex {
                what: Limit::StationNames,
                ..
            }
        ),
        "expected TooComplex(StationNames), got {err:?}"
    );
}

/// M7: non-stalx binaries and UTF-8-BOM CSVs return `InvalidKind::NotSqlite`,
/// while BOM-prefixed v2 `.stalx` files still return `InvalidKind::Corrupt`.
#[test]
fn bom_csv_and_non_stalx_return_not_sqlite_while_bom_stalx_is_corrupt() {
    let bom_csv = b"\xef\xbb\xbfa,b,c\n1,2,3\n";
    let err_csv = read_bytes(bom_csv, &ReadOptions::default()).unwrap_err();
    assert_eq!(invalid_kind(&err_csv), Some(InvalidKind::NotSqlite));

    let random_bin = b"\x89PNG\r\n\x1a\nnot a stalx";
    let err_bin = read_bytes(random_bin, &ReadOptions::default()).unwrap_err();
    assert_eq!(invalid_kind(&err_bin), Some(InvalidKind::NotSqlite));

    let (p, _) = hub_project();
    let mut bom_stalx = vec![0xef, 0xbb, 0xbf];
    bom_stalx.extend_from_slice(&encoded(&p));
    let err_bom = read_bytes(&bom_stalx, &ReadOptions::default()).unwrap_err();
    assert_eq!(invalid_kind(&err_bom), Some(InvalidKind::Corrupt));
}

fn shared_teams(lines: usize, teams: usize, people: usize, padding: usize) -> Vec<u8> {
    use stalagmight_models::{Person, SurveyCredit};
    use std::sync::Arc;
    let mut p = Project::new("Teams", None);
    let credits: Vec<_> = (0..teams)
        .map(|team| {
            Arc::new(SurveyCredit {
                surveyors: (0..people)
                    .map(|i| Person::named(&format!("{team}-{i}{}", "x".repeat(padding))).unwrap())
                    .collect(),
                ..Default::default()
            })
        })
        .collect();
    for i in 0..lines {
        let id = p
            .add_line(
                meta(&format!("L{i}")),
                StartAt::New,
                vec![leg(0.0); teams * 2],
            )
            .unwrap();
        let line = p.line_mut(id).unwrap();
        for (j, shot) in line.shots.iter_mut().enumerate() {
            shot.credit = Some(Arc::clone(&credits[j % teams]));
        }
        let start = line.start;
        p.set_placement(start, 0.0, 0.0).unwrap();
    }
    encoded(&p)
}

#[test]
fn shared_teams_are_charged_once_per_section() {
    let bytes = shared_teams(20, 8, 512, 0);
    let limit = 20 * 8 * 512;
    let options =
        |max| ReadOptions::default().count_limits(CountLimits::default().credit_people(max));
    assert!(matches!(
        read_bytes(&bytes, &options(limit - 1)),
        Err(ReadError::TooComplex {
            what: Limit::CreditPeople,
            ..
        })
    ));
    assert!(read_bytes(&bytes, &options(limit)).is_ok());
}

#[test]
fn surveyor_text_expansion_is_refused_before_summaries() {
    let bytes = shared_teams(40, 1, 64, 500);
    let opts = ReadOptions::default().max_file_bytes(256 * 1024);
    assert!(matches!(
        read_bytes(&bytes, &opts),
        Err(ReadError::TooComplex {
            what: Limit::CreditBytes,
            max: 1_048_576,
            ..
        })
    ));
}

#[test]
fn model_conversion_refuses_an_expired_deadline() {
    let (project, _) = hub_project();
    let meta = super::survey::ReadMeta {
        format: FileFormat::Json,
        format_version: SUPPORTED_FORMAT_VERSION,
        schema_version: 0,
        derived_uuids: &std::collections::HashSet::new(),
        unresolved_references: 0,
        newer_content: None,
    };
    let err = Survey::from_model(&project, &meta, true, std::time::Instant::now()).unwrap_err();
    assert_eq!(invalid_kind(&err), Some(InvalidKind::Deadline));
}

#[test]
fn leading_json_whitespace_can_span_multiple_probe_and_reader_buffers() {
    let (project, _) = hub_project();
    let mut bytes = b" \t\r\n".repeat(40_000);
    bytes.extend(stalx_v2::encode(&project, &Extras::default(), Mode::Normal).unwrap());
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("padded.stalx");
    std::fs::write(&path, &bytes).unwrap();
    let options = ReadOptions::default();
    let from_bytes = read_bytes(&bytes, &options).unwrap();
    let from_file = read_file_with(&path, &options).unwrap();
    assert_eq!(from_file, from_bytes);
    let header = stalx_v2::probe_path(&path).unwrap();
    assert!(header.complete);
    assert_eq!(header.project.unwrap().name, project.name);
}

#[cfg(unix)]
#[test]
fn read_file_refuses_a_fifo_before_opening() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("pipe.stalx");
    assert!(std::process::Command::new("mkfifo")
        .arg(&path)
        .status()
        .unwrap()
        .success());
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let result = read_file_with(&path, &ReadOptions::default());
        let _ = tx.send(
            matches!(result, Err(ReadError::Io(e)) if e.kind() == std::io::ErrorKind::InvalidInput),
        );
    });
    assert!(rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap());
}

#[test]
fn demoted_merges_count_as_closures_in_both_formats() {
    let dir = TempDir::new().unwrap();
    let path = super::tests::save(&dir, &super::tests::full_project());
    rusqlite::Connection::open(&path).unwrap().execute_batch(
        "DELETE FROM loop_closures;
         INSERT INTO station_merges (station_a_section,station_a_index,station_b_section,station_b_index,merged_at)
         SELECT min(id),4,max(id),2,'2025-01-02T00:00:00Z' FROM sections;"
    ).unwrap();
    let migrated = stalagmight_persistence::persistence::migrate::migrate_path(&path).unwrap();
    assert_eq!(migrated.project.closures.len(), 1);
    let opts = ReadOptions::default().count_limits(CountLimits::default().loop_closures(0));
    for result in [
        read_file_with(&path, &opts),
        read_bytes(&encoded(&migrated.project), &opts),
    ] {
        assert!(matches!(
            result,
            Err(ReadError::TooComplex {
                what: Limit::LoopClosures,
                ..
            })
        ));
    }
}

#[test]
fn converted_sqlite_and_json_enforce_identical_station_graph_limits() {
    let dir = TempDir::new().unwrap();
    let mut legacy = super::tests::full_project();
    // Add a datum-less disconnected line so migration emits a Placement too.
    legacy.add_line(stalagmight_legacy::models::LineData {
        name: Some("Loose".to_owned()),
        color: "#112233".to_owned(),
        shots: vec![stalagmight_legacy::models::ShotData {
            azimuth_in: 90.0,
            azimuth_out: 90.0,
            length: 10.0,
            depth_in: 5.0,
            depth_out: 5.0,
            ..Default::default()
        }],
        ..Default::default()
    });
    legacy.imported_file_hashes.push("hash-a".to_owned());
    let path = super::tests::save(&dir, &legacy);
    let migrated = stalagmight_persistence::persistence::migrate::migrate_path(&path).unwrap();
    assert!(!migrated.project.placements.is_empty());
    assert!(migrated
        .project
        .stations
        .values()
        .any(|s| !s.archived.is_empty()));
    assert!(!migrated.project.imported_file_hashes.is_empty());
    let v2_bytes = encoded(&migrated.project);

    for (limits, expected) in [
        (CountLimits::default().placements(0), Limit::Placements),
        (CountLimits::default().archived(0), Limit::Archived),
        (CountLimits::default().import_hashes(0), Limit::ImportHashes),
    ] {
        let opts = ReadOptions::default().count_limits(limits);
        for (label, result) in [
            ("sqlite", read_file_with(&path, &opts)),
            ("json", read_bytes(&v2_bytes, &opts)),
        ] {
            assert!(
                matches!(result, Err(ReadError::TooComplex { what, .. }) if what == expected),
                "{label} should refuse {expected:?}: {result:?}"
            );
        }
    }

    let ok_opts = ReadOptions::default();
    let from_sqlite = read_file_with(&path, &ok_opts).unwrap();
    let from_json = read_bytes(&v2_bytes, &ok_opts).unwrap();
    assert_eq!(from_sqlite.sections.len(), from_json.sections.len());
}

#[test]
fn json_read_file_skips_temp_dir_copy() {
    let dir = TempDir::new().unwrap();
    let (project, _) = hub_project();
    let v2_bytes = encoded(&project);
    let path = dir.path().join("direct.stalx");
    std::fs::write(&path, &v2_bytes).unwrap();

    // Point temp_dir at a nonexistent path: JSON reads must never create a
    // private temp dir or copy bytes to disk.
    let missing_temp = dir.path().join("must-not-be-used");
    let opts = ReadOptions::default()
        .with_stations(true)
        .temp_dir(&missing_temp);
    let from_file = read_file_with(&path, &opts).unwrap();
    let from_bytes = read_bytes(&v2_bytes, &ReadOptions::default().with_stations(true)).unwrap();
    assert_eq!(from_file, from_bytes);
    assert!(!missing_temp.exists());
}

#[test]
fn skip_non_survey_matches_full_decode_validation_and_limits() {
    use stalagmight_persistence::persistence::stalx_v2::{
        decode, DecodeOptions, Extras, History, IgnoredWarning, Mode, RawJson,
    };

    let (project, _) = hub_project();
    let shot_uuid = project.lines()[0].shots[0].uuid.clone();
    let mut extras = Extras::default();
    extras
        .local
        .display
        .insert("showGrid".into(), "true".into());
    extras.local.keep_legacy_display = true;
    extras.history = History {
        undo: vec![RawJson::parse(r#"{"t":"2026-01-01T00:00:00Z","k":"edit","ops":[]}"#).unwrap()],
        redo: vec![RawJson::parse(r#"{"t":"2026-01-01T00:01:00Z","k":"edit","ops":[]}"#).unwrap()],
    };
    extras.ignored_warnings = vec![IgnoredWarning {
        shot: shot_uuid.clone(),
        code: "SHORT_SHOT".to_string(),
        at: project.created_at,
        comment: Some("verified".to_string()),
    }];
    let bytes = stalx_v2::encode(&project, &extras, Mode::Normal).unwrap();

    // Full decode vs skip_non_survey decode produce identical survey models.
    let full = decode(&bytes, &DecodeOptions::default()).unwrap();
    let skipped = decode(
        &bytes,
        &DecodeOptions {
            skip_non_survey: true,
            ..DecodeOptions::default()
        },
    )
    .unwrap();
    assert_eq!(full.project, skipped.project);
    assert_eq!(full.read_only(), skipped.read_only());
    assert!(skipped.extras.history.is_empty());
    assert!(skipped.extras.ignored_warnings.is_empty());

    // Reader still enforces CountLimits::ignored_warnings.
    let err = read_bytes(
        &bytes,
        &ReadOptions::default().count_limits(CountLimits::default().ignored_warnings(0)),
    )
    .unwrap_err();
    assert!(
        matches!(
            err,
            ReadError::TooComplex {
                what: Limit::IgnoredWarnings,
                count: 1,
                max: 0
            }
        ),
        "{err:?}"
    );

    // Reader still flags Tier-1 unknown keys inside ignored_warnings.
    let text = String::from_utf8(bytes.clone()).unwrap();
    let with_unknown = text.replacen(
        "\"comment\":\"verified\"",
        "\"comment\":\"verified\",\"future_flag\":true",
        1,
    );
    let survey = read_bytes(with_unknown.as_bytes(), &ReadOptions::default()).unwrap();
    assert!(
        survey
            .newer_content
            .as_deref()
            .is_some_and(|s| s.contains("future_flag")),
        "unknown key inside ignored_warnings must still surface in newer_content"
    );

    // Reader still rejects malformed ignored_warnings rows and broken history JSON syntax.
    let bad_ignore = text.replacen("\"code\":\"SHORT_SHOT\"", "\"code\":123", 1);
    let err = read_bytes(bad_ignore.as_bytes(), &ReadOptions::default()).unwrap_err();
    assert_eq!(invalid_kind(&err), Some(InvalidKind::Corrupt), "{err}");

    let bad_history = text.replacen("\"history\":{\"undo\":", "\"history\":{broken:", 1);
    let err = read_bytes(bad_history.as_bytes(), &ReadOptions::default()).unwrap_err();
    assert_eq!(invalid_kind(&err), Some(InvalidKind::Corrupt), "{err}");
}

#[test]
fn hostile_summary_counts_do_not_over_allocate() {
    let (project, _) = hub_project();
    let bytes = encoded(&project);
    let text = String::from_utf8(bytes).unwrap();
    // Inflate summary hints to huge numbers on a multi-megabyte padded file
    // so upfront pre-reservation is bounded by the 16_384 cap and divisors.
    let stations_from = format!("\"stations\":{}", project.stations.len());
    let lines_from = format!("\"lines\":{}", project.lines().len());
    let mut hostile = text
        .replacen(&stations_from, "\"stations\":999999999", 1)
        .replacen(&lines_from, "\"lines\":999999999", 1);
    assert!(hostile.contains("\"stations\":999999999"));
    assert!(hostile.contains("\"lines\":999999999"));
    let pad = " ".repeat(2 * 1024 * 1024);
    hostile.insert_str(0, &pad);

    let survey = read_bytes(hostile.as_bytes(), &ReadOptions::default()).unwrap();
    assert_eq!(survey.sections.len(), 4);
}

#[test]
fn secondary_array_limit_is_checked_before_decoding_invalid_rows() {
    let (project, _) = hub_project();
    let text = String::from_utf8(encoded(&project)).unwrap();
    let with_invalid_ignore = text.replacen(
        "\"end\":true}",
        "\"ignored_warnings\":[{}],\n\"end\":true}",
        1,
    );
    let err = read_bytes(
        with_invalid_ignore.as_bytes(),
        &ReadOptions::default().count_limits(CountLimits::default().ignored_warnings(0)),
    )
    .unwrap_err();
    assert!(
        matches!(
            err,
            ReadError::TooComplex {
                what: Limit::IgnoredWarnings,
                count: 1,
                max: 0
            }
        ),
        "limit check must fire before field validation: {err:?}"
    );

    // Without the cap, the same invalid row still fails as corrupt.
    let err = read_bytes(with_invalid_ignore.as_bytes(), &ReadOptions::default()).unwrap_err();
    assert_eq!(invalid_kind(&err), Some(InvalidKind::Corrupt), "{err}");
}

#[test]
fn leading_whitespace_non_stalx_file_is_rejected_and_cap_enforced() {
    let dir = TempDir::new().unwrap();
    let non_stalx = dir.path().join("spaces-non-stalx.bin");
    let mut content = vec![b' '; 128 * 1024];
    content.extend_from_slice(b"NOT A STALX FILE");
    std::fs::write(&non_stalx, &content).unwrap();
    let err = read_file_with(&non_stalx, &ReadOptions::default()).unwrap_err();
    assert_eq!(invalid_kind(&err), Some(InvalidKind::NotSqlite), "{err}");

    let (project, _) = hub_project();
    let json = encoded(&project);
    let padded_path = dir.path().join("spaces-over-cap.stalx");
    let mut padded = vec![b' '; 32 * 1024];
    padded.extend_from_slice(&json);
    std::fs::write(&padded_path, &padded).unwrap();
    let cap = (padded.len() - 1) as u64;
    let err =
        read_file_with(&padded_path, &ReadOptions::default().max_file_bytes(cap)).unwrap_err();
    assert!(
        matches!(err, ReadError::TooLarge { max } if max == cap),
        "{err:?}"
    );
}

#[test]
#[ignore = "bench: run on demand in release"]
#[expect(clippy::print_stdout, reason = "benchmark output")]
fn bench_json_read_v2() {
    use stalagmight_persistence::persistence::stalx_v2::{History, IgnoredWarning, RawJson};
    use std::time::{Duration, Instant};

    let mut p = Project::new("Reader Bench", Some("Synthetic".to_string()));
    for i in 0..800usize {
        let shots: Vec<ShotData> = (0..25)
            .map(|j| ShotData {
                uuid: Some(format!("11111111-{i:04x}-4000-8000-{j:012x}")),
                azimuth_in: ((i * 13 + j * 7) % 360) as f64,
                azimuth_out: ((i * 13 + j * 7) % 360) as f64,
                length: 5.25,
                depth_in: 10.0,
                depth_out: 10.5,
                left: Some(2.0),
                right: Some(2.5),
                up: Some(1.5),
                down: Some(1.0),
                ..Default::default()
            })
            .collect();
        let start = if i == 0 {
            StartAt::New
        } else {
            StartAt::Station(p.lines()[0].start)
        };
        p.add_line(meta(&format!("L{i}")), start, shots).unwrap();
    }
    let first = p.lines()[0].start;
    p.set_placement(first, 0.0, 0.0).unwrap();

    let mut extras = Extras::default();
    extras.history = History {
        undo: (0..100)
            .map(|i| {
                RawJson::parse(&format!(
                    r#"{{"t":"2026-12-01T12:00:{:02}Z","k":"edit","payload":"{}"}}"#,
                    i % 60,
                    "x".repeat(4096)
                ))
                .unwrap()
            })
            .collect(),
        redo: Vec::new(),
    };
    extras.ignored_warnings = p
        .lines()
        .iter()
        .take(40)
        .flat_map(|l| &l.shots)
        .map(|s| IgnoredWarning {
            shot: s.uuid.clone(),
            code: "SHORT_SHOT".to_string(),
            at: p.created_at,
            comment: Some("verified".to_string()),
        })
        .collect();

    let bytes = stalx_v2::encode(&p, &extras, Mode::Normal).unwrap();
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("reader-bench.stalx");
    std::fs::write(&path, &bytes).unwrap();

    fn time_fn(reps: usize, mut f: impl FnMut()) -> f64 {
        f();
        let mut samples: Vec<Duration> = (0..reps)
            .map(|_| {
                let t = Instant::now();
                f();
                t.elapsed()
            })
            .collect();
        samples.sort();
        samples[samples.len() / 2].as_secs_f64() * 1e3
    }

    let bytes_ms = time_fn(7, || {
        let s = read_bytes(&bytes, &ReadOptions::default()).unwrap();
        assert_eq!(s.sections.len(), 800);
    });
    let file_ms = time_fn(7, || {
        let s = read_file_with(&path, &ReadOptions::default()).unwrap();
        assert_eq!(s.sections.len(), 800);
    });
    let stations_ms = time_fn(7, || {
        let s = read_file_with(&path, &with_stations()).unwrap();
        assert!(s.stations.is_some());
    });
    println!(
        "| stalx-reader 20k shots + 400KB history + 1k ignores | {} bytes | read_bytes {bytes_ms:.2} ms | read_file {file_ms:.2} ms | read_file+stations {stations_ms:.2} ms |",
        bytes.len()
    );
}
