//! The header probe and the sniff: every prefix of a file probes without a
//! panic, what a prefix reports never contradicts the whole file, and the
//! probe of a file on disk reads only its first bytes.

use super::test_helpers::{generate, MEDIUM, SMALL};
use super::{encode, probe_bytes, probe_path, sniff, Format, Mode};

#[test]
fn the_probe_rejects_empty_or_overlong_project_ids() {
    let probe = |id: &str| {
        let header = format!(
            r#"{{"format":"stalx","version":2,"project":{{"name":"Cave","created":"2025-01-01T00:00:00Z","modified":"2025-01-01T00:00:00Z","id":"{id}"}},"end":true}}"#
        );
        probe_bytes(header.as_bytes()).project
    };
    assert!(probe("").is_none());
    assert!(probe(&"é".repeat(129)).is_none());
    let valid = "é".repeat(128);
    assert_eq!(probe(&valid).unwrap().id, Some(valid));
}

#[test]
fn every_prefix_probes_consistently() {
    for seed in [1, 2, 3] {
        let (p, extras) = generate(seed, SMALL);
        let bytes = encode(&p, &extras, Mode::Normal).unwrap();
        let full = probe_bytes(&bytes);
        assert!(full.complete);
        assert_eq!(full.format, Format::V2);
        assert_eq!(full.version, Some(2));
        assert_eq!(full.project.as_ref().unwrap().name, p.name);
        assert_eq!(full.speleodb, extras.speleodb);
        assert!(full.local.as_ref().is_none_or(|l| *l == extras.local));
        let sniff_len = super::PREFIX.len();
        for cut in 0..=bytes.len() {
            let header = probe_bytes(&bytes[..cut]);
            if cut >= sniff_len {
                assert_eq!(header.format, Format::V2, "cut {cut}");
            } else {
                assert_eq!(header.format, Format::Unknown, "cut {cut}");
            }
            // A prefix reports a member only once it holds the whole member,
            // and then exactly as the whole file does.
            for (part, whole) in [
                (header.summary.is_some(), full.summary.is_some()),
                (header.project.is_some(), full.project.is_some()),
                (header.speleodb.is_some(), full.speleodb.is_some()),
                (header.local.is_some(), full.local.is_some()),
            ] {
                assert!(!part || whole, "cut {cut}");
            }
            if let Some(summary) = &header.summary {
                assert_eq!(Some(summary), full.summary.as_ref(), "cut {cut}");
            }
            if let Some(project) = &header.project {
                assert_eq!(Some(project), full.project.as_ref(), "cut {cut}");
            }
            if header.speleodb.is_some() {
                assert_eq!(header.speleodb, full.speleodb, "cut {cut}");
            }
            if header.local.is_some() {
                assert_eq!(header.local, full.local, "cut {cut}");
            }
            if header.complete {
                assert_eq!(header, full, "cut {cut}");
            }
        }
    }
}

#[test]
fn the_probe_of_a_file_reads_its_header_only() {
    let dir = tempfile::tempdir().unwrap();
    let (p, extras) = generate(4, MEDIUM);
    let bytes = encode(&p, &extras, Mode::Normal).unwrap();
    let path = dir.path().join("cave.stalx");
    std::fs::write(&path, &bytes).unwrap();
    let header = probe_path(&path).unwrap();
    assert!(header.complete);
    assert_eq!(header, probe_bytes(&bytes));
    // The header of a canonical file sits in its first few kilobytes.
    let first_body = bytes
        .windows(b"\n\"stations\":[".len())
        .position(|w| w == b"\n\"stations\":[")
        .unwrap_or(bytes.len());
    assert!(first_body < 64 * 1024);

    let legacy = dir.path().join("old.stalx");
    let mut sqlite = b"SQLite format 3\0".to_vec();
    sqlite.resize(4096, 0);
    std::fs::write(&legacy, &sqlite).unwrap();
    assert_eq!(probe_path(&legacy).unwrap().format, Format::Legacy);
    let other = dir.path().join("notes.stalx");
    std::fs::write(&other, b"hello").unwrap();
    assert_eq!(probe_path(&other).unwrap().format, Format::Unknown);
}

#[test]
fn the_sniff() {
    assert_eq!(sniff(b"SQLite format 3\0rest"), Format::Legacy);
    assert_eq!(sniff(b"{\"format\":\"stalx\",\"version\":2,"), Format::V2);
    assert_eq!(sniff(b"{\"format\":\"stalx\",\"version\":9"), Format::V2);
    assert_eq!(
        sniff(b" {\n \"format\" : \"stalx\" , \"version\" : 2"),
        Format::V2
    );
    assert_eq!(
        sniff(b"\xef\xbb\xbf{\"format\":\"stalx\",\"version\":2"),
        Format::Unknown
    );
    assert_eq!(
        sniff(b"{\"version\":2,\"format\":\"stalx\"}"),
        Format::Unknown
    );
    assert_eq!(sniff(b"{\"format\":\"stalx\""), Format::Unknown);
    assert_eq!(sniff(b""), Format::Unknown);
    assert_eq!(sniff(b"PK\x03\x04"), Format::Unknown);
}

/// By contract (`docs/file-format.md` section 4, H7), every known header
/// member must appear before the first survey body member. A file that moves
/// `speleodb` or `local` after the body is refused by `decode`, and `probe`
/// stops at the first body member so neither can disagree or smuggle a link.
#[test]
fn header_members_after_the_body_are_refused_and_never_smuggled() {
    let (p, extras) = super::format_v2_doc_tests::example();
    let text = String::from_utf8(encode(&p, &extras, Mode::Normal).unwrap()).unwrap();
    let mut moved = text.clone();
    for key in ["\"speleodb\":{", "\"local\":{"] {
        let start = moved.find(&format!("\n{key}")).unwrap() + 1;
        let end = start + moved[start..].find('\n').unwrap() + 1;
        let member = moved[start..end].to_string();
        moved.replace_range(start..end, "");
        let at = moved.find("\n\"end\":true").unwrap() + 1;
        moved.insert_str(at, &member);
    }
    assert_ne!(moved, text);
    let err = super::decode(moved.as_bytes(), &super::DecodeOptions::default()).unwrap_err();
    assert!(
        matches!(err, super::DecodeError::BadValue { .. }),
        "expected BadValue for post-body header member, got {err:?}"
    );

    let header = probe_bytes(moved.as_bytes());
    assert!(header.complete);
    assert!(header.speleodb.is_none());
    assert!(header.local.is_none());

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("moved.stalx");
    std::fs::write(&path, &moved).unwrap();
    assert_eq!(probe_path(&path).unwrap(), header);

    // A canonical file with a link and local state is complete at the key
    // of its first body member.
    let canonical = probe_bytes(text.as_bytes());
    let key = "\n\"sections\":";
    let body = text.find(key).unwrap() + key.len();
    assert_eq!(probe_bytes(&text.as_bytes()[..body]), canonical);
}

/// Every link and local-state shape a file Stalagmight writes can hold, the
/// push mode's revision (a link, never local state) included, encoded around
/// `p`.
fn header_shapes(p: &crate::models::survey::Project) -> Vec<(&'static str, Vec<u8>)> {
    use super::{Extras, LocalState, LocalSync, PushOptions, SpeleoDbLink};
    let link = SpeleoDbLink {
        undo_mode_raw: None,
        endpoint: "https://speleodb.example/".to_string(),
        project_id: "11111111-1111-1111-1111-111111111111".to_string(),
        project_name: "Synthetic".to_string(),
        undo_mode: None,
    };
    let display = LocalState {
        display: [("showGrid".to_string(), "true".to_string())].into(),
        ..LocalState::default()
    };
    let sync = LocalState {
        speleodb: LocalSync {
            base_commit: Some("abc1234".to_string()),
            unpushed_edits: true,
            ..LocalSync::default()
        },
        ..display.clone()
    };
    let shape = |speleodb: Option<&SpeleoDbLink>, local: &LocalState| Extras {
        speleodb: speleodb.cloned(),
        local: local.clone(),
        ..Extras::default()
    };
    let encoded = |extras: &Extras, mode: Mode| encode(p, extras, mode).unwrap();
    vec![
        (
            "unlinked",
            encoded(&shape(None, &LocalState::default()), Mode::Normal),
        ),
        (
            "unlinked, with display settings",
            encoded(&shape(None, &display), Mode::Normal),
        ),
        (
            "linked, without local state",
            encoded(&shape(Some(&link), &LocalState::default()), Mode::Normal),
        ),
        (
            "linked, with local state",
            encoded(&shape(Some(&link), &sync), Mode::Normal),
        ),
        (
            "a pushed revision",
            encoded(
                &shape(Some(&link), &sync),
                Mode::ForPush(PushOptions::default()),
            ),
        ),
        (
            "a detached copy",
            encoded(&shape(Some(&link), &sync), Mode::DetachedCopy),
        ),
    ]
}

/// Review finding O1 (package U5): a file Stalagmight wrote is read from its
/// first 64 KiB whatever its header holds. The early stop used to need all
/// six header members, so an unlinked file, or one without local state (a
/// downloaded revision is written without it), was read and parsed to its
/// end by every link check. The read is the same first chunk for a file many
/// times larger, and the header is the whole file's.
/// Injection: stop at the body only when every header member was seen
/// (`self.seen == ALL`, as before) and every shape but "linked, with local
/// state" reads the whole file.
#[test]
fn a_canonical_file_is_read_from_its_first_bytes_whatever_its_header_holds() {
    const FIRST: usize = 64 * 1024;
    let dir = tempfile::tempdir().unwrap();
    let p = super::format_v2_diff_tests::survey(8, 625, 7);
    for (shape, bytes) in header_shapes(&p) {
        assert!(bytes.len() > 8 * FIRST, "{shape}: {} bytes", bytes.len());
        let path = dir.path().join("cave.stalx");
        std::fs::write(&path, &bytes).unwrap();
        let (header, read) = super::probe::probe_path_counting(&path).unwrap();
        assert_eq!(read, FIRST, "{shape}: the first chunk only");
        assert!(header.complete, "{shape}");
        assert_eq!(
            header,
            probe_bytes(&bytes),
            "{shape}: the whole file's header"
        );
        let decoded = super::decode(&bytes, &super::DecodeOptions::default()).unwrap();
        assert_eq!(header.speleodb, decoded.extras.speleodb, "{shape}");
        assert_eq!(
            header.local.unwrap_or_default(),
            decoded.extras.local,
            "{shape}"
        );
        assert_eq!(header.project.unwrap().name, p.name, "{shape}");
    }
}

/// The timing check of O1: a link check runs for every Recents entry at
/// logout and for every cached copy, so the check of a large unlinked file
/// must cost what its header costs, not what its survey costs. 200 probes of
/// a 3.5 MB file take about 6 ms in a debug build with the canonical stop
/// (each reads 64 KiB); reading each to its end, as before, took 17 s.
#[test]
fn probing_a_large_unlinked_file_many_times_stays_fast() {
    let dir = tempfile::tempdir().unwrap();
    let p = super::format_v2_diff_tests::survey(24, 1250, 11);
    let bytes = encode(&p, &super::Extras::default(), Mode::Normal).unwrap();
    assert!(bytes.len() > 3 * 1024 * 1024, "{} bytes", bytes.len());
    let path = dir.path().join("large.stalx");
    std::fs::write(&path, &bytes).unwrap();
    let started = std::time::Instant::now();
    for _ in 0..200 {
        let header = probe_path(&path).unwrap();
        assert!(header.complete && header.speleodb.is_none());
    }
    let elapsed = started.elapsed();
    assert!(
        elapsed < std::time::Duration::from_secs(3),
        "200 probes of a {} byte file took {elapsed:?}",
        bytes.len()
    );
}

/// Reordering keys *within* the header (e.g., `local` before `speleodb`,
/// `project` after `speleodb`, or compact single-line JSON) still probes and
/// decodes identically, while moving any known header member after a body
/// member is refused by `decode` (H7).
#[test]
fn reordered_header_stays_readable_and_post_body_header_is_refused() {
    use super::{Extras, LocalState};
    let (p, extras) = super::format_v2_doc_tests::example();
    let linked = String::from_utf8(encode(&p, &extras, Mode::Normal).unwrap()).unwrap();

    // Compact single-line file with `local` before `speleodb` inside the header:
    let mut swapped = linked.clone();
    let local_start = swapped.find("\n\"local\":{").unwrap() + 1;
    let local_end = local_start + swapped[local_start..].find('\n').unwrap() + 1;
    let local_line = swapped[local_start..local_end].to_string();
    swapped.replace_range(local_start..local_end, "");
    let sdb_at = swapped.find("\n\"speleodb\":{").unwrap() + 1;
    swapped.insert_str(sdb_at, &local_line);
    let compact = swapped.replace('\n', "");

    let decoded = super::decode(compact.as_bytes(), &super::DecodeOptions::default()).unwrap();
    let header = probe_bytes(compact.as_bytes());
    assert!(header.complete);
    assert_eq!(header.speleodb, decoded.extras.speleodb);
    assert_eq!(header.local.as_ref(), Some(&decoded.extras.local));

    // Moving `speleodb` or `local` after the body is refused by `decode`.
    let move_below_body = |text: &str, keys: &[&str]| {
        let mut moved = text.to_string();
        for key in keys {
            let start = moved.find(&format!("\n\"{key}\":{{")).unwrap() + 1;
            let end = start + moved[start..].find('\n').unwrap() + 1;
            let member = moved[start..end].to_string();
            moved.replace_range(start..end, "");
            let at = moved.find("\n\"end\":true").unwrap() + 1;
            moved.insert_str(at, &member);
        }
        moved
    };
    let unlinked_extras = Extras {
        speleodb: None,
        local: LocalState {
            preserved: vec![(
                "zz_local".to_string(),
                super::RawJson::parse("true").unwrap(),
            )],
            ..LocalState::default()
        },
        ..extras
    };
    let unlinked = String::from_utf8(encode(&p, &unlinked_extras, Mode::Normal).unwrap()).unwrap();
    for (shape, text) in [
        (
            "link and local state below the body",
            move_below_body(&linked, &["speleodb", "local"]),
        ),
        (
            "link below the body",
            move_below_body(&linked, &["speleodb"]),
        ),
        (
            "one line, local state below the body",
            move_below_body(&unlinked, &["local"]).replace('\n', ""),
        ),
    ] {
        let err = super::decode(text.as_bytes(), &super::DecodeOptions::default()).unwrap_err();
        assert!(
            matches!(err, super::DecodeError::BadValue { .. }),
            "{shape}: expected BadValue, got {err:?}"
        );
    }
}

/// SEC-01 / DOS-06 / H7: duplicate top-level key or malformed `speleodb` /
/// `requires` in the header fails closed immediately without leaking partial
/// fields and without reading past the first 64 KiB chunk.
#[test]
fn probe_fails_closed_on_duplicate_or_malformed_header_without_read_amplification() {
    const FIRST: usize = 64 * 1024;
    let dir = tempfile::tempdir().unwrap();

    // 1. Duplicate top-level key at byte 30 in a 512 KiB file:
    let mut dup = String::from(
        "{\"format\":\"stalx\",\"version\":2,\"project\":{\"name\":\"LeakMe\"},\"project\":{\"name\":\"Two\"},\"pad\":\"",
    );
    dup.extend(std::iter::repeat_n('x', 512 * 1024));
    dup.push_str("\",\"end\":true}\n");
    let dup_path = dir.path().join("dup.stalx");
    std::fs::write(&dup_path, dup.as_bytes()).unwrap();
    let (h, read) = super::probe::probe_path_counting(&dup_path).unwrap();
    assert!(!h.complete, "duplicate key must not report complete");
    assert!(h.project.is_none(), "must not leak partial project field");
    assert_eq!(
        read, FIRST,
        "must stop at first chunk without amplifying reads"
    );

    // 2. Malformed `speleodb` member fails closed:
    let bad_sdb = b"{\"format\":\"stalx\",\"version\":2,\"speleodb\":{\"endpoint\":\"https://x\"},\"stations\":[],\"end\":true}\n";
    let h_sdb = probe_bytes(bad_sdb);
    assert!(!h_sdb.complete);
    assert!(h_sdb.speleodb.is_none());

    // 3. Oversized feature slug in `requires` fails closed:
    let long_feat = "f".repeat(300);
    let bad_req = format!(
        "{{\"format\":\"stalx\",\"version\":2,\"requires\":[\"{long_feat}\"],\"stations\":[],\"end\":true}}\n"
    );
    let h_req = probe_bytes(bad_req.as_bytes());
    assert!(!h_req.complete);
    assert!(h_req.requires.is_empty());
}

/// An oversized (> 256 MiB) v2 file without a body member in its first 64 KiB
/// stops after the first chunk instead of doubling up to 256 MiB.
#[test]
fn an_oversized_v2_file_without_early_body_stops_at_the_first_chunk() {
    const FIRST: usize = 64 * 1024;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("padded-oversized.stalx");
    std::fs::write(&path, b"{\"format\":\"stalx\",\"version\":2,\"pad\":\"").unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_len(super::MAX_V2_FILE_BYTES + 1)
        .unwrap();

    let (header, read) = super::probe::probe_path_counting(&path).unwrap();
    assert_eq!(header.format, Format::V2);
    assert!(header.summary.is_none());
    assert_eq!(read, FIRST, "must not grow past the first 64 KiB chunk");
}

#[test]
fn malformed_undo_modes_invalidate_the_header_but_future_tokens_keep_the_link() {
    let (project, _) = generate(1, SMALL);
    let bytes = encode(&project, &super::Extras::default(), Mode::Normal).unwrap();
    let text = String::from_utf8(bytes).unwrap().replacen(
        r#""project":{"#,
        r#""speleodb":{"endpoint":"https://example.org","project":"p","name":"N","undo_mode":TOKEN},"project":{"#,
        1,
    );
    for token in ["null", "123", "{}", "false", "[]"] {
        let file = text.replace("TOKEN", token);
        let header = probe_bytes(file.as_bytes());
        assert!(!header.complete && header.speleodb.is_none() && header.summary.is_none());
        assert!(matches!(
            super::decode(file.as_bytes(), &super::DecodeOptions::default()),
            Err(super::DecodeError::BadValue { .. })
        ));
    }
    let future = text.replace("TOKEN", r#""future""#);
    let header = probe_bytes(future.as_bytes());
    assert!(header.complete);
    let link = header.speleodb.unwrap();
    assert_eq!(link.project_id, "p");
    assert_eq!(link.undo_mode, Some(crate::models::UndoMode::Disabled));
    assert_eq!(link.undo_mode_raw.as_deref(), Some("future"));
}

#[test]
fn malformed_summary_cannot_supply_default_counts() {
    let valid = r#"{"name":"Cave","lines":1,"stations":2,"shots":1}"#;
    assert_eq!(super::Summary::read(valid).unwrap().shots, 1);
    for text in [
        "{}".into(),
        valid.replace(r#","shots":1"#, ""),
        valid.replace(r#""shots":1"#, r#""shots":"1""#),
        valid.replace(r#""name":"Cave""#, r#""name":42"#),
        valid.replace('}', r#","center":[7]}"#),
        valid.replace('}', r#","length":null}"#),
        format!("{valid} garbage"),
    ] {
        assert!(super::Summary::read(&text).is_none());
    }
}

#[test]
fn a_malformed_project_discards_the_whole_header() {
    let (project, extras) = generate(7, SMALL);
    let text = String::from_utf8(encode(&project, &extras, Mode::Normal).unwrap()).unwrap();
    for invalid in [
        r#"{"name":"a"}"#,
        r#"{"name":"a","name":"b"}"#,
        "null",
        r#"{"name":1}"#,
        r#"{"name":"Cave","created":"2025-01-01T00:00:00Z","modified":"2025-01-01T00:00:00Z","location":2}"#,
    ] {
        let mut bad = text.clone();
        let start = bad.find(r#""project":{"#).unwrap() + 10;
        let end = start + bad[start..].find('}').unwrap() + 1;
        bad.replace_range(start..end, invalid);
        let header = probe_bytes(bad.as_bytes());
        assert!(!header.complete && header.project.is_none() && header.summary.is_none());
    }
}

#[test]
fn malformed_local_keeps_the_link_and_readable_preferences() {
    for (local, base) in [
        ("null", None),
        ("[]", None),
        (r#"{"display":{},"display":{}}"#, None),
        (
            r#"{"display":{"showGrid":1},"speleodb":{"base":"abc"}}"#,
            Some("abc"),
        ),
    ] {
        let text = format!(
            r#"{{"format":"stalx","version":2,"generator":"Test","requires":["future"],
            "speleodb":{{"endpoint":"https://example.org","project":"p","name":"N"}},
            "local":{local},"end":true}}"#
        );
        let h = probe_bytes(text.as_bytes());
        assert!(h.complete);
        assert_eq!(h.local.unwrap().speleodb.base_commit.as_deref(), base);
        assert_eq!(h.speleodb.unwrap().project_id, "p");
        assert_eq!(h.generator.as_deref(), Some("Test"));
        assert_eq!(h.version, Some(2));
        assert_eq!(h.requires, ["future"]);
    }
}

#[test]
fn a_truncated_header_cannot_establish_newer_features() {
    let bytes =
        br#"{"format":"stalx","version":2,"requires":["future"],"conventions":{"length":"ft""#;
    assert!(super::probe::required_features(bytes).is_empty());
    let error = super::decode(bytes, &super::DecodeOptions::default()).unwrap_err();
    assert!(!matches!(error, super::DecodeError::NewerFeatures { .. }));
}

#[test]
fn only_an_unambiguous_newer_major_survives_the_header_member_limit() {
    let extra = (0..10_096)
        .map(|i| format!(r#""k{i}":0"#))
        .collect::<Vec<_>>()
        .join(",");
    for (version, last, expected) in [
        (3, r#""overflow":0"#, Some(3)),
        (3, r#""version":2"#, None),
        (2, r#""overflow":0"#, None),
    ] {
        let prefix = format!(
            r#"{{"format":"stalx","version":{version},"generator":"Test","requires":["future"],{extra}"#
        );
        assert!(probe_bytes(format!("{prefix}}}").as_bytes()).complete);
        let text = format!("{prefix},{last}}}");
        let h = probe_bytes(text.as_bytes());
        assert!(!h.complete && h.generator.is_none());
        assert_eq!(h.version, expected);
        if expected.is_some() {
            assert_eq!(h.requires, ["future"]);
        } else {
            assert!(h.requires.is_empty());
        }
    }
}

#[test]
fn malformed_version_tokens_are_never_recognized_as_valid_versions() {
    for version in [
        "+3",
        "03",
        "02",
        "2abc",
        "3e0",
        "2.0",
        "3 x",
        "-1",
        "-0",
        "99999999999999999999",
    ] {
        let text = format!(r#"{{"format":"stalx","version":{version},"end":true}}"#);
        assert_eq!(sniff(text.as_bytes()), Format::Unknown);
        assert!(!probe_bytes(text.as_bytes()).complete);
        assert!(matches!(
            super::decode(text.as_bytes(), &super::DecodeOptions::default()),
            Err(super::DecodeError::UnsupportedVersion { .. })
        ));
    }
}

#[test]
fn broken_headers_cannot_claim_a_newer_version_or_required_features() {
    let duplicate = probe_bytes(br#"{"format":"stalx","version":999,"version":2,"end":true}"#);
    assert!(!duplicate.complete && duplicate.version.is_none());

    for fields in [
        r#""project":null,"requires":["fake"],"other":1,"other":2"#,
        r#""project":null,"requires":["fake"],!"#,
        r#""requires":["fake"],"project":null,"version":2"#,
        r#""requires":["fake"],"project":null,"extra":! "#,
    ] {
        let text = format!(r#"{{"format":"stalx","version":2,{fields}}}"#);
        let header = probe_bytes(text.as_bytes());
        assert!(!header.complete && header.version.is_none() && header.requires.is_empty());
        let error = super::decode(text.as_bytes(), &super::DecodeOptions::default()).unwrap_err();
        assert!(!matches!(error, super::DecodeError::NewerFeatures { .. }));
    }
}

#[test]
fn malformed_metadata_does_not_end_a_partial_header_scan() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("long.stalx");
    for (fields, version) in [
        (r#""version":2"#, None),
        (r#""requires":["future"]"#, Some(3)),
        (r#""requires":{},"version":2"#, None),
    ] {
        let text = format!(
            r#"{{"format":"stalx","version":3,"project":null,{}{fields},"end":true}}"#,
            " ".repeat(65_536)
        );
        std::fs::write(&path, &text).unwrap();
        let (header, read) = super::probe::probe_path_counting(&path).unwrap();
        assert_eq!(read, text.len());
        assert!(!header.complete && header.project.is_none());
        assert_eq!(header.version, version);
        if version.is_some() {
            assert_eq!(header.requires, ["future"]);
        }
    }
}

#[test]
fn format_declarations_survive_changed_project_metadata() {
    assert_eq!(
        probe_bytes(br#"{"format":"stalx","version":3"#).version,
        Some(3)
    );
    for text in [
        r#"{"format":"stalx","version":3,"requires":["future"],"project":{"name":"Next"}}"#,
        r#"{"format":"stalx","version":3,"project":{"created":42},"requires":["future"]}"#,
    ] {
        let header = probe_bytes(text.as_bytes());
        assert_eq!(header.version, Some(3));
        assert_eq!(header.requires, ["future"]);
        assert!(!header.complete && header.project.is_none());
    }
}

#[test]
fn probe_skips_whitespace_chunks_and_stops_at_non_json() {
    const CHUNK: usize = 64 * 1024;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("spaces.stalx");
    let mut bytes = vec![b' '; 3 * CHUNK + 1];
    std::fs::write(&path, &bytes).unwrap();
    let (header, read) = super::probe::probe_path_counting(&path).unwrap();
    assert_eq!(header.format, Format::Unknown);
    assert_eq!(read, bytes.len());

    bytes.extend_from_slice(br#"{"format":"stalx","version":2,"end":true}"#);
    std::fs::write(&path, &bytes).unwrap();
    assert_eq!(probe_path(&path).unwrap().version, Some(2));
    bytes[CHUNK + 1] = b'x';
    std::fs::write(&path, bytes).unwrap();
    let (header, read) = super::probe::probe_path_counting(&path).unwrap();
    assert_eq!(header.format, Format::Unknown);
    assert_eq!(read, 2 * CHUNK);
    assert_eq!(
        probe_path(dir.path()).unwrap_err().kind(),
        std::io::ErrorKind::InvalidInput
    );
    #[cfg(unix)]
    {
        let link = dir.path().join("link.stalx");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert_eq!(probe_path(&link).unwrap().format, Format::Unknown);
        assert!(probe_path(std::path::Path::new("/dev/null")).is_err());
    }
}

#[cfg(unix)]
#[test]
fn project_reads_and_private_copies_refuse_a_fifo_before_opening() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pipe.stalx");
    assert!(std::process::Command::new("mkfifo")
        .arg(&path)
        .status()
        .unwrap()
        .success());
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let refused = super::open_sniffed(&path, 1024).is_err()
            && super::read_capped(&path, 1024).is_err()
            && crate::persistence::legacy_copy::PrivateCopy::of(&path).is_err()
            && crate::persistence::create_numbered_backup_of(&path, &path).is_err();
        let _ = tx.send(refused);
    });
    assert!(rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap());
}
