//! Salvage: a file that parses but breaks the invariants is refused by the
//! normal decode and repaired, with a report, by `decode_salvage`.

use super::test_helpers::{append_to_lines, edit_line_header, generate, text_of, Shape, SMALL};
use super::{decode, decode_salvage, encode, DecodeError, DecodeOptions, Mode, Repair};

fn base(seed: u64) -> String {
    let (p, extras) = generate(
        seed,
        Shape {
            lines: 5,
            max_shots: 4,
            rich: false,
        },
    );
    text_of(&encode(&p, &extras, Mode::Normal).unwrap()).to_string()
}

/// Salvage `text`, which the normal decode must refuse, and check the result
/// is valid and encodes.
fn salvaged(text: &str) -> (crate::models::survey::Project, Vec<Repair>) {
    assert!(decode(text.as_bytes(), &DecodeOptions::default()).is_err());
    let (project, report) = decode_salvage(text.as_bytes());
    let Some(project) = project else {
        panic!("salvage gave up: {report:?}");
    };
    assert!(project.validate().is_empty());
    let extras = report.extras.clone().unwrap();
    encode(&project, &extras, Mode::Normal).unwrap();
    (project, report.repairs)
}

fn first_row(text: &str) -> String {
    text.lines()
        .find(|l| l.starts_with("[\""))
        .unwrap()
        .to_string()
}

#[test]
fn a_dangling_chain_station_is_created() {
    let text = base(1);
    let row = first_row(&text);
    let fields: Vec<&str> = row.splitn(3, ',').collect();
    let edited = format!("{},77777,{}", fields[0], fields[2]);
    let (project, repairs) = salvaged(&text.replacen(&row, &edited, 1));
    assert!(project.stations.contains_key(&77_777));
    assert!(repairs.contains(&Repair::CreatedStation { id: 77_777 }));
}

#[test]
fn dangling_anchors_and_closures_are_dropped() {
    for seed in 0..40 {
        let text = base(seed);
        let Some(line) = text.lines().find(|l| l.starts_with("{\"station\":")) else {
            continue;
        };
        let station = &line[11..line.find(',').unwrap()];
        let edited = line.replacen(
            &format!("{{\"station\":{station},"),
            "{\"station\":55555,",
            1,
        );
        let (_, repairs) = salvaged(&text.replacen(line, &edited, 1));
        assert!(repairs.iter().any(|r| matches!(
            r,
            Repair::DroppedDatum { station: 55_555 } | Repair::DroppedPlacement { station: 55_555 }
        )));
        return;
    }
    panic!("no file with a datum or placement");
}

#[test]
fn an_unanchored_piece_gets_a_placement() {
    for seed in 0..40 {
        let text = base(seed);
        let Some(start) = text.find("\"placements\":[\n") else {
            continue;
        };
        let end = start + text[start..].find("\n],\n").unwrap() + 4;
        let edited = format!("{}{}", &text[..start], &text[end..]);
        let (project, repairs) = salvaged(&edited);
        assert!(repairs
            .iter()
            .any(|r| matches!(r, Repair::AddedPlacement { .. })));
        assert!(!project.placements.is_empty());
        return;
    }
    panic!("no file with placements");
}

#[test]
fn a_cycle_is_broken_into_a_batch_closure() {
    let (p, extras) = generate(
        3,
        Shape {
            lines: 1,
            max_shots: 4,
            rich: false,
        },
    );
    let text = text_of(&encode(&p, &extras, Mode::Normal).unwrap()).to_string();
    let chain = p.line_stations(p.lines()[0].id).unwrap().to_vec();
    assert!(chain.len() >= 3, "seed must give a line of 2+ shots");
    let header = format!(
        "{{\"id\":99,\"color\":\"#000\",\"direction\":\"in\",\"sigma_scale\":1.0,\"start\":{}}},\n[\"loop\",{},3.0,0.0,0.0,0.0,0.0]",
        chain[chain.len() - 1],
        chain[0]
    );
    let edited = append_to_lines(&text, &header);
    assert!(matches!(
        decode(edited.as_bytes(), &DecodeOptions::default()).unwrap_err(),
        DecodeError::Invalid { .. }
    ));
    let (project, repairs) = salvaged(&edited);
    let broke = repairs
        .iter()
        .find_map(|r| match r {
            Repair::BrokeCycle {
                line: 99, closure, ..
            } => Some(*closure),
            _ => None,
        })
        .unwrap();
    let closure = project.closures.iter().find(|c| c.id == broke).unwrap();
    assert_eq!(closure.b, chain[0]);
    assert_eq!(
        closure.strategy,
        crate::models::survey::ClosureStrategy::Batch
    );
}

#[test]
fn duplicates_names_and_counters_are_repaired() {
    let text = base(5);
    // A second station 0 and a station counter below the ids in use.
    let at = text.find("\"counters\":{\"station\":").unwrap() + "\"counters\":{\"station\":".len();
    let digits = text[at..].find(',').unwrap();
    let edited = format!("{}1{}", &text[..at], &text[at + digits..]).replacen(
        "\"stations\":[\n",
        "\"stations\":[\n[0,\"dup\"],\n",
        1,
    );
    let (project, repairs) = salvaged(&edited);
    assert!(repairs.contains(&Repair::DroppedDuplicateStation { id: 0 }));
    assert!(repairs
        .iter()
        .any(|r| matches!(r, Repair::RaisedCounter { .. })));
    assert!(project
        .stations
        .keys()
        .all(|&id| id < project.counters.next_station_id));

    let names = text.replacen("[1,\"S1\"]", "[1,\"S0\"]", 1);
    if names != text && decode(names.as_bytes(), &DecodeOptions::default()).is_err() {
        let (_, repairs) = salvaged(&names);
        assert!(repairs
            .iter()
            .any(|r| matches!(r, Repair::RenamedStation { .. })));
    }
    let lines = edit_line_header(&text, 1, |h| h.replacen("{\"id\":1,", "{\"id\":0,", 1));
    if lines != text {
        let (_, repairs) = salvaged(&lines);
        assert!(repairs
            .iter()
            .any(|r| matches!(r, Repair::RenumberedLine { from: 0, .. })));
    }
}

#[test]
fn unparseable_bytes_salvage_nothing() {
    let text = base(6);
    let (project, report) = decode_salvage(&text.as_bytes()[..text.len() / 2]);
    assert!(project.is_none());
    assert!(matches!(report.error, Some(DecodeError::Truncated { .. })));
}

#[test]
fn a_valid_file_salvages_unchanged() {
    for seed in 0..10 {
        let (p, extras) = generate(seed, SMALL);
        let bytes = encode(&p, &extras, Mode::Normal).unwrap();
        let (project, report) = decode_salvage(&bytes);
        assert!(report.repairs.is_empty());
        let mut expected = p.clone();
        expected.assign_session_shot_ids();
        assert!(project.unwrap() == expected);
    }
}

/// Data review finding data-7: when salvage clears an archived station's
/// stale line and that was the last line it named, the record is history
/// (A5): nothing can bring its name and comment back any more. The repair
/// says so per record, as a dropped record's does; a record that keeps a
/// line gets no such repair. Here station 1's record 10 names only line 1,
/// which does not pass station 1, and station 2's record 11 names line 1
/// and line 5, which does not exist. Injection: on 333e24ac5 both clears fold into the
/// stale-attachment count only.
#[test]
fn a_record_left_with_no_line_is_reported_as_lost() {
    let text = "{\"format\":\"stalx\",\"version\":2,\"solver\":1,\"requires\":[],\n\
         \"conventions\":{\"length\":\"m\",\"angles\":\"deg\",\"azimuth\":\"cw-from-north\",\
         \"inclination\":\"+down\",\"depth\":\"+down\",\"local\":\"enu-m\",\"gps\":\"wgs84-deg\",\
         \"temperature\":\"degC\"},\n\
         \"project\":{\"name\":\"x\",\"created\":\"2025-01-01T00:00:00Z\",\
         \"modified\":\"2025-01-01T00:00:00Z\"},\n\
         \"counters\":{\"station\":12,\"closure\":1,\"section\":0},\n\
         \"stations\":[\n[0,\"0\"],\n\
         [1,\"1\",{\"archived\":[{\"id\":10,\"name\":\"Old\",\"comment\":\"low air\",\"lines\":[1]}]}],\n\
         [2,\"2\",{\"archived\":[{\"id\":11,\"name\":\"S0\",\"lines\":[1,5]}]}],\n\
         [3,\"3\"],\n[4,\"s1\"]\n],\n\
         \"lines\":[\n{\"id\":0,\"color\":\"#000\",\"start\":0},\n\
         [\"u0\",1,1.0,0.0,0.0,0.0,0.0],\n[\"u1\",2,1.0,0.0,0.0,0.0,0.0],\n\
         [\"u2\",3,1.0,0.0,0.0,0.0,0.0],\n\
         {\"id\":1,\"color\":\"#000\",\"start\":2},\n[\"s0\",4,1.0,90.0,0.0,0.0,0.0]\n],\n\
         \"placements\":[{\"station\":0,\"x\":0.0,\"y\":0.0}],\n\"end\":true}\n";
    let (project, repairs) = salvaged(text);
    let lost: Vec<&Repair> = repairs
        .iter()
        .filter(|r| matches!(r, Repair::ArchivedBecameHistory { .. }))
        .collect();
    assert_eq!(
        lost,
        [&Repair::ArchivedBecameHistory {
            station: 1,
            archived: 10
        }],
        "{repairs:?}"
    );
    assert_eq!(
        lost[0].to_string(),
        "archived station 10 of station 1 names no line any more (its name and comment can no \
         longer be brought back)"
    );
    let kept = &project.stations[&2].archived;
    assert_eq!(kept[0].lines, [1], "record 11 keeps line 1");
}

#[test]
fn invalid_project_id_or_section_color_alone_is_repaired() {
    let (mut project, extras) = super::format_v2_doc_tests::example();
    project.id = Some("valid-id".into());
    let bytes = encode(&project, &extras, Mode::Normal).unwrap();
    let text = text_of(&bytes);
    let (fixed, repairs) = salvaged(&text.replace("valid-id", ""));
    assert_eq!(fixed.id, None);
    assert_eq!(repairs, [Repair::ClearedProjectId]);
    let section = &project.sections[0];
    let (fixed, repairs) = salvaged(&text.replacen(&section.color, "bad-color", 1));
    assert_ne!(fixed.sections[0].color, "bad-color");
    assert_eq!(
        repairs,
        [Repair::ReplacedSectionColor {
            section: section.id
        }]
    );
}

#[test]
fn duplicate_line_respects_reserved_ids_and_exhaustion() {
    let text = base(7);
    let duplicate = edit_line_header(&text, 3, |h| h.replacen("{\"id\":3,", "{\"id\":4,", 1));
    let with_counter = |n| duplicate.replacen("\"line\":5", &format!("\"line\":{n}"), 1);
    let (fixed, repairs) = salvaged(&with_counter(9));
    assert!(repairs.contains(&Repair::RenumberedLine { from: 4, to: 9 }));
    assert_eq!(fixed.counters.next_line_id, 10);
    let exhausted = crate::models::MAX_LINE_ID + 1;
    let (fixed, repairs) = salvaged(&with_counter(exhausted));
    assert!(repairs
        .iter()
        .any(|r| matches!(r, Repair::RenumberedLine { from: 4, .. })));
    assert_eq!(fixed.counters.next_line_id, exhausted);
    assert_eq!(fixed.lines().len(), 5);
    let full = edit_line_header(&with_counter(exhausted), 2, |h| {
        h.replacen(
            r#"{"id":2,"#,
            &format!(r#"{{"id":{},"#, crate::models::MAX_LINE_ID),
            1,
        )
    });
    let (fixed, repairs) = salvaged(&full);
    assert!(repairs
        .iter()
        .any(|r| matches!(r, Repair::RenumberedLine { from: 4, .. })));
    assert_eq!(fixed.counters.next_line_id, exhausted);
    assert_eq!(fixed.lines().len(), 5);
}

#[test]
fn an_out_of_range_line_counter_cannot_force_a_duplicate_to_be_dropped() {
    let text = base(7).replacen(r#""line":5"#, r#""line":999999"#, 1);
    let duplicate = edit_line_header(&text, 1, |h| h.replacen(r#"{"id":1,"#, r#"{"id":0,"#, 1));
    let (fixed, report) = decode_salvage(duplicate.as_bytes());
    let fixed = fixed.unwrap();
    assert!(report.recycled_ids);
    assert!(report
        .repairs
        .contains(&Repair::RenumberedLine { from: 0, to: 5 }));
    assert_eq!(fixed.lines().len(), 5);
    assert_eq!(fixed.counters.next_line_id, 6);
}

/// Use the writer's required header, with only the damaged records supplied by each test.
fn damaged(records: &str) -> String {
    let bytes = encode(
        &crate::models::survey::Project::new("Salvage", None),
        &super::Extras::default(),
        Mode::Normal,
    )
    .unwrap();
    let (header, _) = text_of(&bytes).split_once(r#""counters":"#).unwrap();
    format!(r#"{header}{records},"end":true}}"#)
}

#[test]
fn restored_chain_stations_keep_their_anchors_and_closures() {
    let text = damaged(
        r##"
        "stations":[[0,"A"]],
        "lines":[{"id":0,"start":0,"color":"#000"},["a",42,1,0,0,0,0],
                 {"id":1,"start":43,"color":"#000"}],
        "datums":[{"station":42,"via":0,"lat":3,"lon":4}],
        "placements":[{"station":43,"x":5,"y":6}],
        "closures":[{"id":1,"a":0,"b":42,"b_via":0}]"##,
    );
    let (p, repairs) = salvaged(&text);
    assert_eq!(p.datums[0].station, 42);
    assert_eq!(p.datums[0].via, Some(0));
    assert_eq!((p.placements[0].station, p.placements[0].x), (43, 5.0));
    assert_eq!((p.closures[0].b, p.closures[0].b_via), (42, Some(0)));
    assert!(repairs.iter().all(|r| matches!(
        r,
        Repair::CreatedStation { .. } | Repair::RaisedCounter { .. }
    )));
}

#[test]
fn repair_finds_gaps_in_all_four_id_spaces() {
    let text = damaged(
        r##"
        "counters":{"station":2147483648,"line":42949,"closure":9007199254740991,"section":2147483648},
        "sections":[{"id":2147483647,"name":"A","color":"#fff"},{"id":2147483648,"name":"B","color":"#fff"}],
        "stations":[[2147483647,"A"],[2147483648,"B"]],
        "lines":[{"id":42948,"start":2147483647,"color":"#000"},["a",2147483648,1,0,0,0,0],
                 {"id":42949,"start":2147483648,"color":"#000","section":2147483648}],
        "placements":[{"station":2147483647,"x":1,"y":2}],
        "closures":[{"id":9007199254740990,"a":2147483647,"b":2147483648},
                    {"id":9007199254740990,"a":2147483647,"b":2147483648}]"##,
    );
    let (p, repairs) = salvaged(&text);
    assert_eq!(p.lines().len(), 2);
    assert_eq!(p.lines()[0].id, crate::models::MAX_LINE_ID);
    assert_eq!(p.lines()[1].id, 0);
    assert_eq!(p.lines()[1].start, 0);
    assert_eq!(p.lines()[1].section_id, Some(0));
    assert_eq!(p.closures[1].id, 1);
    assert_eq!(p.closures[1].b, 0);
    assert_eq!(p.sections[1].id, 0);
    assert_eq!(repairs.len(), 4);
}

#[test]
fn a_repeated_out_of_range_id_is_repaired_once_per_physical_line() {
    let lines = std::iter::repeat_n(r##"{"id":99999,"start":0,"color":"#abc"}"##, 100)
        .collect::<Vec<_>>()
        .join(",");
    let text = damaged(&format!(
        r#""stations":[[0,"A"]],"lines":[{lines}],"placements":[{{"station":0,"x":0,"y":0}}]"#
    ));
    let (p, repairs) = salvaged(&text);
    assert_eq!(p.lines().len(), 100);
    assert_eq!(repairs.len(), 100);
    assert!(repairs
        .iter()
        .all(|r| matches!(r, Repair::RenumberedLine { from: 99999, .. })));
}

#[test]
fn duplicate_line_ids_are_resolved_before_shot_uuids() {
    let text = damaged(
        r##"
        "stations":[[0,"A"],[1,"B"],[2,"C"],[3,"D"]],
        "lines":[{"id":1,"start":0,"color":"#000"},["keep",1,1,0,0,0,0],
                 {"id":2,"start":1,"color":"#000"},["shared",2,1,0,0,0,0],
                 {"id":1,"start":2,"color":"#000"},["shared",3,1,0,0,0,0]],
        "placements":[{"station":0,"x":0,"y":0}]"##,
    );
    let (p, repairs) = salvaged(&text);
    assert_eq!(p.lines()[0].shots[0].uuid, "keep");
    assert_eq!(p.lines()[1].shots[0].uuid, "shared");
    assert_ne!(p.lines()[2].shots[0].uuid, "shared");
    assert_eq!(repairs.len(), 2);
    assert!(matches!(repairs[1], Repair::ReMintedShotUuid { line, .. } if line == p.lines()[2].id));
}

#[test]
fn a_duplicate_line_unique_at_a_junction_keeps_its_attachments_on_detach() {
    let text = damaged(
        r##""counters":{"line":20,"station":30},
        "stations":[[0,"J",{"archived":[{"id":3,"name":"Old","comment":"low air","lines":[7]}]}],
                    [1,"A"],[2,"B"],[4,"C"]],
        "lines":[{"id":7,"start":1,"color":"#000"},["a",4,5,0,0,0,0],
                 {"id":1,"start":0,"color":"#000"},["b",1,5,0,0,0,0],
                 {"id":7,"start":0,"color":"#000"},["c",2,1,0,0,0,0]],
        "datums":[{"station":0,"via":7,"lat":1,"lon":2}],
        "closures":[{"id":1,"a":0,"b":4,"a_via":7,"b_via":7}]"##,
    );
    let (project, report) = decode_salvage(text.as_bytes());
    assert!(report.recycled_ids);
    let mut project = project.unwrap();
    assert_eq!(project.line(7).unwrap().start, 1);
    assert_eq!(project.line(20).unwrap().start, 0);
    assert_eq!(project.datums[0].via, Some(20));
    assert_eq!(project.closures[0].a_via, Some(20));
    assert_eq!(project.closures[0].b_via, Some(7));
    assert_eq!(project.stations[&0].archived[0].lines, [20]);
    project.detach_line_auto(0, 20, None).unwrap();
    assert_eq!(project.line(20).unwrap().start, 3);
    assert_eq!(project.datums[0].station, 3);
    assert_eq!(project.stations[&3].name, "Old");
    assert_eq!(project.stations[&3].comment.as_deref(), Some("low air"));
}

#[test]
fn a_unique_line_renumber_preserves_every_attachment() {
    let text = damaged(
        r##"
        "stations":[[0,"A",{"archived":[{"id":2,"name":"Old","lines":[99999]}]}],[1,"B"]],
        "lines":[{"id":0,"start":0,"color":"#000"},
                 {"id":99999,"start":0,"color":"#000"},["a",1,1,0,0,0,0]],
        "datums":[{"station":0,"via":99999,"lat":1,"lon":2}],
        "closures":[{"id":1,"a":0,"b":1,"a_via":99999,"b_via":99999}]"##,
    );
    let (p, repairs) = salvaged(&text);
    let to = p.lines()[1].id;
    assert_eq!(p.datums[0].via, Some(to));
    assert_eq!(p.closures[0].a_via, Some(to));
    assert_eq!(p.closures[0].b_via, Some(to));
    assert_eq!(p.stations[&0].archived[0].lines, [to]);
    assert_eq!(repairs, [Repair::RenumberedLine { from: 99999, to }]);
}

#[test]
fn record_section_and_closure_repairs_are_batched_and_use_full_names() {
    let name = "水".repeat(90);
    let sections = (0..200)
        .map(|i| {
            let id = if i < 100 { 1 } else { 2_147_483_648_u32 };
            format!(r##"{{"id":{id},"name":"{name}","color":"#abc"}}"##)
        })
        .collect::<Vec<_>>()
        .join(",");
    let closures = std::iter::repeat_n(r#"{"id":1,"a":0,"b":1}"#, 101)
        .collect::<Vec<_>>()
        .join(",");
    let archived = (0..100)
        .map(|i| {
            format!(
                r#"{{"id":{},"name":"drop","into":{}}}"#,
                2_147_483_648_u32 + i,
                2_147_483_649_u32 + i
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    let text = damaged(&format!(
        r##"
        "sections":[{sections}],
        "stations":[[0,"A",{{"archived":[{{"id":3,"name":"child","into":2147483648}}, {archived},
            {{"id":2147483748,"name":"drop","into":4}},{{"id":4,"name":"parent","lines":[1]}}]}}],[1,"B"]],
        "lines":[{{"id":0,"start":0,"color":"#abc"}},["a",1,1,0,0,0,0],{{"id":1,"start":0,"color":"#abc"}}],
        "placements":[{{"station":0,"x":0,"y":0}}],
        "closures":[{closures}]"##
    ));
    let (p, repairs) = salvaged(&text);
    assert_eq!(p.sections.len(), 200);
    assert_eq!(p.sections[199].name, format!("{name} (200)"));
    assert_eq!(p.closures.len(), 101);
    assert_eq!(p.stations[&0].archived[0].into, Some(4));
    assert_eq!(
        repairs
            .iter()
            .filter(|r| matches!(r, Repair::DroppedArchived { .. }))
            .count(),
        101
    );
    assert_eq!(
        repairs
            .iter()
            .filter(|r| matches!(r, Repair::RenumberedClosure { .. }))
            .count(),
        100
    );
    assert_eq!(
        repairs
            .iter()
            .filter(|r| matches!(r, Repair::RenumberedSection { .. }))
            .count(),
        199
    );
}

#[test]
fn more_than_a_report_of_chain_repairs_converges_in_one_batch() {
    let shots = (0..10_100)
        .map(|i| format!(r#"["u{i}",0,1,0,0,0,0]"#))
        .collect::<Vec<_>>()
        .join(",");
    let text = damaged(&format!(
        r##""stations":[[0,"A"]],"lines":[{{"id":0,"start":0,"color":"#000"}},{shots}],"placements":[{{"station":0,"x":0,"y":0}}]"##
    ));
    let (p, report) = decode_salvage(text.as_bytes());
    let p = p.unwrap();
    assert_eq!(p.stations.len(), 10_101);
    assert!(p.validate().is_empty());
    // One pass replaces every repeat, then one letters their shared name.
    assert_eq!(report.passes, 2);
    assert_eq!(report.repair_count(), 20_200);
    assert_eq!(report.repairs.len(), 10_000);
    assert!(report
        .repairs
        .iter()
        .all(|r| matches!(r, Repair::ReplacedChainStation { .. })));
}

#[test]
fn salvage_cannot_return_a_project_over_the_closure_or_byte_limit() {
    let closures = (1..=50_000)
        .map(|i| format!(r#"{{"id":{i},"a":0,"b":1}}"#))
        .collect::<Vec<_>>()
        .join(",");
    let text = damaged(&format!(
        r##"
        "stations":[[0,"A"],[1,"B"]],
        "lines":[{{"id":0,"start":0,"color":"#fff"}},["a",1,1,0,0,0,0],
                 {{"id":1,"start":1,"color":"#fff"}},["b",0,1,0,0,0,0]],
        "placements":[{{"station":0,"x":0,"y":0}}],
        "closures":[{closures}]"##
    ));
    let (p, report) = decode_salvage(text.as_bytes());
    assert!(p.is_none());
    assert_eq!(
        report.error,
        Some(DecodeError::TooComplex {
            limit: super::Limit::Closures,
            max: 50_000
        })
    );

    let small = damaged(r##""lines":[{"id":0,"color":"#000","start":42}]"##);
    let (p, report) = super::salvage::run_with_cap(small.as_bytes(), small.len());
    assert!(p.is_none());
    let error = report.error.unwrap();
    assert!(matches!(error, DecodeError::RepairedTooLarge { .. }));
    assert!(error.to_string().contains("the repaired file would exceed"));
}

#[test]
fn alias_upgrade_with_a_full_preserved_budget_remains_writable() {
    let keys = (0..10_000)
        .map(|i| format!(r#""extra{i}":0"#))
        .collect::<Vec<_>>()
        .join(",");
    let text = damaged(&format!(
        r##"{keys},"stations":[[0,"A",{{"aliases":[]}}]],"lines":[{{"id":0,"start":0,"color":"#000"}}]"##
    ));
    let (project, report) = decode_salvage(text.as_bytes());
    assert!(report.upgrade.is_some());
    let extras = report.extras.unwrap();
    assert!(extras.requires.is_empty());
    assert_eq!(
        extras.preserved.top_body.len() + extras.preserved.top_header.len(),
        10_000
    );
    let encoded = encode(&project.unwrap(), &extras, Mode::Normal).unwrap();
    assert!(decode(&encoded, &DecodeOptions::default()).is_ok());
}

#[test]
fn repeated_line_in_one_archive_keeps_the_identity_for_detach() {
    let text = damaged(
        r##"
        "stations":[[0,"J",{"archived":[{"id":3,"name":"Old","comment":"low air","lines":[7,7]}]}],
                    [1,"A"],[2,"B"]],
        "lines":[{"id":1,"start":0,"color":"#000"},["a",1,5,0,0,0,0],
                 {"id":7,"start":0,"color":"#000"},["b",2,1,0,0,0,0]],
        "placements":[{"station":0,"x":0,"y":0}]"##,
    );
    let (mut project, repairs) = salvaged(&text);
    assert_eq!(
        repairs,
        [Repair::UnnamedArchivedLine {
            station: 0,
            archived: 3,
            line: 7
        }]
    );
    assert_eq!(project.stations[&0].archived[0].lines, [7]);
    project.detach_line_auto(0, 7, None).unwrap();
    assert_eq!(project.line(7).unwrap().start, 3);
    let restored = &project.stations[&3];
    assert_eq!(restored.name, "Old");
    assert_eq!(restored.comment.as_deref(), Some("low air"));
}

#[test]
fn recycled_line_ids_do_not_capture_stale_attachments() {
    let text = damaged(
        r##"
        "counters":{"line":42949},
        "stations":[[0,"A",{"archived":[{"id":3,"name":"old","lines":[4]}]}],[1,"B"],[2,"C"]],
        "lines":[{"id":1,"start":0,"color":"#000"},["a",1,5,0,0,0,0],
                 {"id":1,"start":0,"color":"#000"},["b",2,1,0,0,0,0]],
        "datums":[{"station":0,"via":0,"lat":3,"lon":4}],
        "closures":[{"id":1,"a":0,"b":1,"a_via":2,"b_via":3}]"##,
    );
    let (mut project, repairs) = salvaged(&text);
    assert!(repairs.contains(&Repair::RenumberedLine { from: 1, to: 5 }));
    assert_eq!(project.lines()[1].id, 5);
    assert_eq!(project.closures[0].a_via, None);
    assert_eq!(project.closures[0].b_via, None);
    assert!(project.stations[&0].archived[0].lines.is_empty());
    assert_eq!(project.datums[0].via, None);
    project.detach_line_auto(0, 5, None).unwrap();
    assert_eq!(project.datums[0].station, 0);
}

#[test]
fn salvage_measures_output_without_discarded_history() {
    let text = damaged(&format!(
        r##""lines":[{{"id":0,"color":"#000","start":42}}],"history":{{"undo":["{}"]}}"##,
        "h".repeat(8192)
    ));
    let cap = 4096;
    assert!(text.len() > cap);
    let (p, report) = super::salvage::run_with_cap(text.as_bytes(), cap);
    assert!(report.repairs.contains(&Repair::CreatedStation { id: 42 }));
    let extras = report.extras.unwrap();
    assert!(extras.history.is_empty());
    assert!(encode(&p.unwrap(), &extras, Mode::Normal).unwrap().len() <= cap);
}

#[test]
fn repair_names_are_short_and_sanitized_only_in_the_report() {
    let name = format!(r"A\n\u202e{}", "水".repeat(90));
    let text = damaged(&format!(
        r##""sections":[{{"id":0,"name":"{name}","color":"#abc"}},{{"id":1,"name":"{name}","color":"#abc"}}],
        "stations":[[0,"{name}"],[1,"{name}"]],
        "lines":[{{"id":0,"start":0,"color":"#000"}},["a",1,1,0,0,0,0]],
        "placements":[{{"station":0,"x":0,"y":0}}]"##
    ));
    let (p, repairs) = salvaged(&text);
    assert!(p.stations[&1].name.ends_with("-a"));
    assert!(p.sections[1].name.ends_with(" (2)"));
    assert!(p.stations[&1].name.len() > 256 && p.sections[1].name.len() > 256);
    let names: Vec<_> = repairs
        .iter()
        .filter_map(|repair| match repair {
            Repair::RenamedStation { name, .. } | Repair::RenamedSection { name, .. } => Some(name),
            _ => None,
        })
        .collect();
    assert_eq!(names.len(), 2);
    for name in names {
        assert!(name.starts_with("A水") && name.len() <= 128);
    }
}

#[test]
fn salvage_honors_an_expired_deadline() {
    let options = DecodeOptions {
        deadline: Some(std::time::Instant::now()),
        ..Default::default()
    };
    let (p, report) = super::decode_salvage_with_options(base(2).as_bytes(), &options);
    assert!(p.is_none());
    assert_eq!(report.error, Some(DecodeError::DeadlinePassed));
}

#[test]
fn obsolete_via_cannot_displace_the_last_physical_line() {
    let lines = (0..=crate::models::MAX_LINE_ID)
        .map(|i| {
            format!(
                r##"{{"id":{},"start":0,"color":"#000"}}"##,
                i.saturating_sub(1)
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    let text = damaged(&format!(
        r#""stations":[[0,"A"]],"lines":[{lines}],
        "datums":[{{"station":0,"via":42948,"lat":1,"lon":2}}]"#
    ));
    let (project, report) = decode_salvage(text.as_bytes());
    let project = project.unwrap();
    assert_eq!(project.lines().len(), 42_949);
    assert_eq!(project.lines()[1].id, 42_948);
    assert_eq!(project.datums[0].via, None);
    assert!(report.recycled_ids);
}

#[test]
fn forest_repairs_reserve_orphans_and_remember_counters_before_restoration() {
    for (stations, target, counter, expected) in [
        (r#"[[0,"A"],[1,"B"],[2,"Orphan"]]"#, 1, 2, 3),
        (r#"[[0,"A"]]"#, 5, 0, 6),
    ] {
        let text = damaged(&format!(
            r##""counters":{{"station":{counter},"line":2}},
            "stations":{stations},
            "lines":[{{"id":0,"start":0,"color":"#000"}},["a",{target},1,0,0,0,0],
                     {{"id":1,"start":0,"color":"#000"}},["b",{target},1,0,0,0,0]]"##
        ));
        let (project, report) = decode_salvage(text.as_bytes());
        let p = project.unwrap();
        assert!(report.recycled_ids);
        assert!(p.stations.contains_key(&expected));
        assert_eq!(p.closures.len(), 1);
        assert!(!p.stations.contains_key(&2));
        if target == 5 {
            assert!(report.repairs.contains(&Repair::CreatedStation { id: 5 }));
        }
    }
}

#[test]
fn removing_an_orphan_cannot_hide_a_low_saved_counter_from_the_next_edit() {
    let text = damaged(
        r##""counters":{"station":1,"line":1},"stations":[[0,"A"],[1,"Orphan"]],
        "lines":[{"id":0,"start":0,"color":"#000"}],"placements":[{"station":0,"x":1,"y":1}]"##,
    );
    let (project, report) = decode_salvage(text.as_bytes());
    assert_eq!(project.unwrap().counters.next_station_id, 1);
    assert_eq!(report.repairs, [Repair::DroppedStation { id: 1 }]);
    assert!(report.recycled_ids);
}

#[test]
fn invalid_or_missing_boundaries_isolate_allocations_even_with_no_in_range_ids() {
    for records in [
        r##""counters":{"station":0,"line":1},"stations":[[2147483648,"A"]],
        "lines":[{"id":0,"start":2147483648,"color":"#000"}]"##,
        r##""counters":{"station":1,"line":0},"stations":[[0,"A"]],
        "lines":[{"id":42949,"start":0,"color":"#000"}]"##,
        r##""stations":[[0,"A"]],"lines":[{"id":0,"start":0,"color":"#000"},
        {"id":0,"start":0,"color":"#000"}]"##,
        r##""stations":[[0,"A"]],"lines":[{"id":0,"start":0,"color":"#000"},
        ["a",0,1,0,0,0,0]]"##,
    ] {
        let (project, report) = decode_salvage(damaged(records).as_bytes());
        assert!(project.is_some() && report.recycled_ids, "{report:?}");
    }
}

#[test]
fn dropped_hints_still_reserve_line_and_station_ids() {
    let text = damaged(
        r##""counters":{"line":1,"station":1},"stations":[[0,"A"]],
        "lines":[{"id":0,"start":0,"color":"#000"},{"id":0,"start":0,"color":"#000"},
                 ["a",0,1,0,0,0,0]],
        "datums":[{"station":5,"via":7,"lat":1,"lon":2}]"##,
    );
    let (project, report) = decode_salvage(text.as_bytes());
    let p = project.unwrap();
    assert!(p.datums.is_empty());
    assert_eq!(p.lines()[1].id, 8);
    assert_eq!(p.lines()[1].shots[0].to, 6);
    assert!(report.recycled_ids);
}

#[test]
fn stale_counters_allocate_past_live_ids_in_every_space() {
    let text = damaged(
        r##""counters":{"line":0,"station":5,"closure":1,"section":0},
        "sections":[{"id":7,"name":"A","color":"#fff"},{"id":7,"name":"B","color":"#fff"}],
        "stations":[[100,"A"],[1,"B"]],
        "lines":[{"id":7,"start":100,"color":"#000"},["a",1,1,0,0,0,0],
                 {"id":7,"start":100,"color":"#000"},["b",100,1,0,0,0,0]],
        "closures":[{"id":7,"a":100,"b":1},{"id":7,"a":100,"b":1}]"##,
    );
    let (project, report) = decode_salvage(text.as_bytes());
    let p = project.unwrap();
    assert_eq!(p.lines()[1].id, 8);
    assert_eq!(p.lines()[1].shots[0].to, 101);
    assert_eq!(p.sections[1].id, 8);
    assert_eq!(p.closures[1].id, 8);
    assert!(report.recycled_ids);
}

#[test]
fn reusing_a_closure_id_cannot_change_a_plan_anchor() {
    let text = damaged(
        r##""counters":{"closure":9007199254740991},
        "stations":[[0,"A"],[1,"B"]],
        "lines":[{"id":0,"start":0,"color":"#000"},["a",1,1,0,0,0,0]],
        "closures":[{"id":7,"a":0,"b":1},{"id":7,"a":0,"b":1}]"##,
    );
    let (project, report) = decode_salvage(text.as_bytes());
    assert_eq!(project.unwrap().closures[1].id, 1);
    assert!(!report.recycled_ids);
}

#[test]
fn missing_archived_line_promotes_children_to_the_surviving_owner() {
    let text = damaged(
        r##""sections":[{"id":1,"name":"X","color":"#fff"},{"id":1,"name":"Y","color":"#fff"}],
        "stations":[[0,"J",{"archived":[
            {"id":1,"name":"A","into":2,"lines":[1]},
            {"id":2,"name":"B","into":3,"lines":[99]},
            {"id":3,"name":"C","lines":[2]}]}]],
        "lines":[{"id":0,"start":0,"color":"#000"},{"id":1,"start":0,"color":"#000"},
                 {"id":2,"start":0,"color":"#000"}]"##,
    );
    let (project, repairs) = salvaged(&text);
    let records = &project.stations[&0].archived;
    assert!(repairs.contains(&Repair::ArchivedBecameHistory {
        station: 0,
        archived: 2
    }));
    assert_eq!(records.iter().find(|r| r.id == 1).unwrap().into, Some(3));
}

#[test]
fn duplicate_lines_are_ambiguous_even_when_renumbered_above_the_high_water_mark() {
    for (counter, highest, id) in [
        (42_947, 42_948, 0),
        (42_948, 42_948, 0),
        (42_949, 42_948, 0),
        (7, 7, 8),
        (8, 7, 8),
        (10, 7, 10),
    ] {
        let text = damaged(&format!(
            r##""counters":{{"line":{counter}}},
            "stations":[[0,"A"]],"lines":[{{"id":1,"start":0,"color":"#000"}},
            {{"id":1,"start":0,"color":"#000"}},{{"id":{highest},"start":0,"color":"#000"}}]"##
        ));
        let (project, report) = decode_salvage(text.as_bytes());
        assert_eq!(project.unwrap().lines()[1].id, id);
        assert!(report.recycled_ids);
    }
    let text = damaged(
        r##""counters":{"station":2147483648},"stations":[[1,"A"]],
        "lines":[{"id":1,"start":1,"color":"#000"},["a",1,1,0,0,0,0]]"##,
    );
    let (project, report) = decode_salvage(text.as_bytes());
    assert_eq!(project.unwrap().lines()[0].shots[0].to, 0);
    assert!(report.recycled_ids);
}

#[test]
fn repeated_station_names_charge_existing_records_and_json_escapes_before_cloning() {
    let name = r"\u0000".repeat(4096);
    let text = damaged(&format!(
        r##""stations":[[0,"{name}"]],
        "lines":[{{"id":0,"start":0,"color":"#000"}},["a",0,1,0,0,0,0],["b",0,1,0,0,0,0]],
        "placements":[{{"station":0,"x":1,"y":1}}]"##
    ));
    let options = DecodeOptions {
        max_file_bytes: (text.len() + 8192) as u64,
        ..Default::default()
    };
    let (project, report) = super::decode_salvage_with_options(text.as_bytes(), &options);
    assert!(project.is_none());
    assert!(
        matches!(report.error, Some(DecodeError::RepairedTooLarge { max }) if max == options.max_file_bytes)
    );
    assert_eq!(report.passes, 1);
    assert!(
        report.repairs.is_empty(),
        "even the first clone exceeds the remaining budget"
    );
}

#[test]
fn salvage_charges_the_generated_credit_dictionary_to_the_callers_limit() {
    let text = damaged(
        r##""stations":[[0,"A"],[1,"B"]],
        "lines":[{"id":0,"start":0,"color":"#000","credit":{"date":"2026-03-14"}},
                 ["a",1,5,0,0,0,0]]"##,
    );
    let mut options = DecodeOptions::default();
    options.limits.credit_people = 0;
    // The inline credit has no people. Its canonical dictionary still needs a slot.
    assert!(decode::parse(text.as_bytes(), &options).is_ok());
    let (project, report) = super::decode_salvage_with_options(text.as_bytes(), &options);
    assert!(project.is_none());
    assert!(report
        .repairs
        .contains(&Repair::AddedPlacement { station: 0 }));
    assert_eq!(
        report.error,
        Some(DecodeError::TooComplex {
            limit: super::Limit::CreditPeople,
            max: 0
        })
    );
    options.limits.credit_people = 1;
    let (project, report) = super::decode_salvage_with_options(text.as_bytes(), &options);
    let bytes = encode(&project.unwrap(), &report.extras.unwrap(), Mode::Normal).unwrap();
    assert!(decode(&bytes, &options).is_ok());
}

#[test]
fn salvage_applies_tighter_output_limits_to_retained_metadata() {
    let text = damaged(
        r##""extra":true,"stations":[[0,"A"],[1,"B"]],
        "lines":[{"id":0,"start":0,"color":"#000"},["a",1,5,0,0,0,0]],
        "ignored_warnings":[{"shot":"a","code":"short","at":"2026-01-01T00:00:00Z"}]"##,
    );
    for limit in [super::Limit::IgnoredWarnings, super::Limit::Preserved] {
        let mut options = DecodeOptions::default();
        let parsed = decode::parse(text.as_bytes(), &options);
        if limit == super::Limit::IgnoredWarnings {
            options.limits.ignored_warnings = 0;
        } else {
            options.limits.preserved = 0;
        }
        let (project, report) = super::salvage::run_parsed(parsed, &options);
        assert!(project.is_none());
        assert_eq!(
            report.error,
            Some(DecodeError::TooComplex { limit, max: 0 })
        );
    }
}

#[test]
fn caller_limits_apply_to_generated_stations_placements_and_final_bytes() {
    let text = damaged(r##""lines":[{"id":0,"color":"#000","start":42}]"##);
    for limit in [super::Limit::Stations, super::Limit::Placements] {
        let mut options = DecodeOptions::default();
        if limit == super::Limit::Stations {
            options.limits.stations = 0;
        } else {
            options.limits.placements = 0;
        }
        let (project, report) = super::decode_salvage_with_options(text.as_bytes(), &options);
        assert!(project.is_none());
        assert_eq!(
            report.error,
            Some(DecodeError::TooComplex { limit, max: 0 })
        );
    }

    let options = DecodeOptions {
        max_file_bytes: text.len() as u64,
        ..Default::default()
    };
    let (project, report) = super::decode_salvage_with_options(text.as_bytes(), &options);
    assert!(project.is_none());
    assert!(report.repairs.contains(&Repair::CreatedStation { id: 42 }));
    assert!(
        matches!(report.error, Some(DecodeError::RepairedTooLarge { max }) if max == options.max_file_bytes)
    );
}

#[test]
fn salvage_stops_when_the_deadline_expires_after_parsing() {
    let text = base(5);
    let mut options = DecodeOptions::default();
    let doc = decode::parse(text.as_bytes(), &options).unwrap();
    options.deadline = Some(std::time::Instant::now());
    let (project, report) = super::salvage::run_parsed(Ok(doc), &options);
    assert!(project.is_none());
    assert_eq!(report.error, Some(DecodeError::DeadlinePassed));
    assert_eq!(report.passes, 0);
}

#[test]
fn an_expired_output_budget_stops_both_survey_measurements() {
    use super::{EncodeError, ValidatedProject};
    let (project, extras) = generate(1, SMALL);
    let validated = ValidatedProject::validate(&project).unwrap();
    let options = DecodeOptions {
        deadline: Some(std::time::Instant::now()),
        ..Default::default()
    };
    for result in [
        encode::survey_budget(&project, &options).map(|_| ()),
        encode::check_salvage_output(validated, &extras, &options),
    ] {
        assert_eq!(
            result,
            Err(EncodeError::Original(DecodeError::DeadlinePassed))
        );
    }
}
