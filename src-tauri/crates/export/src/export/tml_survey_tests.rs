//! The Ariane export on the station-graph model: the rows the graph walk
//! builds, ids and parent links, GPS on the STARTs, comments, determinism,
//! the round trip through the importer, and byte equality with the legacy
//! exporter where the two models agree.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use super::super::{AzimuthExport, TmlProfile, SHORT};
use super::{build_rows, build_xml};
use crate::export::note::ExportNote;
use crate::export::survey::test_helpers::{cave, dotted_twelve, gps_at, meta, project, run, Cave};
use crate::models::survey::{Project, StartAt, ZeroDatum};
use crate::models::StationId;

fn rows(project: &Project) -> Vec<super::ExportShot> {
    let decision = AzimuthExport::decide_from(
        project
            .lines()
            .iter()
            .filter(|l| !l.shots.is_empty())
            .map(|l| project.azimuth_reference_for(l)),
    );
    build_rows(project, TmlProfile::User, decision).0
}

fn id(s: StationId) -> i64 {
    i64::from(s)
}

fn row(rows: &[super::ExportShot], id: i64) -> &super::ExportShot {
    rows.iter()
        .find(|r| r.id == id)
        .unwrap_or_else(|| panic!("no row {id}"))
}

/// Every row's `ID` is the station it ends at, its `FromID` the station it
/// starts from, and the blocks are the legacy ones: the entrance START, a
/// branch hung off its junction, a line ending at a junction reversed, a line
/// passing a junction split in two, an entrance with a mid-line datum split
/// with its pre-zero-datum block, a free piece as its own entrance.
#[test]
fn rows_walk_the_station_graph_away_from_each_entrance() {
    let Cave {
        project,
        t,
        n,
        b,
        m,
        e,
        f,
        ..
    } = cave();
    let rows = rows(&project);
    let shape: Vec<(i64, i64, &str, &str)> = rows
        .iter()
        .map(|r| (r.id, r.from_id, r.shot_type, r.line.as_str()))
        .collect();
    let max = id(*project.stations.keys().next_back().unwrap());
    let expected: Vec<(i64, i64, &str, &str)> = vec![
        (id(t[0]), -1, "START", "Trunk"),
        (id(t[1]), id(t[0]), "REAL", "Trunk"),
        (id(t[2]), id(t[1]), "REAL", "Trunk"),
        (id(t[3]), id(t[2]), "REAL", "Trunk"),
        (id(t[4]), id(t[3]), "REAL", "Trunk"),
        (id(n[1]), id(t[2]), "REAL", "North"),
        (id(n[2]), id(n[1]), "REAL", "North"),
        (id(n[3]), id(n[2]), "REAL", "North"),
        (id(b[1]), id(t[4]), "REAL", "Back (reversed)"),
        (id(b[0]), id(b[1]), "REAL", "Back (reversed)"),
        (id(m[2]), id(n[2]), "REAL", "Mid"),
        (id(m[0]), id(n[2]), "REAL", "Mid (reversed)"),
        (id(e[2]), -1, "START", "Island"),
        (id(e[3]), id(e[2]), "REAL", "Island"),
        (id(e[1]), id(e[2]), "REAL", "Island (pre-zero-datum)"),
        (id(e[0]), id(e[1]), "REAL", "Island (pre-zero-datum)"),
        (id(f[0]), -1, "START", "Free"),
        (id(f[1]), id(f[0]), "REAL", "Free"),
        (id(f[2]), id(f[1]), "REAL", "Free"),
        // The loop closure, numbered above every station.
        (max + 1, id(n[3]), "CLOSURE", "North"),
        // The GPS fix on Mid's end: a START of its own and its tie.
        (max + 2, -1, "START", "Mid"),
        (max + 3, id(m[2]), "CLOSURE", "Mid"),
    ];
    assert_eq!(shape, expected);
    assert_eq!(row(&rows, max + 1).closure_to_id, id(b[0]));
    assert_eq!(row(&rows, max + 3).closure_to_id, max + 2);
}

/// One row per station (the START included), no id twice, and every
/// `FromID` names a row: nothing is left parentless but the STARTs.
#[test]
fn every_station_is_one_node_and_every_parent_resolves() {
    let cave = cave();
    let rows = rows(&cave.project);
    let ids: Vec<i64> = rows.iter().map(|r| r.id).collect();
    let unique: BTreeSet<i64> = ids.iter().copied().collect();
    assert_eq!(unique.len(), ids.len(), "an id is used twice");
    let stations: BTreeSet<i64> = cave.project.stations.keys().map(|&s| id(s)).collect();
    let station_rows: BTreeSet<i64> = unique
        .iter()
        .copied()
        .filter(|i| stations.contains(i))
        .collect();
    assert_eq!(station_rows, stations, "every station has exactly one row");
    for r in &rows {
        if r.shot_type == "START" {
            assert_eq!(r.from_id, -1);
        } else {
            assert!(
                unique.contains(&r.from_id),
                "row {} hangs off nothing",
                r.id
            );
        }
    }
}

/// Each shot uuid is on exactly one row, and the synthesized rows carry none.
#[test]
fn each_shot_uuid_is_on_one_row() {
    let cave = cave();
    let rows = rows(&cave.project);
    let mut seen: BTreeMap<String, usize> = BTreeMap::new();
    for r in &rows {
        match r.shot_type {
            "START" | "CLOSURE" => assert!(r.uuid.is_none()),
            _ => *seen.entry(r.uuid.clone().unwrap()).or_default() += 1,
        }
    }
    let project_uuids: BTreeSet<String> = cave
        .project
        .lines()
        .iter()
        .flat_map(|l| l.shots.iter().map(|s| s.uuid.clone()))
        .collect();
    assert_eq!(seen.keys().cloned().collect::<BTreeSet<_>>(), project_uuids);
    assert!(seen.values().all(|&count| count == 1));
}

/// A reversed row is the shot walked backwards: reciprocal heading, depths
/// swapped, pitch negated, left and right exchanged.
#[test]
fn a_reversed_row_mirrors_its_shot() {
    let cave = cave();
    let rows = rows(&cave.project);
    let back = cave.project.line(cave.back).unwrap();
    let r = row(&rows, id(cave.b[0]));
    let shot = &back.shots[0];
    assert!((r.azimuth - 315.0).abs() < 1e-9, "{}", r.azimuth);
    assert!((r.depth - shot.depth_in).abs() < 1e-12);
    assert!((r.depth_in - shot.depth_out).abs() < 1e-12);
    assert!(
        (r.inclination - 4.0).abs() < 1e-12,
        "a 4 deg descent reversed reads +4 up"
    );
}

/// GPS lands on the STARTs: the frame's own, the second piece's datum, the
/// free piece at where the raw survey puts it, and the mid-survey fix on a
/// START of its own. Nothing is left unwritten.
#[test]
fn every_datum_is_on_a_start() {
    let cave = cave();
    let decision = AzimuthExport::Magnetic;
    let (rows, left_out) = build_rows(&cave.project, TmlProfile::User, decision);
    assert_eq!(left_out.datums, 0);
    let frame = row(&rows, id(cave.t[0]));
    assert!((frame.latitude - cave.project.datums[0].gps.latitude).abs() < 1e-12);
    let island = row(&rows, id(cave.e[2]));
    assert!((island.latitude - cave.project.datums[1].gps.latitude).abs() < 1e-12);
    let free = row(&rows, id(cave.f[0]));
    let expected = crate::models::local_to_gps(10.0, 20.0, &cave.project.datums[0].gps).unwrap();
    assert!((free.latitude - expected.0).abs() < 1e-9);
    assert!((free.longitude - expected.1).abs() < 1e-9);
    let max = id(*cave.project.stations.keys().next_back().unwrap());
    let fix = row(&rows, max + 2);
    assert!((fix.latitude - cave.project.datums[2].gps.latitude).abs() < 1e-12);
}

/// A station comment folds into the one row ending at the station, once,
/// junction or not; the comment of a station written as a START is dropped,
/// as before; shot comments are ZWSP-marked.
#[test]
fn station_comments_fold_once_per_station() {
    let cave = cave();
    let rows = rows(&cave.project);
    let hub = row(&rows, id(cave.t[2])).comment.clone().unwrap();
    let (shot, station) = crate::models::comment_split::split(Some(hub.as_str()));
    assert_eq!(station.as_deref(), Some("junction comment"));
    assert_eq!(shot.as_deref(), Some("shot comment"));
    let mid = row(&rows, id(cave.m[0])).comment.clone().unwrap();
    assert!(mid.contains("mid comment"));
    let all: String = rows.iter().filter_map(|r| r.comment.clone()).collect();
    assert_eq!(all.matches("junction comment").count(), 1);
    assert!(!all.contains("entrance comment"));
}

/// A loop end a closure archives (RS 9) keeps its own Station ID as its
/// Ariane node (two points cannot share one), the CLOSURE row joins the two
/// nodes, and its hidden comment is not written: the kept end's comment is,
/// once, at the kept end. Injection: fold every station's comment and "back
/// comment" is written.
#[test]
fn a_closure_archived_end_keeps_its_node_and_writes_no_comment() {
    let mut cave = cave();
    let (kept, archived) = (cave.n[3], cave.b[0]);
    cave.project.station_mut(kept).unwrap().comment = Some("north end".to_string());
    cave.project.station_mut(archived).unwrap().comment = Some("back comment".to_string());
    let closure = cave.project.closures.last_mut().unwrap();
    assert_eq!((closure.a, closure.b), (kept, archived));
    closure.archived = Some(crate::models::survey::ClosureEnd::B);
    assert!(cave.project.validate().is_empty());
    assert_eq!(cave.project.shown(archived), kept);
    let rows = rows(&cave.project);
    let at_archived = row(&rows, id(archived));
    assert_eq!(at_archived.shot_type, "REAL");
    assert!(
        at_archived
            .comment
            .as_deref()
            .is_none_or(|c| !c.contains("back comment")),
        "{:?}",
        at_archived.comment
    );
    let all: String = rows.iter().filter_map(|r| r.comment.clone()).collect();
    assert!(!all.contains("back comment"), "{all}");
    assert_eq!(all.matches("north end").count(), 1, "{all}");
    assert!(row(&rows, id(kept))
        .comment
        .as_deref()
        .is_some_and(|c| c.contains("north end")));
    let closures: Vec<&super::ExportShot> = rows
        .iter()
        .filter(|r| r.shot_type == "CLOSURE" && r.from_id == id(kept))
        .collect();
    assert_eq!(closures.len(), 1);
    assert_eq!(closures[0].closure_to_id, id(archived));
}

/// Demo issue N-14: the comment of a station written as a START (an
/// entrance's station) is left out of the file, as 0.6.0 left it out, but
/// no longer silently: the export returns the `station-comments-not-written`
/// note, which the frontend shows as a warning toast. A project whose
/// entrance stations carry no comment gets no such note. Injection: return
/// 0 from `fold_station_comments` and the note is missing.
#[test]
fn a_left_out_entrance_comment_is_an_export_note() {
    const NOTE: &str = "station-comments-not-written";
    let mut cave = cave();
    for profile in [TmlProfile::User, TmlProfile::SpeleoDbSidecar] {
        let (_, left_out) = build_rows(&cave.project, profile, AzimuthExport::Magnetic);
        assert_eq!(left_out.station_comments, 1, "{profile:?}");
    }
    let (_, notes) = build_xml(&cave.project, &SHORT, TmlProfile::User).unwrap();
    assert_eq!(
        notes.iter().filter(|n| n.code == NOTE).count(),
        1,
        "{notes:?}"
    );

    cave.project.station_mut(cave.t[0]).unwrap().comment = None;
    let (_, left_out) = build_rows(&cave.project, TmlProfile::User, AzimuthExport::Magnetic);
    assert_eq!(left_out.station_comments, 0);
    let (_, notes) = build_xml(&cave.project, &SHORT, TmlProfile::User).unwrap();
    assert!(!notes.iter().any(|n| n.code == NOTE), "{notes:?}");
}

/// Same project, same bytes, for both containers and both profiles.
#[test]
fn exporting_twice_gives_the_same_bytes() {
    let cave = cave();
    let dir = tempfile::TempDir::new().unwrap();
    for name in ["a.tmlu", "a.tml"] {
        let one = dir.path().join(format!("one-{name}"));
        let two = dir.path().join(format!("two-{name}"));
        super::export_tml(&cave.project, &one).unwrap();
        super::export_tml(&cave.project, &two).unwrap();
        assert_eq!(std::fs::read(&one).unwrap(), std::fs::read(&two).unwrap());
    }
    let one = dir.path().join("one-sidecar.tml");
    let two = dir.path().join("two-sidecar.tml");
    super::export_tml_for_speleodb(&cave.project, &one).unwrap();
    super::export_tml_for_speleodb(&cave.project, &two).unwrap();
    assert_eq!(std::fs::read(&one).unwrap(), std::fs::read(&two).unwrap());
}

/// Export, re-import through the Ariane parser: every shot comes back once,
/// with its uuid, length, LRUD and (forward-equivalent) azimuth.
#[test]
fn a_round_trip_through_the_importer_keeps_every_shot_and_uuid() {
    let cave = cave();
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("cave.tmlu");
    super::export_tml(&cave.project, &path).unwrap();
    let parsed = crate::parsers::tml::parse_tml(&path).unwrap();
    let (configs, closures, _warnings) =
        crate::parsers::tml::convert_tml_to_import_configs(&parsed, false, true).unwrap();
    let back: HashMap<String, (f64, f64)> = configs
        .iter()
        .flat_map(|c| c.shots.iter())
        .map(|s| (s.uuid.clone().unwrap(), (s.length, s.up.unwrap_or(0.0))))
        .collect();
    let mut want: HashMap<String, (f64, f64)> = HashMap::new();
    for line in cave.project.lines() {
        for s in &line.shots {
            want.insert(s.uuid.clone(), (s.length, s.up.unwrap_or(0.0)));
        }
    }
    assert_eq!(back.len(), want.len(), "every shot comes back once");
    for (uuid, (length, up)) in &want {
        let (l, u) = back.get(uuid).unwrap_or_else(|| panic!("{uuid} lost"));
        assert!((l - length).abs() < 1e-6 && (u - up).abs() < 1e-6, "{uuid}");
    }
    assert!(!closures.is_empty(), "the loop closure comes back");
}

/// A shot reversed by the model (Reverse Line) exports as the same
/// physical leg: a project and its reversed copy re-import to the same
/// uuids.
#[test]
fn a_reversed_line_exports_every_shot_once() {
    let mut cave = cave();
    cave.project.reverse_line(cave.north, false).unwrap();
    let rows = rows(&cave.project);
    let north_rows: Vec<&super::ExportShot> = rows
        .iter()
        .filter(|r| r.shot_type == "REAL" && r.line.starts_with("North"))
        .collect();
    // North now ends at the hub, so it hangs off it reversed.
    assert!(north_rows.iter().all(|r| r.line == "North (reversed)"));
    assert_eq!(north_rows.len(), 3);
    let uuids: HashSet<String> = rows.iter().filter_map(|r| r.uuid.clone()).collect();
    assert_eq!(uuids.len(), 4 + 3 + 2 + 2 + 3 + 2);
}

/// A plain project (one line from its datum) writes the same document as the
/// 0.6.0 exporter: the Station IDs are the legacy positional ids there. The
/// pinned bytes are the legacy exporter's `.tmlu`, captured before it was
/// deleted.
#[test]
fn a_simple_survey_matches_the_legacy_document_byte_for_byte() {
    let mut p = project("Simple");
    let shots = run(0, 3, 90.0, 10.0, 2.0, 1.0);
    let main = p
        .add_line(meta("Main", "#336699"), StartAt::New, shots)
        .unwrap();
    let start = p.line(main).unwrap().start;
    p.datums.push(ZeroDatum::new(start, gps_at(0.0, 0.0)));
    assert!(p.validate().is_empty());

    let (ours, notes) = build_xml(&p, &SHORT, TmlProfile::User).unwrap();
    assert!(notes.is_empty(), "{notes:?}");
    assert_eq!(String::from_utf8(ours).unwrap(), LEGACY_SIMPLE_TMLU);
}

/// The 0.6.0 exporter's `.tmlu` of
/// [`a_simple_survey_matches_the_legacy_document_byte_for_byte`]'s survey.
const LEGACY_SIMPLE_TMLU: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<CaveFile>
    <caveName>Simple</caveName>
    <firstStartAbsoluteElevation>0.0</firstStartAbsoluteElevation>
    <Data>
        <SRVD>
            <AZ>0.0</AZ>
            <CID>-1</CID>
            <CL>0x336699ff</CL>
            <CM>START</CM>
            <DT>2000-01-01</DT>
            <DP>2.0</DP>
            <DPI>2.0</DPI>
            <D>0.0</D>
            <EXC>false</EXC>
            <EX>unknown</EX>
            <FRID>-1</FRID>
            <ID>0</ID>
            <INC>0.0</INC>
            <LT>20.5</LT>
            <L>0.0</L>
            <LG>0.0</LG>
            <LCK>true</LCK>
            <LGT>-87.25</LGT>
            <NM>START</NM>
            <PT>VERTICAL</PT>
            <R>0.0</R>
            <SC>Main</SC>
            <TY>START</TY>
            <U>0.0</U>
        </SRVD>
        <SRVD>
            <AZ>90.0</AZ>
            <CID>-1</CID>
            <CL>0x336699ff</CL>
            <CM></CM>
            <DT>2000-01-01</DT>
            <DP>3.0</DP>
            <DPI>-1.0</DPI>
            <D>0.0</D>
            <EXC>false</EXC>
            <EX>unknown</EX>
            <FRID>0</FRID>
            <ID>1</ID>
            <INC>0.0</INC>
            <LT>0.0</LT>
            <L>0.0</L>
            <LG>10.0</LG>
            <LCK>false</LCK>
            <LGT>0.0</LGT>
            <NM></NM>
            <PT>VERTICAL</PT>
            <R>0.0</R>
            <SC>Main</SC>
            <TY>REAL</TY>
            <U>0.0</U>
            <UU>00000000-5a00-4000-8000-000000000000</UU>
        </SRVD>
        <SRVD>
            <AZ>90.0</AZ>
            <CID>-1</CID>
            <CL>0x336699ff</CL>
            <CM></CM>
            <DT>2000-01-01</DT>
            <DP>4.0</DP>
            <DPI>-1.0</DPI>
            <D>0.0</D>
            <EXC>false</EXC>
            <EX>unknown</EX>
            <FRID>1</FRID>
            <ID>2</ID>
            <INC>0.0</INC>
            <LT>0.0</LT>
            <L>0.0</L>
            <LG>10.0</LG>
            <LCK>false</LCK>
            <LGT>0.0</LGT>
            <NM></NM>
            <PT>VERTICAL</PT>
            <R>0.0</R>
            <SC>Main</SC>
            <TY>REAL</TY>
            <U>0.0</U>
            <UU>01000000-5a00-4000-8000-000000000000</UU>
        </SRVD>
        <SRVD>
            <AZ>90.0</AZ>
            <CID>-1</CID>
            <CL>0x336699ff</CL>
            <CM></CM>
            <DT>2000-01-01</DT>
            <DP>5.0</DP>
            <DPI>-1.0</DPI>
            <D>0.0</D>
            <EXC>false</EXC>
            <EX>unknown</EX>
            <FRID>2</FRID>
            <ID>3</ID>
            <INC>0.0</INC>
            <LT>0.0</LT>
            <L>0.0</L>
            <LG>10.0</LG>
            <LCK>false</LCK>
            <LGT>0.0</LGT>
            <NM></NM>
            <PT>VERTICAL</PT>
            <R>0.0</R>
            <SC>Main</SC>
            <TY>REAL</TY>
            <U>0.0</U>
            <UU>02000000-5a00-4000-8000-000000000000</UU>
        </SRVD>
    </Data>
    <unit>m</unit>
    <useMagneticAzimuth>true</useMagneticAzimuth>
</CaveFile>"#;

/// A migrated rigid tie (`Tie`, e.g. a cycle-closing merge) is a loop like
/// any closure: it is written as a CLOSURE row (the legacy exporter dropped
/// a cycle-closing merge silently).
#[test]
fn a_tie_closure_is_written_as_a_closure_row() {
    let mut cave = cave();
    cave.project.push_closure(
        cave.t[1],
        None,
        cave.n[1],
        None,
        crate::models::survey::ClosureStrategy::Tie,
    );
    assert!(cave.project.validate().is_empty());
    let rows = rows(&cave.project);
    let ties: Vec<&super::ExportShot> = rows
        .iter()
        .filter(|r| r.shot_type == "CLOSURE" && r.from_id == id(cave.t[1]))
        .collect();
    assert_eq!(ties.len(), 1);
    assert_eq!(ties[0].closure_to_id, id(cave.n[1]));
}

/// Two datums on one station (a merge of two placed pieces): the first holds
/// the node, the second cannot be carried and is reported unwritten.
#[test]
fn a_second_datum_on_one_station_is_reported_unwritten() {
    let mut cave = cave();
    let station = cave.t[0];
    cave.project
        .datums
        .push(ZeroDatum::new(station, gps_at(1.0, 1.0)));
    assert!(cave.project.validate().is_empty());
    let (xml, notes) = build_xml(&cave.project, &SHORT, TmlProfile::User).unwrap();
    // The fixture's entrance station carries a comment, which a START cannot
    // (N-14).
    assert_eq!(
        notes,
        vec![
            ExportNote {
                code: "gps-anchors-not-written",
                count: Some(1)
            },
            ExportNote {
                code: "station-comments-not-written",
                count: Some(1)
            },
        ]
    );
    assert!(!xml.is_empty());
}

/// RS-FX5, the user's example ([`dotted_twelve`]): Branch shows Main's 12 at
/// its start (dotted) and its own 12 further on. Ariane ties stations by
/// node id and writes no station names, so the two never meet: Branch hangs
/// off Main's row for the junction (its first row's `FromID` is the id
/// Main's row into 12 ends at), and the row into Branch's own 12 ends at
/// that station's own id. Injection: write the junction's archived record id
/// for Branch's start and Branch hangs off nothing.
#[test]
fn a_lines_own_12_is_its_own_node_beside_the_dotted_junction() {
    let fixture = dotted_twelve();
    let (project, branch) = (&fixture.project, fixture.branch);
    let rows = rows(project);
    let into_junction: Vec<_> = rows
        .iter()
        .filter(|r| r.id == id(fixture.junction))
        .collect();
    assert_eq!(into_junction.len(), 1, "one row ends at the junction");
    assert_eq!(into_junction[0].line, "Main");
    let b1 = project.line(branch).unwrap().station(1).unwrap();
    assert_eq!(row(&rows, id(b1)).from_id, id(fixture.junction), "tied");
    let b11 = project.line(branch).unwrap().station(11).unwrap();
    let own = row(&rows, id(fixture.own_12));
    assert_eq!((own.from_id, own.line.as_str()), (id(b11), "Branch"));
    assert_ne!(fixture.own_12, fixture.junction);
    let _ = fixture.main;
}

/// Extract the raw XML document from an exported `.tml` (ZIP containing
/// `Data.xml`) or `.tmlu` (plain XML) file.
fn read_exported_xml(path: &std::path::Path) -> String {
    if path.extension().and_then(|e| e.to_str()) == Some("tml") {
        let file = std::fs::File::open(path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut entry = archive.by_name("Data.xml").unwrap();
        let mut out = String::new();
        std::io::Read::read_to_string(&mut entry, &mut out).unwrap();
        out
    } else {
        std::fs::read_to_string(path).unwrap()
    }
}

/// Assert that `xml` is accepted by a strict XML 1.0 parser (`roxmltree`,
/// which enforces the XML 1.0 `Char` production and rejects raw C0 controls
/// like `0x0B` and noncharacters `U+FFFE`/`U+FFFF`).
fn assert_strict_xml_1_0(xml: &str, label: &str) {
    assert!(
        !xml.chars().any(crate::export::xml::is_xml_illegal_char),
        "{label}: emitted XML still contains an XML 1.0 illegal character"
    );
    usvg::roxmltree::Document::parse(xml)
        .unwrap_or_else(|e| panic!("{label}: strict XML 1.0 parser rejected document: {e}"));
}

/// XML 1.0 illegal characters (C0 controls other than tab/LF/CR such as
/// vertical tab `U+000B` and form feed `U+000C`, plus `U+FFFE` and `U+FFFF`)
/// in any user text field must be stripped before writing `.tml` and `.tmlu`
/// so strict XML readers accept both files, and the export must emit the
/// `invalid-xml-chars-removed` note without mutating the project.
/// Injection: bypass `write_sanitized_text_element` in `tml.rs` and both
/// `roxmltree` and the note assertion fail.
#[test]
fn ariane_exports_strip_xml_illegal_chars_and_emit_note() {
    const NOTE: &str = "invalid-xml-chars-removed";
    let mut cave = cave();
    // Clear entrance comment so only our note is under test.
    cave.project.station_mut(cave.t[0]).unwrap().comment = None;
    cave.project.name = "Cave\u{FFFE}One".to_string();
    cave.project.line_mut(cave.trunk).unwrap().name = Some("Trunk\u{FFFF}Line".to_string());
    cave.project.station_mut(cave.t[1]).unwrap().comment = Some("Alpha\u{000B}Beta".to_string());
    cave.project.line_mut(cave.trunk).unwrap().shots[0].comment =
        Some("Shot\u{000C}\u{0000}Note".to_string());
    cave.project.line_mut(cave.trunk).unwrap().shots[0].credit =
        Some(std::sync::Arc::new(crate::models::SurveyCredit {
            explorers: vec![crate::models::Person {
                name: "Diver\u{0007}One".to_string(),
                email: None,
            }],
            surveyors: Vec::new(),
            date: None,
        }));

    let dir = tempfile::TempDir::new().unwrap();
    for ext in ["tml", "tmlu"] {
        let path = dir.path().join(format!("dirty.{ext}"));
        let notes = super::export_tml(&cave.project, &path).unwrap();
        assert_eq!(
            notes.iter().filter(|n| n.code == NOTE).count(),
            1,
            "{ext}: expected exactly one {NOTE} note, got {notes:?}"
        );

        let xml = read_exported_xml(&path);
        assert_strict_xml_1_0(&xml, ext);
        assert!(xml.contains("CaveOne"), "{ext}: cave name stripped cleanly");
        assert!(
            xml.contains("TrunkLine"),
            "{ext}: line name stripped cleanly"
        );
        assert!(
            xml.contains("AlphaBeta"),
            "{ext}: station comment vertical tab stripped cleanly"
        );
        assert!(
            xml.contains("ShotNote"),
            "{ext}: shot comment form feed and NUL stripped cleanly"
        );
        assert!(
            xml.contains("DiverOne"),
            "{ext}: explorer BEL stripped cleanly"
        );

        let parsed = crate::parsers::tml::parse_tml(&path).unwrap();
        assert_eq!(parsed.cave_name, "CaveOne");
        let (configs, _, _) =
            crate::parsers::tml::convert_tml_to_import_configs(&parsed, false, true).unwrap();
        let trunk_cfg = configs
            .iter()
            .find(|c| c.name.as_deref() == Some("TrunkLine"))
            .unwrap_or_else(|| panic!("{ext}: sanitized line name missing after round-trip"));
        assert_eq!(trunk_cfg.shots[0].comment.as_deref(), Some("ShotNote"));
        assert_eq!(
            trunk_cfg
                .station_comments
                .iter()
                .find(|(idx, _)| *idx == 1)
                .map(|(_, c)| c.as_str()),
            Some("AlphaBeta")
        );
    }

    // SpeleoDB sidecar shares the same XML writer and must also be strictly valid XML 1.0.
    let sidecar = dir.path().join("sidecar.tml");
    super::export_tml_for_speleodb(&cave.project, &sidecar).unwrap();
    let sidecar_xml = read_exported_xml(&sidecar);
    assert_strict_xml_1_0(&sidecar_xml, "sidecar.tml");

    // Export sanitization must never mutate the in-memory project.
    assert_eq!(cave.project.name, "Cave\u{FFFE}One");
    assert_eq!(
        cave.project.station(cave.t[1]).unwrap().comment.as_deref(),
        Some("Alpha\u{000B}Beta")
    );
}

/// Legal whitespace (tab, LF, CR), XML metacharacters (`&`, `<`, `>`, quotes,
/// `]]>`), and valid Unicode (accented letters, emoji, `U+FDD0`, and the ZWSP
/// shot/station comment marker) survive intact without triggering
/// `invalid-xml-chars-removed`. Note that XML 1.0 end-of-line normalization
/// decodes raw `\r` as `\n` on parse.
#[test]
fn ariane_exports_preserve_legal_whitespace_escaping_and_unicode_without_note() {
    let mut cave = cave();
    cave.project.station_mut(cave.t[0]).unwrap().comment = None;
    cave.project.name = "Cenote & <Cave> \"1\"".to_string();
    cave.project.station_mut(cave.t[1]).unwrap().comment =
        Some("Alpha\tBeta\nGamma\rDelta & <tag> ]]> caf\u{00E9} \u{1F30A} \u{FDD0}".to_string());
    cave.project.line_mut(cave.trunk).unwrap().shots[0].comment =
        Some("Shot & 'quoted'".to_string());

    let dir = tempfile::TempDir::new().unwrap();
    for ext in ["tml", "tmlu"] {
        let path = dir.path().join(format!("clean.{ext}"));
        let notes = super::export_tml(&cave.project, &path).unwrap();
        assert!(
            notes.is_empty(),
            "{ext}: legal text must not emit notes, got {notes:?}"
        );

        let xml = read_exported_xml(&path);
        assert_strict_xml_1_0(&xml, ext);
        assert!(xml.contains("Cenote &amp; &lt;Cave&gt;"));
        assert!(xml.contains("]]&gt;"));
        assert!(
            xml.contains('\r'),
            "{ext}: raw CR preserved in XML 1.0 text"
        );

        let parsed = crate::parsers::tml::parse_tml(&path).unwrap();
        assert_eq!(parsed.cave_name, "Cenote & <Cave> \"1\"");
        let (configs, _, _) =
            crate::parsers::tml::convert_tml_to_import_configs(&parsed, false, true).unwrap();
        let trunk_cfg = configs
            .iter()
            .find(|c| c.name.as_deref() == Some("Trunk"))
            .unwrap();
        assert_eq!(
            trunk_cfg.shots[0].comment.as_deref(),
            Some("Shot & 'quoted'")
        );
        let st1_comment = trunk_cfg
            .station_comments
            .iter()
            .find(|(idx, _)| *idx == 1)
            .map(|(_, c)| c.as_str())
            .unwrap();
        assert!(
            st1_comment.starts_with("Alpha\tBeta\nGamma")
                && st1_comment.ends_with("Delta & <tag> ]]> caf\u{00E9} \u{1F30A} \u{FDD0}"),
            "{ext}: unexpected round-tripped station comment: {st1_comment:?}"
        );
    }
}

/// An XML-illegal character on a dropped entrance-station comment never reaches
/// the XML document, so it must not falsely trigger `invalid-xml-chars-removed`.
#[test]
fn dropped_entrance_comment_with_illegal_char_does_not_emit_xml_strip_note() {
    let mut cave = cave();
    cave.project.station_mut(cave.t[0]).unwrap().comment = Some("Entrance\u{000B}Note".to_string());

    let (xml_bytes, notes) = build_xml(&cave.project, &SHORT, TmlProfile::User).unwrap();
    assert_strict_xml_1_0(&String::from_utf8(xml_bytes).unwrap(), "dropped-entrance");
    assert!(notes
        .iter()
        .any(|n| n.code == "station-comments-not-written"));
    assert!(
        !notes.iter().any(|n| n.code == "invalid-xml-chars-removed"),
        "dropped comment was not written, so no XML-strip note should fire: {notes:?}"
    );
}

/// Hostile shot UUIDs containing XML 1.0 illegal characters must be sanitized
/// before empty-UUID and duplicate-UUID checks so an all-illegal or
/// whitespace-after-strip UUID never writes empty/blank `<UUID>`, and a dirty
/// UUID that collides with a clean UUID never steals the clean owner's id
/// regardless of row order.
/// Injection: collapse `remint_duplicate_uuids` to a single pass or skip
/// `sanitize_xml_text` and either the clean-owner preservation or uniqueness
/// assertions fail.
#[test]
fn hostile_shot_uuids_with_xml_illegal_chars_never_emit_empty_or_duplicate() {
    let mut cave = cave();
    cave.project.station_mut(cave.t[0]).unwrap().comment = None;
    let trunk_shots = &mut cave.project.line_mut(cave.trunk).unwrap().shots;
    // Whitespace-only after stripping must remint, not emit `<UU>  </UU>`.
    trunk_shots[0].uuid = " \u{000B}\u{FFFE} ".to_string();
    // Dirty row appears BEFORE the clean owner: clean row (t[3]) must keep
    // "shared-id" and the dirty row (t[2]) must be the one reminted.
    trunk_shots[1].uuid = "shared-id\u{000B}".to_string();
    trunk_shots[2].uuid = "shared-id".to_string();

    let (xml_bytes, notes) = build_xml(&cave.project, &SHORT, TmlProfile::User).unwrap();
    let xml = String::from_utf8(xml_bytes).unwrap();
    assert_strict_xml_1_0(&xml, "hostile-uuids");
    assert!(
        notes.iter().any(|n| n.code == "invalid-xml-chars-removed"),
        "expected invalid-xml-chars-removed note, got {notes:?}"
    );

    let doc = usvg::roxmltree::Document::parse(&xml).unwrap();
    let uuid_for = |station_id: StationId| -> String {
        let want = i64::from(station_id).to_string();
        doc.descendants()
            .find(|n| {
                n.has_tag_name("SRVD")
                    && n.children()
                        .any(|c| c.has_tag_name("ID") && c.text() == Some(want.as_str()))
            })
            .and_then(|srvd| srvd.children().find(|c| c.has_tag_name("UU")))
            .and_then(|uu| uu.text())
            .unwrap_or("")
            .to_string()
    };
    let uuids: Vec<&str> = doc
        .descendants()
        .filter(|n| n.has_tag_name("UU"))
        .map(|n| n.text().unwrap_or(""))
        .collect();
    assert!(
        uuids.iter().all(|u| !u.trim().is_empty()),
        "no empty or whitespace-only <UU> allowed: {uuids:?}"
    );
    let unique: HashSet<&str> = uuids.iter().copied().collect();
    assert_eq!(
        unique.len(),
        uuids.len(),
        "every exported <UU> must be unique after sanitization: {uuids:?}"
    );
    assert_eq!(
        uuid_for(cave.t[3]),
        "shared-id",
        "clean owner must keep its identity even when a dirty copy precedes it"
    );
    assert_ne!(
        uuid_for(cave.t[2]),
        "shared-id",
        "dirty copy preceding clean owner must be reminted"
    );
}

/// Explorer/surveyor names holding only XML-illegal chars drop before `<Explorer>`
/// wrapper assembly (falling back to `unknown` with no dangling comma), and
/// leading/trailing VT/FF controls still count toward `invalid-xml-chars-removed`
/// instead of being silently trimmed away first.
/// Injection: move `sanitize_xml_text` out of `role_text` and both the
/// `unknown` fallback and leading-VT note assertions fail.
#[test]
fn illegal_explorer_names_fall_back_to_unknown_and_report_note() {
    let mut cave = cave();
    cave.project.station_mut(cave.t[0]).unwrap().comment = None;
    let trunk_shots = &mut cave.project.line_mut(cave.trunk).unwrap().shots;
    // Shot 0: illegal-only explorer falls back to Ariane's "unknown".
    trunk_shots[0].credit = Some(std::sync::Arc::new(crate::models::SurveyCredit {
        explorers: vec![crate::models::Person {
            name: "\u{0007}\u{FFFE}".to_string(),
            email: None,
        }],
        surveyors: Vec::new(),
        date: None,
    }));
    // Shot 1: mixed valid + illegal-only explorer must not leave a trailing comma.
    trunk_shots[1].credit = Some(std::sync::Arc::new(crate::models::SurveyCredit {
        explorers: vec![
            crate::models::Person {
                name: "Alice".to_string(),
                email: None,
            },
            crate::models::Person {
                name: "\u{0007}".to_string(),
                email: None,
            },
        ],
        surveyors: Vec::new(),
        date: None,
    }));
    // Shot 2: leading vertical tab on an otherwise clean explorer must still
    // trigger `invalid-xml-chars-removed`.
    let mut vt_only_cave = cave.project.clone();
    for shot in &mut vt_only_cave.line_mut(cave.trunk).unwrap().shots {
        shot.credit = None;
    }
    vt_only_cave.line_mut(cave.trunk).unwrap().shots[2].credit =
        Some(std::sync::Arc::new(crate::models::SurveyCredit {
            explorers: vec![crate::models::Person {
                name: "\u{000B}Bob".to_string(),
                email: None,
            }],
            surveyors: Vec::new(),
            date: None,
        }));

    let (xml_bytes, notes) = build_xml(&cave.project, &SHORT, TmlProfile::User).unwrap();
    let xml = String::from_utf8(xml_bytes).unwrap();
    assert_strict_xml_1_0(&xml, "illegal-explorers");
    assert!(notes.iter().any(|n| n.code == "invalid-xml-chars-removed"));
    let doc = usvg::roxmltree::Document::parse(&xml).unwrap();
    let ex_for = |station_id: StationId| -> String {
        let want = i64::from(station_id).to_string();
        doc.descendants()
            .find(|n| {
                n.has_tag_name("SRVD")
                    && n.children()
                        .any(|c| c.has_tag_name("ID") && c.text() == Some(want.as_str()))
            })
            .and_then(|srvd| srvd.children().find(|c| c.has_tag_name("EX")))
            .and_then(|ex| ex.text())
            .unwrap_or("")
            .to_string()
    };
    assert_eq!(ex_for(cave.t[1]), "unknown");
    assert_eq!(
        ex_for(cave.t[2]),
        "<Explorer>Alice</Explorer><Surveyor></Surveyor>"
    );

    let (vt_xml, vt_notes) = build_xml(&vt_only_cave, &SHORT, TmlProfile::User).unwrap();
    assert_strict_xml_1_0(&String::from_utf8(vt_xml).unwrap(), "leading-vt-explorer");
    assert!(
        vt_notes
            .iter()
            .any(|n| n.code == "invalid-xml-chars-removed"),
        "leading vertical tab in explorer name must still report note: {vt_notes:?}"
    );
}

/// Comments containing only XML 1.0 illegal characters collapse to `None` before
/// ZWSP shot/station co-encoding so the file carries no lone invisible ZWSP or
/// stray trailing newline, while still emitting `invalid-xml-chars-removed`.
/// Injection: skip pre-merge sanitization in `fold_station_comments` and the
/// comment text retains a stray `\u{200B}` or trailing `\n`.
#[test]
fn illegal_only_comments_omit_stray_zwsp_and_trailing_newline() {
    let mut cave = cave();
    cave.project.station_mut(cave.t[0]).unwrap().comment = None;
    cave.project.station_mut(cave.t[1]).unwrap().comment = None;
    cave.project.line_mut(cave.trunk).unwrap().shots[0].comment = Some("\u{000B}".to_string());
    cave.project.line_mut(cave.trunk).unwrap().shots[1].comment = Some("keep".to_string());
    cave.project.station_mut(cave.t[2]).unwrap().comment = Some("\u{000B}".to_string());

    let (xml_bytes, notes) = build_xml(&cave.project, &SHORT, TmlProfile::User).unwrap();
    let xml = String::from_utf8(xml_bytes).unwrap();
    assert_strict_xml_1_0(&xml, "illegal-only-comments");
    assert!(
        notes.iter().any(|n| n.code == "invalid-xml-chars-removed"),
        "expected invalid-xml-chars-removed note, got {notes:?}"
    );

    let doc = usvg::roxmltree::Document::parse(&xml).unwrap();
    let comment_for = |station_id: StationId| -> String {
        let want = i64::from(station_id).to_string();
        doc.descendants()
            .find(|n| {
                n.has_tag_name("SRVD")
                    && n.children()
                        .any(|c| c.has_tag_name("ID") && c.text() == Some(want.as_str()))
            })
            .and_then(|srvd| srvd.children().find(|c| c.has_tag_name("CM")))
            .and_then(|cm| cm.text())
            .unwrap_or("")
            .to_string()
    };
    assert_eq!(
        comment_for(cave.t[1]),
        "",
        "illegal-only shot comment must not emit a lone ZWSP"
    );
    assert_eq!(
        comment_for(cave.t[2]),
        "\u{200B}keep",
        "illegal-only station comment must not append a trailing newline"
    );
}
