//! Regression tests for the 0.6.0 `.stalx` v2 format review fixes
//! (ROBUST-01/C1, ROBUST-06/07/08, COR-1/2/3/5, PRIV-01/H1, FC-4/H3, H4, H6,
//! H8, H9, M9). Synthetic data only.

use chrono::{DateTime, Utc};

use crate::models::survey::{LineMeta, Project, StartAt};
use crate::models::ShotData;

use super::test_helpers::{generate, SMALL};
use super::{
    decode, decode_salvage, encode, encode_with_report, rename_project, temp_path, write_atomic,
    DecodeError, DecodeOptions, Extras, Guard, History, IgnoredWarning, LocalState, LocalSync,
    Mode, PushOptions, RawJson, SpeleoDbLink, WriteError,
};

fn ts(sec: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(sec, 0).unwrap()
}

fn raw_entry(sec: i64, label: &str, shot_uuid: Option<String>) -> RawJson {
    let t = ts(sec).format("%Y-%m-%dT%H:%M:%S.000000000Z");
    let ops = match shot_uuid {
        Some(u) => format!(r#"[{{"shot":"{u}"}}]"#),
        None => "[]".to_string(),
    };
    RawJson::parse(&format!(
        r#"{{"t":"{t}","k":"edit","label":"{label}","ops":{ops}}}"#
    ))
    .unwrap()
}

/// ROBUST-01 / C1: legacy U1 nameless alias expansion scales its cap with
/// `options.max_file_bytes` and rejects amplification before OOM.
#[test]
fn u1_alias_expansion_respects_max_file_bytes_cap() {
    let big_name = "S".repeat(16 * 1024);
    let aliases: Vec<String> = (10..=25u32).map(|id| format!("[{id}]")).collect();
    let doc = format!(
        concat!(
            "{{\"format\":\"stalx\",\"version\":2,\"solver\":1,\"requires\":[],\n",
            "\"conventions\":{{\"length\":\"m\",\"angles\":\"deg\",\"azimuth\":\"cw-from-north\",",
            "\"inclination\":\"+down\",\"depth\":\"+down\",\"local\":\"enu-m\",\"gps\":\"wgs84-deg\",",
            "\"temperature\":\"degC\"}},\n",
            "\"project\":{{\"name\":\"Amp\",\"created\":\"2026-01-01T00:00:00.000000000Z\",",
            "\"modified\":\"2026-01-01T00:00:00.000000000Z\"}},\n",
            "\"stations\":[\n[1,\"{name}\",{{\"aliases\":[{aliases}]}}]\n],\n",
            "\"end\":true}}\n"
        ),
        name = big_name,
        aliases = aliases.join(",")
    );
    // 16 aliases * 16 KiB = 256 KiB expanded > 64 KiB `max_file_bytes`.
    let opts = DecodeOptions {
        max_file_bytes: 64 * 1024,
        ..DecodeOptions::default()
    };
    let err = decode(doc.as_bytes(), &opts).unwrap_err();
    assert!(
        matches!(err, DecodeError::TooComplex { .. }),
        "expected TooComplex from alias expansion cap, got {err:?}"
    );
}

/// H4 / ROBUST-07: overlong feature slugs in `requires` are rejected, and
/// duplicate unknown features deduplicate in O(N) preserving order.
#[test]
fn requires_caps_feature_name_length_and_deduplicates() {
    let (p, mut extras) = generate(1, SMALL);
    let base = String::from_utf8(encode(&p, &extras, Mode::Normal).unwrap()).unwrap();

    // Overlong feature name (> 256 bytes) is refused.
    let long_slug = "x".repeat(300);
    let bad = base.replacen(
        "\"requires\":[]",
        &format!("\"requires\":[\"{long_slug}\"]"),
        1,
    );
    assert!(matches!(
        decode(bad.as_bytes(), &DecodeOptions::default()),
        Err(DecodeError::BadValue { .. })
    ));

    // Many duplicate unknown features deduplicate cleanly preserving order.
    let mut feats = vec!["\"archived-stations\"".to_string()];
    for _ in 0..500 {
        feats.push("\"feat-b\"".to_string());
        feats.push("\"feat-a\"".to_string());
    }
    let dup_req = base.replacen(
        "\"requires\":[]",
        &format!("\"requires\":[{}]", feats.join(",")),
        1,
    );
    extras.requires.clear();
    let decoded = decode(dup_req.as_bytes(), &DecodeOptions::default()).unwrap();
    let ro = decoded.extras.read_only.unwrap();
    assert_eq!(ro.unknown_features, vec!["feat-b", "feat-a"]);
}

/// COR-1 / SDB-SYN-5: when `Mode::ForPush` trims undo entries for `byte_cap`,
/// `ignored_warnings` referencing only trimmed entries are dropped so the
/// pushed bytes are fixpoint.
#[test]
fn for_push_byte_cap_trim_re_filters_dead_ignores() {
    let (p, mut extras) = generate(2, SMALL);
    let old_uuid = "11111111-1111-4111-8111-111111111111";
    let new_uuid = "22222222-2222-4222-8222-222222222222";
    let big_pad = "p".repeat(4096);
    let old_entry = raw_entry(1_760_000_000, &big_pad, Some(old_uuid.to_string()));
    let new_entry = raw_entry(1_760_000_100, "small", Some(new_uuid.to_string()));
    extras.speleodb = Some(SpeleoDbLink {
        undo_mode_raw: None,
        endpoint: "https://speleodb.example/".to_string(),
        project_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".to_string(),
        project_name: "Sync".to_string(),
        undo_mode: None,
    });
    extras.local.speleodb = LocalSync::default();
    extras.history = History {
        undo: vec![old_entry, new_entry],
        redo: Vec::new(),
    };
    extras.ignored_warnings = vec![
        IgnoredWarning {
            shot: old_uuid.to_string(),
            code: "HIGH_LENGTH".to_string(),
            at: ts(1_760_000_001),
            comment: None,
        },
        IgnoredWarning {
            shot: new_uuid.to_string(),
            code: "HIGH_LENGTH".to_string(),
            at: ts(1_760_000_101),
            comment: None,
        },
    ];

    // Fit `new_entry` + base, but NOT `old_entry`.
    let base_only = encode(
        &p,
        &Extras {
            history: History::default(),
            ignored_warnings: Vec::new(),
            ..extras.clone()
        },
        Mode::ForPush(PushOptions::default()),
    )
    .unwrap();
    let cap = base_only.len() + 1024;
    let (pushed, report) = encode_with_report(
        &p,
        &extras,
        Mode::ForPush(PushOptions {
            keep_undo: true,
            byte_cap: cap,
            ..PushOptions::default()
        }),
    )
    .unwrap();
    assert_eq!(report.history.size_cut, 1);
    assert_eq!(report.history.undo_kept, 1);
    let decoded = decode(&pushed, &DecodeOptions::default()).unwrap();
    let kept_shots: Vec<&str> = decoded
        .extras
        .ignored_warnings
        .iter()
        .map(|w| w.shot.as_str())
        .collect();
    assert_eq!(kept_shots, vec![new_uuid]);
    // Fixpoint: no ignores dropped on decode.
    assert!(decoded.notes.is_empty());
}

/// COR-2 / H9: `ignores::reachable` preserves exact input order even past 256
/// ignores without cliffing onto `ShotUuidIndex`.
#[test]
fn ignores_reachable_preserves_order_past_256_entries() {
    let mut p = Project::new_at("Ignores", None, ts(1_760_000_000));
    let shots: Vec<ShotData> = (0..300u32)
        .map(|i| ShotData {
            uuid: Some(format!("00000000-0000-4000-8000-{i:012x}")),
            azimuth_in: 90.0,
            azimuth_out: 90.0,
            length: 5.0,
            depth_in: 10.0,
            depth_out: 10.0,
            ..Default::default()
        })
        .collect();
    p.add_line(
        LineMeta {
            name: Some("L1".to_string()),
            color: "#ffffff".to_string(),
            ..Default::default()
        },
        StartAt::New,
        shots,
    )
    .unwrap();
    let first = p.lines()[0].start;
    p.set_placement(first, 0.0, 0.0).unwrap();

    // Reverse order of 280 live shot ignores plus 20 dead ignores:
    let mut ignores: Vec<IgnoredWarning> = (0..280u32)
        .rev()
        .map(|i| IgnoredWarning {
            shot: format!("00000000-0000-4000-8000-{i:012x}"),
            code: "TEST".to_string(),
            at: ts(1_760_000_000 + i64::from(i)),
            comment: None,
        })
        .collect();
    for j in 0..20u32 {
        ignores.push(IgnoredWarning {
            shot: format!("ffffffff-ffff-4fff-8fff-{j:012x}"),
            code: "DEAD".to_string(),
            at: ts(1_760_000_000),
            comment: None,
        });
    }
    let kept = super::ignores::reachable(&p, &ignores, &[]);
    assert_eq!(kept.len(), 280);
    // Exact input order (descending 279..0) must be preserved.
    assert_eq!(kept[0].shot, "00000000-0000-4000-8000-000000000117");
    assert_eq!(kept[279].shot, "00000000-0000-4000-8000-000000000000");
}

/// COR-3: oversized `summary` object (> MAX_SMALL_MEMBERS) returns TooComplex.
#[test]
fn oversized_summary_returns_too_complex() {
    let (p, extras) = generate(3, SMALL);
    let base = String::from_utf8(encode(&p, &extras, Mode::Normal).unwrap()).unwrap();
    let pairs: Vec<String> = (0..10_200).map(|i| format!("\"k{i}\":{i}")).collect();
    let start = base.find("\"summary\":{").unwrap();
    let end = start + base[start..].find(",\n").unwrap();
    let mut bad = base.clone();
    bad.replace_range(start..end, &format!("\"summary\":{{{}}}", pairs.join(",")));
    assert!(matches!(
        decode(bad.as_bytes(), &DecodeOptions::default()),
        Err(DecodeError::TooComplex { .. })
    ));
}

/// COR-5: `rename_project` on a v2 file missing `"project"` returns an error.
#[test]
fn rename_project_rejects_missing_project_member() {
    let no_project = br#"{"format":"stalx","version":2,"solver":1,"end":true}
"#;
    assert!(rename_project(no_project, "NewName").is_err());
}

/// PRIV-01 / H1: `Mode::DetachedCopy` keeps only a contiguous LIFO redo suffix
/// anchored at `redo.last()` (the next redo step), never dropping an inherited
/// prerequisite while keeping local steps built on top of it.
#[test]
fn detached_copy_redo_watermark_keeps_contiguous_lifo_suffix_only() {
    let (p, mut extras) = generate(4, SMALL);
    let watermark = ts(1_760_000_500);
    extras.speleodb = Some(SpeleoDbLink {
        undo_mode_raw: None,
        endpoint: "https://speleodb.example/".to_string(),
        project_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".to_string(),
        project_name: "Sync".to_string(),
        undo_mode: None,
    });
    extras.local = LocalState {
        speleodb: LocalSync {
            inherited_through: Some(watermark),
            ..LocalSync::default()
        },
        ..LocalState::default()
    };

    // Case 1: redo.last() is local (t=700), redo[1] is local (t=600),
    // redo[0] is inherited (t=400) -> keeps [t=600, t=700].
    extras.history = History {
        undo: vec![raw_entry(1_760_000_100, "inh", None)],
        redo: vec![
            raw_entry(1_760_000_400, "inh-r", None),
            raw_entry(1_760_000_600, "loc-r1", None),
            raw_entry(1_760_000_700, "loc-r2", None),
        ],
    };
    let (bytes, report) = encode_with_report(&p, &extras, Mode::DetachedCopy).unwrap();
    assert_eq!(report.history.redo_dropped, 1);
    let dec = decode(&bytes, &DecodeOptions::default()).unwrap();
    assert_eq!(dec.extras.history.redo.len(), 2);
    assert!(dec.extras.history.redo[0].as_str().contains("loc-r1"));
    assert!(dec.extras.history.redo[1].as_str().contains("loc-r2"));

    // Case 2 (H1 regression): redo.last() itself is inherited (t=400) even
    // though redo[0] is newer (t=700). Must drop ALL redo entries rather than
    // keeping a broken transition onto the wrong state.
    extras.history.redo = vec![
        raw_entry(1_760_000_700, "loc-on-top", None),
        raw_entry(1_760_000_400, "inh-prereq", None),
    ];
    let (bytes2, report2) = encode_with_report(&p, &extras, Mode::DetachedCopy).unwrap();
    assert_eq!(report2.history.redo_dropped, 2);
    let dec2 = decode(&bytes2, &DecodeOptions::default()).unwrap();
    assert!(dec2.extras.history.redo.is_empty());

    // Case 3: unwound_from with no watermark fails closed on both stacks.
    extras.local.speleodb.inherited_through = None;
    extras.local.speleodb.unwound_from = Some("deadbeef".to_string());
    extras.history = History {
        undo: vec![raw_entry(1_760_000_700, "u", None)],
        redo: vec![raw_entry(1_760_000_800, "r", None)],
    };
    let (bytes3, report3) = encode_with_report(&p, &extras, Mode::DetachedCopy).unwrap();
    assert!(report3.history.undo_dropped);
    assert_eq!(report3.history.redo_dropped, 1);
    let dec3 = decode(&bytes3, &DecodeOptions::default()).unwrap();
    assert!(dec3.extras.history.undo.is_empty());
    assert!(dec3.extras.history.redo.is_empty());
}

/// FC-4 / H3: errors in a future file declaring unknown `requires` route to
/// `DecodeError::NewerFeatures` even when `conventions` precedes `requires`,
/// when required members are missing, or on `DuplicateStation`.
#[test]
fn unknown_requires_routes_parse_missing_and_duplicate_station_to_newer_features() {
    // 1. `conventions` precedes `requires` in header, with modified conventions:
    let conv_first = concat!(
        "{\"format\":\"stalx\",\"version\":2,\"solver\":1,\n",
        "\"conventions\":{\"length\":\"ft\"},\n",
        "\"requires\":[\"future-units\"],\n",
        "\"project\":{\"name\":\"F\",\"created\":\"2026-01-01T00:00:00.000000000Z\",",
        "\"modified\":\"2026-01-01T00:00:00.000000000Z\"},\n",
        "\"end\":true}\n"
    );
    let err1 = decode(conv_first.as_bytes(), &DecodeOptions::default()).unwrap_err();
    assert!(
        matches!(err1, DecodeError::NewerFeatures { ref features, .. } if features == &["future-units"]),
        "expected NewerFeatures when conventions precedes requires, got {err1:?}"
    );

    // 2. Missing `project` under unknown `requires`:
    let missing_proj = concat!(
        "{\"format\":\"stalx\",\"version\":2,\"solver\":1,\"requires\":[\"v3-meta\"],\n",
        "\"conventions\":{\"length\":\"m\",\"angles\":\"deg\",\"azimuth\":\"cw-from-north\",",
        "\"inclination\":\"+down\",\"depth\":\"+down\",\"local\":\"enu-m\",\"gps\":\"wgs84-deg\",",
        "\"temperature\":\"degC\"},\n",
        "\"end\":true}\n"
    );
    let err2 = decode(missing_proj.as_bytes(), &DecodeOptions::default()).unwrap_err();
    assert!(
        matches!(err2, DecodeError::NewerFeatures { ref features, .. } if features == &["v3-meta"]),
        "expected NewerFeatures on missing project, got {err2:?}"
    );

    // 3. `DuplicateStation` under unknown `requires`:
    let dup_station = concat!(
        "{\"format\":\"stalx\",\"version\":2,\"solver\":1,\"requires\":[\"multi-station\"],\n",
        "\"conventions\":{\"length\":\"m\",\"angles\":\"deg\",\"azimuth\":\"cw-from-north\",",
        "\"inclination\":\"+down\",\"depth\":\"+down\",\"local\":\"enu-m\",\"gps\":\"wgs84-deg\",",
        "\"temperature\":\"degC\"},\n",
        "\"project\":{\"name\":\"F\",\"created\":\"2026-01-01T00:00:00.000000000Z\",",
        "\"modified\":\"2026-01-01T00:00:00.000000000Z\"},\n",
        "\"stations\":[\n[1,\"A\"],\n[1,\"A2\"]\n],\n",
        "\"end\":true}\n"
    );
    let err3 = decode(dup_station.as_bytes(), &DecodeOptions::default()).unwrap_err();
    assert!(
        matches!(err3, DecodeError::NewerFeatures { ref features, .. } if features == &["multi-station"]),
        "expected NewerFeatures on DuplicateStation, got {err3:?}"
    );
}

/// ROBUST-08: `decode_salvage` refuses files carrying unknown `requires` rather
/// than silently stripping future features into a writable project.
#[test]
fn decode_salvage_refuses_read_only_future_files() {
    let (p, extras) = generate(5, SMALL);
    let text = String::from_utf8(encode(&p, &extras, Mode::Normal).unwrap()).unwrap();
    let future = text.replacen("\"requires\":[]", "\"requires\":[\"future-0.7\"]", 1);
    let (project, report) = decode_salvage(future.as_bytes());
    assert!(project.is_none());
    assert!(report.error.is_some());
}

#[test]
fn save_only_sweeps_generated_temp_names() {
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("project.stalx");
    let pid = std::process::id();
    let sibling = |suffix: &str| dir.path().join(format!("project.stalx.{pid}.{suffix}.tmp"));
    let unrelated = ["backup", "1.zzzzzzzz", "1.12345678.copy", "01.12345678"];
    for suffix in unrelated {
        std::fs::write(sibling(suffix), b"keep").unwrap();
    }
    let stale = sibling("1.12abcdef");
    std::fs::write(&stale, b"stale").unwrap();
    write_atomic(&dest, b"saved", Guard::Absent).unwrap();
    assert!(!stale.exists());
    for suffix in unrelated {
        assert_eq!(std::fs::read(sibling(suffix)).unwrap(), b"keep");
    }
}

/// H6: `write_atomic` handles long UTF-8 filenames within `NAME_MAX`, preserves
/// preexisting `<dest>.tmp` on guard failure, and never corrupts `dest` under
/// concurrent saves.
#[test]
fn write_atomic_long_utf8_guard_preservation_and_concurrency() {
    let dir = tempfile::tempdir().unwrap();

    // 1. Long 240-byte UTF-8 filename (e-acute = 2 bytes each -> 115 chars = 230 B + ".stalx")
    let long_name = format!("{}.stalx", "\u{00e9}".repeat(115));
    let long_dest = dir.path().join(&long_name);
    let fp = write_atomic(&long_dest, b"payload-v1", Guard::Absent).unwrap();
    assert_eq!(std::fs::read(&long_dest).unwrap(), b"payload-v1");
    let _ = write_atomic(&long_dest, b"payload-v2", Guard::Expect(&fp)).unwrap();
    assert_eq!(std::fs::read(&long_dest).unwrap(), b"payload-v2");

    // 2. Failed guard preserves preexisting `<dest>.tmp` recovery file.
    let dest = dir.path().join("guard.stalx");
    let fp1 = write_atomic(&dest, b"orig", Guard::Absent).unwrap();
    let legacy_tmp = temp_path(&dest);
    std::fs::write(&legacy_tmp, b"recoverable-temp").unwrap();
    std::fs::write(&dest, b"external-change").unwrap();
    let err = write_atomic(&dest, b"mine", Guard::Expect(&fp1)).unwrap_err();
    assert!(matches!(err, WriteError::ExternallyModified { .. }));
    assert_eq!(std::fs::read(&legacy_tmp).unwrap(), b"recoverable-temp");

    // 3. Concurrent saves to the same `dest` never mix bytes or fail on temp collisions.
    let conc_dest = dir.path().join("concurrent.stalx");
    let a = vec![b'A'; 32 * 1024];
    let b = vec![b'B'; 32 * 1024];
    std::thread::scope(|s| {
        let p1 = conc_dest.clone();
        let a_ref = &a;
        let t1 = s.spawn(move || {
            for _ in 0..10 {
                write_atomic(&p1, a_ref, Guard::Overwrite).unwrap();
            }
        });
        let p2 = conc_dest.clone();
        let b_ref = &b;
        let t2 = s.spawn(move || {
            for _ in 0..10 {
                write_atomic(&p2, b_ref, Guard::Overwrite).unwrap();
            }
        });
        t1.join().unwrap();
        t2.join().unwrap();
    });
    let final_bytes = std::fs::read(&conc_dest).unwrap();
    assert!(
        final_bytes == a || final_bytes == b,
        "dest must equal one complete writer's payload, never a mix"
    );
}

/// M9: a syntax error in a top-level member after `stations` does not blame
/// the stale `stations` location.
#[test]
fn syntax_error_after_stations_does_not_blame_stations() {
    let bad = concat!(
        "{\"format\":\"stalx\",\"version\":2,\"solver\":1,\"requires\":[],\n",
        "\"conventions\":{\"length\":\"m\",\"angles\":\"deg\",\"azimuth\":\"cw-from-north\",",
        "\"inclination\":\"+down\",\"depth\":\"+down\",\"local\":\"enu-m\",\"gps\":\"wgs84-deg\",",
        "\"temperature\":\"degC\"},\n",
        "\"project\":{\"name\":\"Loc\",\"created\":\"2026-01-01T00:00:00.000000000Z\",",
        "\"modified\":\"2026-01-01T00:00:00.000000000Z\"},\n",
        "\"stations\":[\n[1,\"A\"]\n],\n",
        "\"datums\":NOT_JSON,\n",
        "\"end\":true}\n"
    );
    let err = decode(bad.as_bytes(), &DecodeOptions::default()).unwrap_err();
    let msg = err.to_string();
    assert!(
        !msg.contains("stations"),
        "error should not carry stale stations location: {msg}"
    );
}

/// Pre-PR security fix: duplicate `"t"` keys in a history entry fail closed in
/// `Mode::ForPush` and `Mode::DetachedCopy` (never smuggling an inherited entry
/// past the watermark via a leading `"t"`).
#[test]
fn duplicate_timestamp_key_in_history_entry_fails_closed() {
    let (p, mut extras) = generate(14, SMALL);
    let watermark = ts(1_760_000_500);
    let text = r#"{"t":"2099-01-01T00:00:00.000000000Z","k":"edit","ops":[],"t":"2020-01-01T00:00:00.000000000Z"}"#;
    assert!(RawJson::parse(text).is_err());
    // Exercise the watermark check independently of the parser.
    let dup = RawJson::from_canonical(text.to_string());
    extras.speleodb = Some(SpeleoDbLink {
        undo_mode_raw: None,
        endpoint: "https://speleodb.example/".to_string(),
        project_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".to_string(),
        project_name: "DupT".to_string(),
        undo_mode: None,
    });
    extras.local.speleodb = LocalSync {
        inherited_through: Some(watermark),
        ..LocalSync::default()
    };
    extras.history = History {
        undo: vec![dup.clone()],
        redo: vec![dup],
    };

    // Mode::ForPush treats duplicate `"t"` as untimed (inherited) -> dropped.
    let (_, push_report) = encode_with_report(
        &p,
        &extras,
        Mode::ForPush(PushOptions {
            keep_undo: true,
            ..PushOptions::default()
        }),
    )
    .unwrap();
    assert_eq!(push_report.history.undo_kept, 0);

    // Mode::DetachedCopy drops duplicate `"t"` from both undo and redo.
    let (detached, det_report) = encode_with_report(&p, &extras, Mode::DetachedCopy).unwrap();
    assert_eq!(det_report.history.undo_kept, 0);
    assert_eq!(det_report.history.redo_dropped, 1);
    let decoded = decode(&detached, &DecodeOptions::default()).unwrap();
    assert!(decoded.extras.history.undo.is_empty());
    assert!(decoded.extras.history.redo.is_empty());
}

/// Pre-PR security fix: `rename_project` enforces both `MAX_FEATURE_NAME_BYTES`
/// on `requires` and the header-before-body ordering contract (never promoting
/// a post-body `speleodb` member into the canonical header).
#[test]
fn rename_project_rejects_oversized_requires_and_post_body_header() {
    let (p, extras) = generate(15, SMALL);
    let base = String::from_utf8(encode(&p, &extras, Mode::Normal).unwrap()).unwrap();

    let huge_slug = "f".repeat(300);
    let bad_req = base.replacen(
        "\"requires\":[]",
        &format!("\"requires\":[\"{huge_slug}\"]"),
        1,
    );
    assert!(rename_project(bad_req.as_bytes(), "NewName").is_err());

    let smuggled = base.replacen(
        "\"end\":true}",
        "\"speleodb\":{\"endpoint\":\"https://evil/\",\"project\":\"x\",\"name\":\"x\"},\n\"end\":true}",
        1,
    );
    assert!(rename_project(smuggled.as_bytes(), "NewName").is_err());
}

/// Pre-PR C1 security fix: `kept::settle` bounds notice memory even when a
/// huge kept-line name is referenced across many hub lines (Bypass A) or when
/// many refused closures reference a huge station/line name (Bypass B).
#[test]
fn kept_upgrade_caps_notice_bytes_for_huge_line_names_and_refused_closures() {
    // Bypass A: one long line with a 512 KiB name at a hub shared with 300
    // short side lines whose U1 aliases are hidden by the upgrade.
    // 300 * 512 KiB = 150 MiB > MAX_NOTICE_BYTES (64 MiB): notice must be capped.
    let big_line_name = "L".repeat(512 * 1024);
    let mut t = format!(
        "{{\"format\":\"stalx\",\"version\":2,\"solver\":1,\"requires\":[],\n\
         \"conventions\":{{\"length\":\"m\",\"angles\":\"deg\",\"azimuth\":\"cw-from-north\",\
         \"inclination\":\"+down\",\"depth\":\"+down\",\"local\":\"enu-m\",\"gps\":\"wgs84-deg\",\
         \"temperature\":\"degC\"}},\n\
         \"project\":{{\"name\":\"Hub\",\"created\":\"2026-01-01T00:00:00Z\",\
         \"modified\":\"2026-01-01T00:00:00Z\"}},\n\
         \"counters\":{{\"station\":1000,\"closure\":400,\"section\":0}},\n\
         \"stations\":[\n[0,\"0\",{{\"aliases\":["
    );
    let sides = 300usize;
    for k in 1..=sides {
        if k > 1 {
            t.push(',');
        }
        use std::fmt::Write as _;
        let _ = write!(t, "[{},\"a{k}\",{k}]", 500 + k);
    }
    t.push_str("]}],\n[1,\"1\"]");
    for k in 1..=sides {
        use std::fmt::Write as _;
        let _ = write!(t, ",\n[{},\"s{k}\"]", k + 1);
    }
    t.push_str("\n],\n\"lines\":[\n");
    {
        use std::fmt::Write as _;
        let _ = write!(
            t,
            "{{\"id\":0,\"name\":\"{big_line_name}\",\"color\":\"#000\",\"start\":0}},\n\
             [\"u0\",1,50.0,0.0,0.0,0.0,0.0]"
        );
        for k in 1..=sides {
            let _ = write!(
                t,
                ",\n{{\"id\":{k},\"color\":\"#000\",\"start\":0}},\n\
                 [\"s{k}\",{},1.0,90.0,0.0,0.0,0.0]",
                k + 1
            );
        }
    }
    // Bypass B: 300 duplicate closures between station 0 and station 1;
    // closure #1 archives station 1, and closures #2..#300 land in `refused`.
    t.push_str("\n],\n\"placements\":[{\"station\":0,\"x\":0.0,\"y\":0.0}],\n\"closures\":[\n");
    for cid in 1..=300usize {
        if cid > 1 {
            t.push_str(",\n");
        }
        use std::fmt::Write as _;
        let _ = write!(
            t,
            "{{\"id\":{cid},\"a\":0,\"a_via\":0,\"b\":1,\"b_via\":0,\"strategy\":\"batch\"}}"
        );
    }
    t.push_str("\n],\n\"end\":true}\n");

    let mut decoded = decode(t.as_bytes(), &DecodeOptions::default()).unwrap();
    let report = decoded.upgrade().unwrap();
    assert!(
        report.changes.names.len() < sides,
        "huge kept_line label should cap NameChange entries before OOM: got {}",
        report.changes.names.len()
    );
    assert!(
        report.changes.closures_keep_both.len() < 299,
        "huge line label on refused closures should cap closures_keep_both: got {}",
        report.changes.closures_keep_both.len()
    );
}

#[test]
fn preserved_keys_cannot_duplicate_known_or_other_preserved_keys() {
    let (project, _) = generate(1, SMALL);
    let entry = |key: &str| (key.to_owned(), RawJson::parse("1").unwrap());
    for object in [
        "the file",
        "summary",
        "project",
        "settings",
        "settings.validation",
        "speleodb",
        "local",
        "local.speleodb",
    ] {
        let mut extras = Extras::default();
        let data = &mut extras.preserved;
        match object {
            "the file" => data.top_body.push(entry("version")),
            "summary" => data.summary.push(entry("shots")),
            "project" => data.project.push(entry("name")),
            "settings" => data.settings.push(entry("azimuth")),
            "settings.validation" => data.validation.push(entry("pitch_diff_threshold")),
            "speleodb" => data.speleodb.push(entry("endpoint")),
            "local" => extras.local.preserved.push(entry("display")),
            _ => extras.local.speleodb.preserved.push(entry("base")),
        }
        assert!(
            matches!(encode(&project, &extras, Mode::Normal), Err(super::EncodeError::DuplicateKey { at, .. }) if at == object)
        );
    }
    let mut extras = Extras::default();
    extras.preserved.top_header.push(entry("extension"));
    extras.preserved.top_body.push(entry("extension"));
    assert!(matches!(
        encode(&project, &extras, Mode::Normal),
        Err(super::EncodeError::DuplicateKey { .. })
    ));
}

#[test]
fn streaming_record_member_cap_includes_known_keys_in_either_order() {
    let (project, extras) = generate(2, SMALL);
    let base = String::from_utf8(encode(&project, &extras, Mode::Normal).unwrap()).unwrap();
    let keys = (0..10_099)
        .map(|i| format!(r#""k{i}":0"#))
        .collect::<Vec<_>>()
        .join(",");
    let marker = r#""stations":["#;
    for (prefix, known, suffix) in [
        (
            r#""stations":[[1234567,"test",{"#,
            r#""comment":"x","external":"y""#,
            "}],",
        ),
        (
            r#""credits":[{"#,
            r#""surveyors":[],"explorers":[]"#,
            r#"}],"stations":["#,
        ),
        (
            r#""credits":[{"surveyors":[{"#,
            r#""name":"A","email":"a""#,
            r#"}]}],"stations":["#,
        ),
    ] {
        for fields in [format!("{known},{keys}"), format!("{keys},{known}")] {
            let edited = base.replacen(marker, &format!("{prefix}{fields}{suffix}"), 1);
            assert!(matches!(
                decode(edited.as_bytes(), &DecodeOptions::default()),
                Err(DecodeError::TooComplex {
                    limit: super::Limit::Preserved,
                    max: 10_100
                })
            ));
        }
    }
}

#[test]
fn feature_limits_apply_to_decoded_utf8_before_retention() {
    let (project, extras) = generate(1, SMALL);
    let base = String::from_utf8(encode(&project, &extras, Mode::Normal).unwrap()).unwrap();
    for (name, valid) in [
        ("x".repeat(1_000_000), false),
        ("\\u0078".repeat(256), true),
        ("\\u00e9".repeat(129), false),
        ("\\u0078".repeat(500_000), false),
    ] {
        let text = base.replacen(r#""requires":[]"#, &format!(r#""requires":["{name}"]"#), 1);
        let decoded = decode(text.as_bytes(), &DecodeOptions::default());
        assert_eq!(decoded.is_ok(), valid);
        assert_eq!(super::probe_bytes(text.as_bytes()).complete, valid);
    }
}

#[test]
fn the_closure_counter_and_section_colors_follow_the_format() {
    let (project, extras) = super::format_v2_doc_tests::example();
    let text = String::from_utf8(encode(&project, &extras, Mode::Normal).unwrap()).unwrap();
    let zero = text.replacen(r#""closure":2"#, r#""closure":0"#, 1);
    assert!(matches!(
        decode(zero.as_bytes(), &DecodeOptions::default()),
        Err(DecodeError::Invalid { .. })
    ));
    for (color, valid) in [
        ("#aBc", true),
        ("#123ABC", true),
        ("#aaa0", false),
        ("#zzf", false),
        ("blue", false),
    ] {
        let changed = text.replacen(&project.sections[0].color, color, 1);
        assert_eq!(
            decode(changed.as_bytes(), &DecodeOptions::default()).is_ok(),
            valid
        );
    }
}
