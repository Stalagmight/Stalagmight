//! Forward compatibility: what a file a newer Stalagmight wrote does here
//! (plan 6.4, `docs/file-format.md` sections 3, 7 and 11). Each case is a
//! review finding of the format, pinned.

use std::fmt::Write as _;

use crate::models::survey::{LineMeta, Project, StartAt};
use crate::models::{Section, ShotData};

use super::format_v2_doc_tests::example;
use super::test_helpers::{text_of, REQUIRES};
use super::{
    decode, encode, rewrite_local, CountLimits, DecodeNote, DecodeOptions, Decoded, Extras, Mode,
    RawJson,
};

fn open(text: &str) -> Decoded {
    decode(text.as_bytes(), &DecodeOptions::default()).unwrap()
}

/// One line of `shots` one-metre shots, and `sections` unused Sections
/// coloured `#123456`.
fn survey(shots: usize, sections: u32) -> Project {
    let mut p = Project::new_at(
        "Forward",
        None,
        chrono::DateTime::from_timestamp(0, 0).unwrap(),
    );
    let data = (0..shots)
        .map(|i| ShotData {
            uuid: Some(format!("u{i}")),
            length: 1.0,
            ..ShotData::default()
        })
        .collect();
    let line = p.add_line(LineMeta::default(), StartAt::New, data).unwrap();
    let start = p.line(line).unwrap().start;
    p.set_placement(start, 0.0, 0.0).unwrap();
    p.sections = (0..sections)
        .map(|id| Section {
            id,
            name: format!("S{id}"),
            color: "#123456".to_string(),
        })
        .collect();
    p.counters.next_section_id = sections;
    assert!(p.validate().is_empty(), "{:?}", p.validate());
    p
}

/// `text` with `extra` as the extras object of every shot row (rows that
/// have none).
fn with_row_extras(text: &str, extra: &str) -> String {
    let mut out = String::with_capacity(text.len() * 2);
    for line in text.lines() {
        if line.starts_with("[\"") {
            let (row, comma) = line.strip_suffix(',').map_or((line, ""), |row| (row, ","));
            let cells = row.strip_suffix(']').unwrap();
            let _ = write!(out, "{cells},{extra}]{comma}");
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

/// Tier-1 unknown keys are never held, so they never exhaust the
/// preserved-content cap: a newer writer that adds one key to every shot, or
/// to every Section, gives a file that opens read-only however large it is,
/// never one refused as too complex (review finding C-file-format-1).
/// Injection: counting `skip_unknown` or `Fields::unknown_to` against
/// `Limit::Preserved` again refuses both files with `TooComplex`.
#[test]
fn a_new_key_on_every_record_opens_read_only_at_any_size() {
    let over = CountLimits::default().preserved + 1;
    let base =
        text_of(&encode(&survey(over, 3), &Extras::default(), Mode::Normal).unwrap()).to_string();
    let shots = with_row_extras(&base, r#"{"zz_future":1}"#);
    let decoded = open(&shots);
    let reason = decoded.read_only().unwrap();
    assert_eq!(reason.unknown_content_total, over);
    assert_eq!(decoded.project.lines()[0].shots.len(), over);

    let base = text_of(
        &encode(
            &survey(2, u32::try_from(over).unwrap()),
            &Extras::default(),
            Mode::Normal,
        )
        .unwrap(),
    )
    .to_string();
    let sections = base.replace("\"#123456\"}", "\"#123456\",\"zz_future\":1}");
    let decoded = open(&sections);
    let reason = decoded.read_only().unwrap();
    assert_eq!(reason.unknown_content_total, over);
    assert_eq!(decoded.project.sections.len(), over);
}

/// Unknown keys of `local` and `local.speleodb` (a newer build's per-machine
/// and sync state) survive a local-only rewrite and a normal save, in their
/// canonical place after the known keys; a detached copy and an upload, which
/// carry no per-machine state, leave them out (review finding
/// H-frontend-wire-2). Injection: dropping an unknown key in `read_local`, or
/// not writing `preserved` in `write_local`, loses them on the toggle.
#[test]
fn unknown_local_keys_survive_every_rewrite_of_this_machine() {
    let (p, extras) = example();
    let text = text_of(&encode(&p, &extras, Mode::Normal).unwrap()).to_string();
    let newer = text
        .replacen(
            "\"local\":{",
            "\"local\":{\"zz_machine\":{\"keep\":[1,2.50]},",
            1,
        )
        .replacen("\"last_edit\":", "\"zz_sync\":true,\"last_edit\":", 1);
    assert_ne!(newer, text);
    let decoded = open(&newer);
    assert!(decoded.read_only().is_none());
    assert!(
        !decoded
            .notes
            .iter()
            .any(|n| matches!(n, DecodeNote::LocalDropped { .. })),
        "{:?}",
        decoded.notes
    );
    assert_eq!(
        decoded.extras.local.preserved,
        vec![(
            "zz_machine".to_string(),
            RawJson::parse(r#"{"keep":[1,2.50]}"#).unwrap()
        )]
    );
    assert_eq!(
        decoded.extras.local.speleodb.preserved,
        vec![("zz_sync".to_string(), RawJson::parse("true").unwrap())]
    );

    // A SpeleoDB sync-state change: a local-only rewrite.
    let mut toggled = decoded.extras.clone();
    toggled.local.speleodb.unpushed_edits = false;
    let rewritten = text_of(&rewrite_local(newer.as_bytes(), &toggled).unwrap()).to_string();
    assert!(
        rewritten.contains(
            "\"local\":{\"speleodb\":{\"base\":\
             \"3a7bd3e2360a3d29eea436fcfb7e44c735d117c4\",\
             \"last_edit\":\"2025-11-20T13:00:00.000000000Z\",\"zz_sync\":true},\
             \"zz_machine\":{\"keep\":[1,2.50]}},\n"
        ),
        "{rewritten}"
    );

    // A normal save keeps them, and is a fixpoint.
    let saved = encode(&decoded.project, &decoded.extras, Mode::Normal).unwrap();
    let again = decode(&saved, &DecodeOptions::default()).unwrap();
    assert_eq!(again.extras.local, decoded.extras.local);
    assert_eq!(
        encode(&again.project, &again.extras, Mode::Normal).unwrap(),
        saved
    );

    // No per-machine state leaves the machine.
    for mode in [
        Mode::DetachedCopy,
        Mode::ForPush(super::PushOptions::default()),
    ] {
        let out = encode(&decoded.project, &decoded.extras, mode).unwrap();
        assert!(!text_of(&out).contains("zz_"), "{mode:?}");
    }
}

/// Legacy `local.display` entries (both JSON booleans and earlier string
/// spellings) still decode leniently so the app can seed its per-project
/// app-data display store on first open, while re-encoding omits `local.display`
/// from `.stalx` so view toggles never touch the survey file.
#[test]
fn display_toggles_are_json_booleans_and_strings_still_read() {
    let (p, extras) = example();
    let written = encode(&p, &extras, Mode::Normal).unwrap();
    let text = text_of(&written);
    assert!(
        !text.contains("\"display\""),
        "new encodes must not write local.display into .stalx: {text}"
    );

    let with_bools = text.replacen(
        "\"local\":{",
        "\"local\":{\"display\":{\"geometryMode\":\"measured\",\"grid\":true,\
         \"gridSpacing\":\"10\",\"hiddenSections\":\"[1,2]\",\"showGrid\":true,\
         \"showSatellite\":false},",
        1,
    );
    let expected: std::collections::BTreeMap<String, String> = [
        ("geometryMode", "measured"),
        ("grid", "true"),
        ("gridSpacing", "10"),
        ("hiddenSections", "[1,2]"),
        ("showGrid", "true"),
        ("showSatellite", "false"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();

    let decoded = open(&with_bools);
    assert!(
        !decoded
            .notes
            .iter()
            .any(|n| matches!(n, DecodeNote::LocalDropped { .. })),
        "{:?}",
        decoded.notes
    );
    assert_eq!(decoded.extras.local.display, expected);

    // An earlier version 2 file: every setting a string.
    let earlier = with_bools
        .replace("\"grid\":true", "\"grid\":\"true\"")
        .replace("\"showGrid\":true", "\"showGrid\":\"true\"")
        .replace("\"showSatellite\":false", "\"showSatellite\":\"false\"");
    assert_ne!(earlier, with_bools);
    let decoded = open(&earlier);
    assert_eq!(decoded.extras.local.display, expected);
    // Re-encoding strips legacy local.display cleanly back to canonical bytes.
    assert_eq!(
        encode(&decoded.project, &decoded.extras, Mode::Normal).unwrap(),
        written
    );

    // A value that is neither is dropped with a note, as before.
    let odd = with_bools.replace("\"showGrid\":true", "\"showGrid\":1");
    let decoded = open(&odd);
    assert!(!decoded.extras.local.display.contains_key("showGrid"));
    assert!(decoded
        .notes
        .iter()
        .any(|n| matches!(n, DecodeNote::LocalDropped { .. })));
}

#[test]
fn unknown_features_cover_unresolved_header_and_shot_credit_indices() {
    let (project, extras) = example();
    let bytes = encode(&project, &extras, Mode::Normal).unwrap();
    let newer = text_of(&bytes).replacen(REQUIRES, r#""requires":["future-credit"]"#, 1);
    for from in [r#""credit":0"#, r#""credit":null"#] {
        let unresolved = newer.replacen(from, r#""credit":1"#, 1);
        assert!(
            matches!(
                decode(unresolved.as_bytes(), &DecodeOptions::default()),
                Err(super::DecodeError::NewerFeatures { features, .. })
                    if features == ["future-credit"]
            ),
            "{from}"
        );
    }
}

/// The documented example with a station on no line (an invariant this
/// version holds, which a future feature could relax).
fn example_with_an_off_line_station() -> String {
    let (p, extras) = example();
    let text = text_of(&encode(&p, &extras, Mode::Normal).unwrap()).to_string();
    let edited = text
        .replacen("\"station\":8,", "\"station\":10,", 1)
        .replacen("[6,\"C1\"]\n", "[6,\"C1\"],\n[9,\"Z9\"]\n", 1);
    assert_eq!(edited.matches("Z9").count(), 1);
    edited
}

/// A file that requires a feature this build does not know is read as far as
/// this build can; when its survey then breaks an invariant, the refusal says
/// "made with a newer Stalagmight", never that the file is damaged: the
/// feature may be what relaxes the rule (review finding C-file-format-2).
/// Unknown survey keys alone do not change the verdict, since tier 1 never
/// changes meaning. Injection: returning `DecodeError::Invalid` whatever the
/// `requires` list says fails the first assertion.
#[test]
fn a_rule_broken_under_an_unknown_feature_is_newer_not_damaged() {
    let broken = example_with_an_off_line_station();
    let newer = broken.replacen(REQUIRES, "\"requires\":[\"zz-future\"]", 1);
    match decode(newer.as_bytes(), &DecodeOptions::default()) {
        Err(super::DecodeError::NewerFeatures {
            features,
            violations,
        }) => {
            assert_eq!(features, vec!["zz-future".to_string()]);
            assert!(!violations.is_empty());
        }
        other => panic!("not refused as newer: {other:?}"),
    }
    let message = decode(newer.as_bytes(), &DecodeOptions::default())
        .unwrap_err()
        .to_string();
    assert!(message.contains("newer Stalagmight"), "{message}");
    assert!(message.contains("zz-future"), "{message}");

    // The same survey without the unknown feature is damaged.
    assert!(matches!(
        decode(broken.as_bytes(), &DecodeOptions::default()),
        Err(super::DecodeError::Invalid { .. })
    ));
    let tier_one = broken.replacen("[9,\"Z9\"]", "[9,\"Z9\",{\"zz_future\":1}]", 1);
    assert!(matches!(
        decode(tier_one.as_bytes(), &DecodeOptions::default()),
        Err(super::DecodeError::Invalid { .. })
    ));
}

/// A summary that is not an object (a third-party writer's `null`) opens,
/// and the rewrites that edit it leave it out instead of failing: a display
/// toggle, a sync-state change and a Recents rename all still work (review
/// finding C-file-format-5). Injection: writing such a summary through
/// `replace_keys` again fails both rewrites with "expected an object".
#[test]
fn a_summary_that_is_not_an_object_never_blocks_a_rewrite() {
    let (p, extras) = example();
    let text = text_of(&encode(&p, &extras, Mode::Normal).unwrap()).to_string();
    let at = text.find("\"summary\":").unwrap();
    let end = at + text[at..].find(",\n").unwrap();
    let nulled = format!("{}\"summary\":null{}", &text[..at], &text[end..]);
    let decoded = open(&nulled);
    assert!(decoded.read_only().is_none());

    let rewritten = rewrite_local(nulled.as_bytes(), &decoded.extras).unwrap();
    assert!(!text_of(&rewritten).contains("\"summary\""));
    let again = decode(&rewritten, &DecodeOptions::default()).unwrap();
    assert_eq!(again.project, decoded.project);
    assert_eq!(again.extras.local, decoded.extras.local);

    let renamed = super::rename_project(nulled.as_bytes(), "Renamed").unwrap();
    assert!(!text_of(&renamed).contains("\"summary\""));
    let again = decode(&renamed, &DecodeOptions::default()).unwrap();
    assert_eq!(again.project.name, "Renamed");
}

/// The closure counter is range-checked like the station and Section ones:
/// at the format's integer bound the file opens (the ids are used up), one
/// more closure breaks an invariant (so the app refuses the edit), a counter
/// or a closure id past the bound is invalid, and salvage lowers the counter
/// and drops the closure (review finding C-file-format-6). Injection: without
/// the bound, the closure minted at the bound validates and the save fails.
#[test]
fn the_closure_counter_is_range_checked() {
    use crate::models::survey::{ClosureStrategy, CounterKind, Violation, MAX_CLOSURE_ID};
    let (p, extras) = example();
    let text = text_of(&encode(&p, &extras, Mode::Normal).unwrap()).to_string();
    let at_bound = text.replacen(
        "\"closure\":2,",
        &format!("\"closure\":{MAX_CLOSURE_ID},"),
        1,
    );
    assert_ne!(at_bound, text);
    let mut decoded = open(&at_bound);
    assert!(decoded.project.is_valid());
    decoded
        .project
        .push_closure(1, None, 4, None, ClosureStrategy::Batch);
    assert!(decoded
        .project
        .validate()
        .contains(&Violation::CounterOutOfRange {
            counter: CounterKind::Closure,
            next: MAX_CLOSURE_ID + 1,
        }));

    let mut past = p.clone();
    past.counters.next_closure_id = MAX_CLOSURE_ID + 1;
    assert!(!past.is_valid());
    let mut last_id = p;
    last_id.closures[0].id = MAX_CLOSURE_ID;
    assert!(last_id.validate().contains(&Violation::IdOutOfRange {
        kind: CounterKind::Closure,
        id: MAX_CLOSURE_ID,
    }));

    // A file whose only closure has the last id: salvage drops it and keeps
    // the counter writable.
    let last = at_bound.replacen(
        "{\"id\":1,\"a\":4",
        &format!("{{\"id\":{MAX_CLOSURE_ID},\"a\":4"),
        1,
    );
    assert_ne!(last, at_bound);
    let (salvaged, report) = super::decode_salvage(last.as_bytes());
    let salvaged = salvaged.unwrap();
    assert!(salvaged.closures.is_empty(), "{report:?}");
    assert!(encode(&salvaged, &Extras::default(), Mode::Normal).is_ok());
}

/// Section names are unique within a project (`docs/file-format.md` 5.7),
/// and a file is held to it at load: two Sections of one name are an
/// invariant violation, and salvage renames the later one as Add .stalx
/// would (review finding C-file-format-12). Injection: without the
/// `DuplicateSectionName` check the file opens and re-saves as it is.
#[test]
fn section_names_are_unique_at_load() {
    use crate::models::survey::Violation;
    let (p, extras) = example();
    let text = text_of(&encode(&p, &extras, Mode::Normal).unwrap()).to_string();
    let twice = text
        .replacen("\"section\":1}", "\"section\":2}", 1)
        .replacen(
            "{\"id\":0,\"name\":\"Upstream\",\"color\":\"#4ecdc4\"}\n",
            "{\"id\":0,\"name\":\"Upstream\",\"color\":\"#4ecdc4\"},\n\
             {\"id\":1,\"name\":\"Upstream\",\"color\":\"#abc\"}\n",
            1,
        );
    assert_eq!(twice.matches("\"Upstream\"").count(), 2);
    match decode(twice.as_bytes(), &DecodeOptions::default()) {
        Err(super::DecodeError::Invalid { violations }) => assert_eq!(
            violations,
            vec![Violation::DuplicateSectionName {
                name: "Upstream".to_string(),
                first: 0,
                second: 1,
            }]
        ),
        other => panic!("two Sections of one name opened: {other:?}"),
    }
    let (salvaged, report) = super::decode_salvage(twice.as_bytes());
    let salvaged = salvaged.unwrap();
    let names: Vec<&str> = salvaged.sections.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(names, ["Upstream", "Upstream (2)"], "{report:?}");
}

/// The documented solver rule (`docs/file-format.md` section 3, review
/// findings C-file-format-4 and B-derived-solver-2): a different `solver` is
/// surfaced only when it changes what users see, and a writer whose formulas
/// would make this version show the survey differently says so with a
/// `requires` feature, which opens the file read-only with the "made with a
/// newer Stalagmight" banner. A bump alone is informative: the file opens
/// editable, the note is kept for the log, and a save stamps the formulas
/// that derived what the user saw last (this version's).
#[test]
fn a_different_solver_is_surfaced_only_through_requires() {
    let (p, extras) = example();
    let text = text_of(&encode(&p, &extras, Mode::Normal).unwrap()).to_string();
    let bumped = text.replacen("\"solver\":1,", "\"solver\":2,", 1);
    let decoded = open(&bumped);
    assert!(decoded.read_only().is_none());
    assert!(decoded
        .notes
        .contains(&DecodeNote::OtherSolver { found: 2 }));
    let saved = encode(&decoded.project, &decoded.extras, Mode::Normal).unwrap();
    assert_eq!(text_of(&saved), text, "a save stamps this version's solver");

    let visible = bumped.replacen(REQUIRES, "\"requires\":[\"solver-2-layout\"]", 1);
    let decoded = open(&visible);
    let reason = decoded.read_only().unwrap();
    assert_eq!(reason.unknown_features, vec!["solver-2-layout".to_string()]);
    assert!(reason
        .to_string()
        .starts_with("made with a newer Stalagmight"));
}

#[test]
fn history_alone_separates_body_extensions_on_both_local_rewrite_paths() {
    let bytes = encode(
        &Project::new("Empty", None),
        &Extras::default(),
        Mode::Normal,
    )
    .unwrap();
    let text = text_of(&bytes).replace(
        r#""end":true"#,
        r#""history":{},"future_body":42,"end":true"#,
    );
    let extras = open(&text).extras;
    assert_eq!(extras.preserved.top_body.len(), 1);
    let cache = super::CachedV2::parse(text.as_bytes().into()).unwrap();
    for bytes in [
        rewrite_local(text.as_bytes(), &extras).unwrap(),
        super::rewrite_local_keeping_history(text.as_bytes(), &extras).unwrap(),
        cache.with_local(&extras, true).unwrap().to_bytes(),
        cache.with_local(&extras, false).unwrap().to_bytes(),
    ] {
        let after = open(text_of(&bytes));
        assert_eq!(after.extras.preserved, extras.preserved);
    }
}

#[test]
fn read_only_rewrites_keep_raw_display_until_writable_migration() {
    let (project, extras) = example();
    let bytes = encode(&project, &extras, Mode::Normal).unwrap();
    let display = r#""display":{"showGrid":true, "future":[1,2.50]}"#;
    let text = text_of(&bytes)
        .replacen(r#""local":{"#, &format!(r#""local":{{{display},"#), 1)
        .replacen(r#""start":"#, r#""unknown":true,"start":"#, 1);
    let mut extras = open(&text).extras;
    assert!(extras.read_only.is_some());
    extras.local.display.clear();
    let cache = super::CachedV2::parse(text.as_bytes().into()).unwrap();
    let updated = cache.with_local(&extras, true).unwrap();
    for bytes in [
        rewrite_local(text.as_bytes(), &extras).unwrap(),
        updated.with_local(&extras, true).unwrap().to_bytes(),
    ] {
        assert!(text_of(&bytes).contains(display));
    }
    assert!(
        !text_of(&super::rewrite_download(text.as_bytes(), &extras, true).unwrap())
            .contains(display)
    );
    extras.read_only = None;
    assert!(!text_of(&updated.with_local(&extras, true).unwrap().to_bytes()).contains(display));
}
