//! Round trip, byte fixpoint, float bits, times and the pinned summary.

use chrono::{TimeZone, Utc};

use crate::models::survey::{LineMeta, Project, Violation, MAX_MEASUREMENT_M};
use crate::models::{ShotData, SurveyCredit};

use super::summary::Summary;
use super::test_helpers::{assert_round_trip, generate, text_of, Rng, Shape, MEDIUM, SMALL};
use super::write::{float, normalized_time, parse_time, time_text, Output};
use super::{decode, encode, probe_bytes, DecodeOptions, Extras, Mode};

#[test]
fn generated_surveys_round_trip_and_reach_a_byte_fixpoint() {
    for seed in 0..120 {
        let shape = if seed % 4 == 0 { MEDIUM } else { SMALL };
        let (p, extras) = generate(seed, shape);
        assert_round_trip(&p, &extras);
    }
}

#[test]
fn plain_surveys_round_trip() {
    for seed in 0..20 {
        let (p, extras) = generate(
            seed,
            Shape {
                lines: 30,
                max_shots: 30,
                rich: false,
            },
        );
        assert_round_trip(&p, &extras);
    }
}

#[test]
fn an_empty_project_round_trips() {
    let p = Project::new_at("Empty", None, Utc.timestamp_opt(0, 0).single().unwrap());
    let bytes = assert_round_trip(&p, &Extras::default());
    let text = text_of(&bytes);
    assert!(text.starts_with("{\"format\":\"stalx\",\"version\":2,\"solver\":1,\"requires\":[],\n"));
    assert!(text.ends_with(",\n\"end\":true}\n"));
    assert!(!text.contains("\"lines\":["), "empty members are omitted");
    assert!(!text.contains("\"history\""), "empty members are omitted");
}

#[test]
fn an_empty_survey_keeps_unknown_body_members_on_their_side_of_the_boundary() {
    let project = Project::new("Empty", None);
    let mut extras = Extras::default();
    extras
        .preserved
        .top_header
        .push(("header_ext".into(), super::RawJson::parse("1").unwrap()));
    extras
        .preserved
        .top_body
        .push(("body_ext".into(), super::RawJson::parse("2").unwrap()));
    for with_history in [false, true] {
        if with_history {
            extras.history = super::format_v2_doc_tests::example().1.history;
        }
        let bytes = assert_round_trip(&project, &extras);
        assert!(text_of(&bytes).contains("\"header_ext\":1,\n\"stations\":[\n],\n\"body_ext\":2,"));
        assert_eq!(text_of(&bytes).contains("\"history\":"), with_history);
    }
}

#[test]
fn every_record_is_on_its_own_line() {
    let (p, extras) = generate(7, MEDIUM);
    let bytes = encode(&p, &extras, Mode::Normal).unwrap();
    let text = text_of(&bytes);
    let rows = text.lines().filter(|l| l.starts_with("[\"")).count();
    let shots: usize = p.lines().iter().map(|l| l.shots.len()).sum();
    assert_eq!(rows, shots, "one physical line per shot row");
    let stations = text
        .lines()
        .filter(|l| l.starts_with('[') && !l.starts_with("[\""))
        .count();
    assert_eq!(stations, p.stations.len(), "one physical line per station");
    assert_eq!(
        text.lines()
            .filter(|l| l.starts_with("{\"id\":") && l.contains("\"start\":"))
            .count(),
        p.lines().len(),
        "one physical line per line header"
    );
}

/// Random bit patterns through the whole pipeline: a shot holding them is
/// written, read back and compared bit for bit.
#[test]
fn every_finite_double_survives_bit_for_bit() {
    let mut rng = Rng(0x5eed);
    let mut values: Vec<f64> = vec![
        0.0,
        -0.0,
        f64::MIN_POSITIVE,
        -f64::MIN_POSITIVE,
        f64::from_bits(1),
        -f64::from_bits(1),
        f64::MAX,
        f64::MIN,
        f64::EPSILON,
        0.1,
        1e16,
        1e-7,
        123_456_789_012_345_680.0,
        5e-324,
    ];
    while values.len() < 4000 {
        let v = f64::from_bits(rng.next());
        if v.is_finite() {
            values.push(v);
        }
        values.push(f64::from_bits(rng.next() % (1 << 52))); // subnormals
    }
    let mut p = Project::new_at("Floats", None, Utc.timestamp_opt(0, 0).single().unwrap());
    // Every value goes, as it is, into a field no bound applies to (the
    // angles and the temperature); the distances take the same values within
    // `MAX_MEASUREMENT_M` (review finding B-derived-solver-3), the bound
    // itself when one is past it.
    let within = |v: f64| {
        if v.abs() > MAX_MEASUREMENT_M {
            MAX_MEASUREMENT_M.copysign(v)
        } else {
            v
        }
    };
    let shots: Vec<ShotData> = values
        .chunks(5)
        .enumerate()
        .map(|(i, c)| {
            let at = |k: usize| *c.get(k).unwrap_or(&0.0);
            ShotData {
                uuid: Some(format!("f{i}")),
                length: within(at(0)),
                azimuth_in: at(0),
                azimuth_out: at(1),
                depth_in: within(at(3)),
                depth_out: within(at(4)),
                pitch_in: Some(at(2)),
                pitch_out: Some(at(3)),
                left: Some(within(at(2))),
                temperature: Some(at(4)),
                ..ShotData::default()
            }
        })
        .collect();
    let line = p
        .add_line(
            LineMeta::default(),
            crate::models::survey::StartAt::New,
            shots,
        )
        .unwrap();
    let start = p.line(line).unwrap().start;
    p.set_placement(start, -0.0, f64::from_bits(3)).unwrap();
    let bytes = encode(&p, &Extras::default(), Mode::Normal).unwrap();
    let q = decode(&bytes, &DecodeOptions::default()).unwrap().project;
    let bits = |p: &Project| -> Vec<u64> {
        p.lines()
            .iter()
            .flat_map(|l| &l.shots)
            .flat_map(|s| {
                [
                    s.length,
                    s.azimuth_in,
                    s.azimuth_out,
                    s.depth_in,
                    s.depth_out,
                    s.pitch_in.unwrap_or(1.5),
                    s.pitch_out.unwrap_or(1.5),
                    s.left.unwrap_or(1.5),
                    s.temperature.unwrap_or(1.5),
                ]
            })
            .chain(p.placements.iter().flat_map(|pl| [pl.x, pl.y]))
            .map(f64::to_bits)
            .collect()
    };
    assert_eq!(bits(&p), bits(&q));
}

/// The writer's spelling, parsed by serde_json (the reader's parser), gives
/// the same bits; and the spelling is the shortest ryu gives.
#[test]
fn the_float_spelling_is_shortest_and_exact() {
    let mut rng = Rng(42);
    for _ in 0..200_000 {
        let v = f64::from_bits(rng.next());
        if !v.is_finite() {
            continue;
        }
        let mut out = Vec::new();
        float(&mut Output::new(&mut out, 32), v, String::new).unwrap();
        let text = std::str::from_utf8(&out).unwrap();
        let back: f64 = serde_json::from_str(text).unwrap();
        assert_eq!(back.to_bits(), v.to_bits(), "{text}");
    }
    let spell = |v: f64| {
        let mut out = Vec::new();
        float(&mut Output::new(&mut out, 32), v, String::new).unwrap();
        String::from_utf8(out).unwrap()
    };
    assert_eq!(spell(-0.0), "-0.0");
    assert_eq!(spell(0.0), "0.0");
    assert_eq!(spell(1.0), "1.0");
    assert_eq!(spell(12.5), "12.5");
    assert_eq!(spell(0.1 + 0.2), "0.30000000000000004");
    assert_eq!(spell(1e16), "1e16");
    assert_eq!(spell(1.5e-7), "1.5e-7");
    assert_eq!(spell(5e-324), "5e-324");
    assert!(float(&mut Output::counting(32), f64::NAN, || "x".to_string()).is_err());
    assert!(float(&mut Output::counting(32), f64::INFINITY, || "x".to_string()).is_err());
}

#[test]
fn times_keep_their_nanoseconds_and_are_clamped_like_810() {
    let at = Utc
        .timestamp_opt(1_763_640_000, 123_456_789)
        .single()
        .unwrap();
    assert_eq!(time_text(at), "2025-11-20T12:00:00.123456789Z");
    assert_eq!(parse_time(&time_text(at)), Some(at));
    // Any offset reads; the instant is kept.
    assert_eq!(parse_time("2025-11-20T13:00:00.123456789+01:00"), Some(at));
    // Outside 0001-9999 is brought in, on the way in and out.
    let early = parse_time("0000-06-01T00:00:00Z").unwrap();
    assert_eq!(time_text(early), "0001-01-01T00:00:00.000000000Z");
    assert_eq!(normalized_time(early), early);

    let mut p = Project::new_at("Times", None, at);
    p.modified_at = Utc.timestamp_opt(1, 1).single().unwrap();
    let q = decode(
        &encode(&p, &Extras::default(), Mode::Normal).unwrap(),
        &DecodeOptions::default(),
    )
    .unwrap()
    .project;
    assert_eq!(q.created_at, p.created_at);
    assert_eq!(q.modified_at, p.modified_at);
    // The `.plnx` ownership string is formatted from memory, so it survives.
    assert_eq!(q.created_at.to_rfc3339(), p.created_at.to_rfc3339());
}

/// `summary` is a cache: the writer recomputes it, and what it wrote is the
/// recomputed value for the decoded project.
#[test]
fn the_summary_equals_the_recomputed_one() {
    for seed in 0..40 {
        let (p, extras) = generate(seed, SMALL);
        let bytes = encode(&p, &extras, Mode::Normal).unwrap();
        let header = probe_bytes(&bytes);
        let decoded = decode(&bytes, &DecodeOptions::default()).unwrap();
        let recomputed = Summary::of(&decoded.project, decoded.extras.speleodb.as_ref());
        assert_eq!(header.summary.as_ref(), Some(&recomputed), "seed {seed}");
    }
}

/// A survey can no longer hold a length that overflows (version 2 bounds a
/// shot at `MAX_MEASUREMENT_M`, review finding B-derived-solver-3): the
/// encoder refuses it, and the summary of such an in-memory survey still
/// leaves the length out rather than writing infinity.
#[test]
fn a_summary_length_that_overflows_is_left_out() {
    let mut p = Project::new_at("Huge", None, Utc.timestamp_opt(0, 0).single().unwrap());
    let shots = (0..3)
        .map(|i| ShotData {
            uuid: Some(format!("h{i}")),
            length: f64::MAX,
            ..ShotData::default()
        })
        .collect();
    let line = p
        .add_line(
            LineMeta::default(),
            crate::models::survey::StartAt::New,
            shots,
        )
        .unwrap();
    let start = p.line(line).unwrap().start;
    p.set_placement(start, 0.0, 0.0).unwrap();
    let refused = encode(&p, &Extras::default(), Mode::Normal);
    assert!(
        matches!(&refused, Err(super::EncodeError::Invalid { violations })
            if violations.iter().all(|v| matches!(v, Violation::OutOfBounds { .. }))),
        "an overflowing length is refused: {refused:?}"
    );
    let summary = Summary::of(&p, None);
    assert_eq!(summary.length, None);
    assert_eq!(summary.shots, 3);
}

#[test]
fn credits_shared_by_a_line_are_written_once_in_its_header() {
    let mut p = Project::new_at("Credit", None, Utc.timestamp_opt(0, 0).single().unwrap());
    let team = std::sync::Arc::new(SurveyCredit {
        surveyors: vec![crate::models::Person {
            name: "A. Diver".to_string(),
            email: None,
        }],
        explorers: Vec::new(),
        date: None,
    });
    let shots = (0..10)
        .map(|i| ShotData {
            uuid: Some(format!("c{i}")),
            length: 1.0,
            credit: (i != 3).then(|| std::sync::Arc::clone(&team)),
            ..ShotData::default()
        })
        .collect();
    let line = p
        .add_line(
            LineMeta::default(),
            crate::models::survey::StartAt::New,
            shots,
        )
        .unwrap();
    let start = p.line(line).unwrap().start;
    p.set_placement(start, 0.0, 0.0).unwrap();
    let bytes = assert_round_trip(&p, &Extras::default());
    let text = text_of(&bytes);
    assert_eq!(text.matches("A. Diver").count(), 1, "{text}");
    assert_eq!(text.matches("\"credit\":null").count(), 1, "{text}");
}

#[test]
#[ignore = "prints a sample file"]
fn print_a_sample() {
    let (p, extras) = generate(3, SMALL);
    let bytes = encode(&p, &extras, Mode::Normal).unwrap();
    println!("{}", text_of(&bytes));
}

/// Dates outside 0001-9999 are clamped like times (every reader parses the
/// result as `YYYY-MM-DD`).
#[test]
fn credit_dates_are_clamped_into_four_digit_years() {
    let mut p = Project::new_at("Dates", None, Utc.timestamp_opt(0, 0).single().unwrap());
    let credit = |year| {
        std::sync::Arc::new(SurveyCredit {
            surveyors: Vec::new(),
            explorers: Vec::new(),
            date: chrono::NaiveDate::from_ymd_opt(year, 6, 1),
        })
    };
    let shots = [12_000, -5, 0]
        .into_iter()
        .enumerate()
        .map(|(i, year)| ShotData {
            uuid: Some(format!("d{i}")),
            length: 1.0,
            credit: Some(credit(year)),
            ..ShotData::default()
        })
        .collect();
    let line = p
        .add_line(
            LineMeta::default(),
            crate::models::survey::StartAt::New,
            shots,
        )
        .unwrap();
    let start = p.line(line).unwrap().start;
    p.set_placement(start, 0.0, 0.0).unwrap();
    let bytes = encode(&p, &Extras::default(), Mode::Normal).unwrap();
    let text = text_of(&bytes);
    assert!(text.contains("\"date\":\"9999-12-31\""), "{text}");
    assert_eq!(text.matches("\"date\":\"0001-01-01\"").count(), 1, "{text}");
    let decoded = decode(&bytes, &DecodeOptions::default()).unwrap();
    assert_eq!(
        encode(&decoded.project, &decoded.extras, Mode::Normal).unwrap(),
        bytes
    );
}

#[test]
fn explicit_project_identity_and_line_counter_survive_resave() {
    let (mut project, extras) = super::format_v2_doc_tests::example();
    project.counters.next_line_id = 81;
    let bytes = assert_round_trip(&project, &extras);
    let text = text_of(&bytes);
    assert!(text.contains(r#""project":{"id":""#));
    assert!(text.contains(r#""counters":{"station":8,"line":81,"closure":2,"section":1}"#));
    assert_eq!(probe_bytes(&bytes).project.unwrap().id, project.id);
    let omitted = text.replace(r#","line":81"#, "");
    let decoded = decode(omitted.as_bytes(), &DecodeOptions::default()).unwrap();
    assert_eq!(decoded.project.counters.next_line_id, 3);

    let project = Project::new_at("No id", None, project.created_at);
    let bytes = assert_round_trip(&project, &Extras::default());
    assert!(text_of(&bytes).contains(r#""project":{"name":"No id""#));
    assert!(probe_bytes(&bytes).project.unwrap().id.is_none());
}

#[test]
fn import_hashes_are_sorted_one_per_line_without_changing_the_project() {
    let mut p = Project::new("Imports", None);
    p.imported_file_hashes = vec!["h2".into(), "h1".into()];
    p.imported_line_hashes = vec!["l2".into(), "l1".into()];
    let bytes = encode(&p, &Extras::default(), Mode::Normal).unwrap();
    assert!(text_of(&bytes).contains(
        "\"imports\":{\"files\":[\n\"h1\",\n\"h2\"\n],\"lines\":[\n\"l1\",\n\"l2\"\n]},\n"
    ));
    assert_eq!(p.imported_file_hashes, ["h2", "h1"]);
    assert_eq!(p.imported_line_hashes, ["l2", "l1"]);
    p.imported_file_hashes.sort();
    p.imported_line_hashes.sort();
    assert_eq!(assert_round_trip(&p, &Extras::default()), bytes);
}

#[test]
fn credit_indices_follow_shot_order_even_when_the_first_shot_overrides_the_header() {
    use std::sync::Arc;
    let mut p = super::format_v2_diff_tests::survey(1, 4, 1);
    let credit = |name| {
        Arc::new(SurveyCredit {
            surveyors: crate::models::Person::named(name).into_iter().collect(),
            ..SurveyCredit::default()
        })
    };
    let shots = &mut p.lines_mut()[0].shots;
    shots[0].credit = Some(credit("Z"));
    shots[1].credit = Some(credit("B"));
    shots[2].credit = Some(credit("B"));
    shots[3].credit = None;
    let before = assert_round_trip(&p, &Extras::default());
    let start = p.lines()[0].start;
    p.add_line(
        LineMeta::default(),
        crate::models::survey::StartAt::Station(start),
        vec![ShotData {
            length: 1.0,
            credit: Some(credit("A")),
            ..Default::default()
        }],
    )
    .unwrap();
    let after = assert_round_trip(&p, &Extras::default());
    let text = text_of(&after);
    assert!(text.contains("\"credits\":[\n{\"surveyors\":[{\"name\":\"Z\"}]},\n{\"surveyors\":[{\"name\":\"B\"}]},\n{\"surveyors\":[{\"name\":\"A\"}]}\n],\n\"lines\":["));
    let rows = |bytes: &[u8]| -> Vec<String> {
        text_of(bytes)
            .lines()
            .filter(|row| row.contains("\"credit\":"))
            .map(|row| row.trim_end_matches(',').to_string())
            .collect()
    };
    let written = rows(&after);
    assert_eq!(&written[..3], rows(&before));
    for (row, value) in written.iter().zip(["1", "0", "null", "2"]) {
        assert!(row.contains(&format!("\"credit\":{value}")), "{row}");
    }
    assert_eq!(written.len(), 4);
    let changed = text.replace(r#""name":"Z""#, r#""name":"Y""#);
    assert_ne!(
        super::survey_digest(&after, "base").unwrap(),
        super::survey_digest(changed.as_bytes(), "base").unwrap()
    );
}

#[test]
fn late_dictionary_and_inline_credits_share_allocations() {
    use std::sync::Arc;
    let (p, extras) = super::format_v2_doc_tests::example();
    let bytes = encode(&p, &extras, Mode::Normal).unwrap();
    let text = text_of(&bytes);
    let team = r#"{"surveyors":[{"name":"A. Diver"}],"date":"2026-03-14"}"#;
    let dictionary = format!("\"credits\":[\n{team}\n],\n");
    let late = text
        .replace(&dictionary, "")
        .replace("\"end\":true", &format!("{dictionary}\"end\":true"))
        .replacen("\"credit\":0", &format!("\"credit\":{team}"), 1)
        .replace("\"credit\":null", "\"credit\":0")
        .replace(
            "\"temperature\":24.5",
            &format!("\"temperature\":24.5,\"credit\":{team}"),
        );
    let decoded = decode(late.as_bytes(), &DecodeOptions::default()).unwrap();
    assert!(decoded.read_only().is_none());
    let shots = decoded.project.lines().iter().flat_map(|l| &l.shots);
    let first = decoded.project.lines()[0].shots[0].credit.as_ref().unwrap();
    for shot in shots {
        assert!(Arc::ptr_eq(first, shot.credit.as_ref().unwrap()));
    }
    let canonical = encode(&decoded.project, &decoded.extras, Mode::Normal).unwrap();
    assert_eq!(text_of(&canonical).matches(team).count(), 1);
}

#[test]
fn credit_indices_and_dictionary_entries_are_bounded() {
    use super::{DecodeError, Limit};
    let (p, extras) = super::format_v2_doc_tests::example();
    let bytes = encode(&p, &extras, Mode::Normal).unwrap();
    let text = text_of(&bytes);
    for value in ["1", "-1", "0.5", "9007199254740991", "9007199254740992"] {
        for from in ["\"credit\":0", "\"credit\":null"] {
            let bad = text.replacen(from, &format!("\"credit\":{value}"), 1);
            assert!(
                matches!(
                    decode(bad.as_bytes(), &DecodeOptions::default()),
                    Err(DecodeError::BadValue { .. })
                ),
                "{from} -> {value}"
            );
        }
    }
    let mut options = DecodeOptions::default();
    options.limits.credit_people = 3;
    assert!(decode(&bytes, &options).is_ok());
    for bad in [
        text.replace("\"credits\":[\n", "\"credits\":[\n{},{},{},"),
        text.replace(
            "\"surveyors\":[",
            "\"surveyors\":[{\"name\":\"B\"},{\"name\":\"C\"},{\"name\":\"D\"},",
        ),
    ] {
        assert!(matches!(
            decode(bad.as_bytes(), &options),
            Err(DecodeError::TooComplex {
                limit: Limit::CreditPeople,
                max: 3
            })
        ));
    }
}
