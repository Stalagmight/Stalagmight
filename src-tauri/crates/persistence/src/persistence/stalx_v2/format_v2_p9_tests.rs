//! Unit tests for direct history-entry encoding, shared `RawJson` buffers,
//! streaming fingerprint checks, and header-first format sniffing in `stalx_v2`.

use std::io::Write as _;

use chrono::Utc;
use tempfile::TempDir;

use crate::models::prose::{ProseLine, ProsePart};
use crate::models::survey::changeset::{
    capture, encode_entry, EntryError, HistoryEntry, HistoryRefs, PreviewRow, RecordedPreview,
};
use crate::models::survey::{LineMeta, Project, StartAt};
use crate::models::{ShotData, ShotUpdates};

use super::canon::canonical_checked;
use super::{
    check_unchanged, encode, open_sniffed, read_v2_or_sniff, Extras, Fingerprint, Mode, OpenedFile,
    RawJson, SniffedRead, WriteError, SQLITE_MAGIC,
};

fn all_escaping_edge_chars() -> String {
    let mut s = String::new();
    for b in 0x00u8..=0x7fu8 {
        s.push(char::from(b));
    }
    s.push_str("quotes \" backslashes \\ slashes / unicode \u{2028}\u{2029} café 🧭");
    s
}

#[test]
fn encode_history_entry_matches_raw_json_parse_across_all_escaping_edge_cases() {
    let tricky = all_escaping_edge_chars();
    let mut before = Project::new("Before", None);
    let shot = ShotData {
        azimuth_in: 12.5,
        azimuth_out: 13.0,
        length: 5.25,
        depth_in: 10.0,
        depth_out: 10.5,
        comment: Some(tricky.clone()),
        ..ShotData::default()
    };
    let line_id = before
        .create_line(
            LineMeta {
                name: Some(tricky.clone()),
                color: "#ff0000".to_string(),
                ..LineMeta::default()
            },
            StartAt::New,
            vec![shot],
            None,
        )
        .unwrap()
        .value;
    let shot_id = before.line(line_id).unwrap().shots[0].id;
    let mut after = before.clone();
    after
        .update_shot(
            line_id,
            shot_id,
            &ShotUpdates {
                comment: Some(Some(format!("updated: {tricky}"))),
                length: Some(7.75),
                ..ShotUpdates::default()
            },
        )
        .unwrap();

    let entry = HistoryEntry {
        timestamp: Utc::now(),
        kind: format!("update_shot:{tricky}"),
        label: format!("Update shot {tricky}"),
        label_parts: vec![
            ProsePart::Text {
                text: "Update shot ".to_string(),
            },
            ProsePart::Line(ProseLine {
                text: tricky.clone(),
                line_id: Some(line_id),
                name: tricky.clone(),
            }),
        ],
        refs: HistoryRefs {
            lines: vec![line_id],
            stations: Vec::new(),
            shots: vec![before.line(line_id).unwrap().shots[0].uuid.clone()],
            closures: Vec::new(),
            sections: Vec::new(),
        },
        preview: RecordedPreview {
            rows: vec![PreviewRow {
                field: tricky.clone(),
                old: tricky.clone(),
                new: format!("new:{tricky}"),
            }],
            more: 0,
        },
        changes: capture(&before, &after),
    };

    let direct = RawJson::encode_history_entry(&entry).unwrap();
    let encoded_text = encode_entry(&entry).unwrap();
    let parsed = RawJson::parse(&encoded_text).unwrap();

    assert_eq!(direct.as_str(), parsed.as_str());
    assert!(
        direct.as_str().contains("\"v\":3") && direct.as_str().contains("\"label_parts\":"),
        "must cover v3 ProsePart wire serialization"
    );
    assert_eq!(
        canonical_checked(direct.as_str()),
        Ok(direct.as_str().to_string()),
        "direct encoding must already be canonical and within MAX_DEPTH"
    );

    // RawJson::clone must share the backing String allocation (O(1) Arc bump).
    let cloned = direct.clone();
    assert!(std::ptr::eq(
        direct.as_str().as_ptr(),
        cloned.as_str().as_ptr()
    ));
}

#[test]
fn encode_history_entry_rejects_non_finite_numbers() {
    let mut before = Project::new("Before", None);
    let shot = ShotData {
        azimuth_in: 10.0,
        azimuth_out: 10.0,
        length: 5.0,
        depth_in: 10.0,
        depth_out: 10.0,
        ..ShotData::default()
    };
    let line_id = before
        .create_line(
            LineMeta {
                name: Some("Main".to_string()),
                color: "#ff0000".to_string(),
                ..LineMeta::default()
            },
            StartAt::New,
            vec![shot],
            None,
        )
        .unwrap()
        .value;
    let mut after = before.clone();
    after.placements[0].x = f64::NAN;

    let entry = HistoryEntry {
        timestamp: Utc::now(),
        kind: "update_shot".to_string(),
        label: "Bad".to_string(),
        label_parts: Vec::new(),
        refs: HistoryRefs {
            lines: vec![line_id],
            ..HistoryRefs::default()
        },
        preview: RecordedPreview::default(),
        changes: capture(&before, &after),
    };

    assert_eq!(
        RawJson::encode_history_entry(&entry),
        Err(EntryError::NonFinite)
    );
}

#[test]
fn fingerprint_hash_file_and_matches_path_parity_and_bounds() {
    let dir = TempDir::new().unwrap();
    let cases: [(&str, Vec<u8>); 3] = [
        ("empty.bin", Vec::new()),
        ("small.bin", b"hello stalagmight".to_vec()),
        ("multichunk.bin", vec![0xA5u8; 200 * 1024 + 137]),
    ];

    for (name, data) in &cases {
        let path = dir.path().join(name);
        std::fs::write(&path, data).unwrap();
        let (_, expected) = Fingerprint::read(&path, data.len() as u64).unwrap();
        let streamed = Fingerprint::hash_file(&path, data.len() as u64).unwrap();
        assert!(streamed.same_content(&expected));
        assert_eq!(streamed.len, data.len() as u64);
        assert!(Fingerprint::matches_path(&path, &expected).unwrap());

        if !data.is_empty() {
            let err = Fingerprint::hash_file(&path, (data.len() - 1) as u64).unwrap_err();
            assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        }
    }

    // matches_path detects shorter, longer, and same-length modified files.
    let path = dir.path().join("guard.bin");
    let orig = vec![0x33u8; 100 * 1024];
    std::fs::write(&path, &orig).unwrap();
    let expected = Fingerprint::hash_file(&path, orig.len() as u64).unwrap();
    assert!(Fingerprint::matches_path(&path, &expected).unwrap());

    // Same length, 1 byte flipped near end of multi-chunk file.
    let mut flipped = orig.clone();
    *flipped.last_mut().unwrap() ^= 0x01;
    std::fs::write(&path, &flipped).unwrap();
    assert!(!Fingerprint::matches_path(&path, &expected).unwrap());

    // Shorter file.
    std::fs::write(&path, &orig[..orig.len() - 1]).unwrap();
    assert!(!Fingerprint::matches_path(&path, &expected).unwrap());

    // Longer file.
    let mut longer = orig;
    longer.push(0x00);
    std::fs::write(&path, &longer).unwrap();
    assert!(!Fingerprint::matches_path(&path, &expected).unwrap());

    // Missing file propagates NotFound.
    let missing = dir.path().join("missing.bin");
    let err = Fingerprint::matches_path(&missing, &expected).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
}

#[test]
fn sniffed_reads_refuse_oversized_v2_files_under_the_larger_legacy_cap() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("oversized.stalx");
    let mut file = std::fs::File::create(&path).unwrap();
    file.write_all(br#"{"format":"stalx","version":2,"project":{},"#)
        .unwrap();
    file.set_len(super::MAX_V2_FILE_BYTES + 1).unwrap();
    drop(file);

    for error in [
        open_sniffed(&path, super::MAX_PROJECT_FILE_BYTES)
            .map(drop)
            .unwrap_err(),
        read_v2_or_sniff(&path, super::MAX_PROJECT_FILE_BYTES)
            .map(drop)
            .unwrap_err(),
    ] {
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        assert!(error.to_string().contains("256 MiB"));
    }
}

#[test]
fn open_sniffed_and_read_v2_or_sniff_cover_all_formats_and_edges() {
    let dir = TempDir::new().unwrap();

    // 1. Canonical V2
    let project = Project::new("V2 Test", None);
    let v2_bytes = encode(&project, &Extras::default(), Mode::Normal).unwrap();
    let v2_path = dir.path().join("canonical.stalx");
    std::fs::write(&v2_path, &v2_bytes).unwrap();
    let (_, v2_expected_fp) = Fingerprint::read(&v2_path, 1024 * 1024).unwrap();

    match open_sniffed(&v2_path, 1024 * 1024).unwrap() {
        OpenedFile::V2 { bytes, fingerprint } => {
            assert_eq!(bytes, v2_bytes);
            assert!(fingerprint.same_content(&v2_expected_fp));
        }
        other => panic!("expected V2, got {other:?}"),
    }
    match read_v2_or_sniff(&v2_path, 1024 * 1024).unwrap() {
        SniffedRead::V2 { bytes, .. } => assert_eq!(bytes, v2_bytes),
        other => panic!("expected V2, got {other:?}"),
    }

    // 2. Pretty-printed V2 with > 4 KiB of leading whitespace (crosses prefix chunk)
    let mut padded_v2 = vec![b' '; 6 * 1024];
    padded_v2.extend_from_slice(&v2_bytes);
    let padded_path = dir.path().join("padded.stalx");
    std::fs::write(&padded_path, &padded_v2).unwrap();
    let (_, padded_expected_fp) = Fingerprint::read(&padded_path, 1024 * 1024).unwrap();

    match open_sniffed(&padded_path, 1024 * 1024).unwrap() {
        OpenedFile::V2 { bytes, fingerprint } => {
            assert_eq!(bytes, padded_v2);
            assert!(fingerprint.same_content(&padded_expected_fp));
        }
        other => panic!("expected V2 for padded file, got {other:?}"),
    }
    match read_v2_or_sniff(&padded_path, 1024 * 1024).unwrap() {
        SniffedRead::V2 { bytes, .. } => assert_eq!(bytes, padded_v2),
        other => panic!("expected V2 for padded file, got {other:?}"),
    }

    // 3. Multi-chunk Legacy SQLite-magic file
    let legacy_path = dir.path().join("legacy.stalx");
    {
        let mut f = std::fs::File::create(&legacy_path).unwrap();
        f.write_all(SQLITE_MAGIC).unwrap();
        f.write_all(&vec![0x77u8; 160 * 1024]).unwrap();
    }
    let (_, legacy_expected_fp) = Fingerprint::read(&legacy_path, 1024 * 1024).unwrap();
    match open_sniffed(&legacy_path, 1024 * 1024).unwrap() {
        OpenedFile::Legacy { fingerprint } => {
            assert!(fingerprint.same_content(&legacy_expected_fp));
            assert_eq!(fingerprint.len, legacy_expected_fp.len);
        }
        other => panic!("expected Legacy, got {other:?}"),
    }
    assert!(matches!(
        read_v2_or_sniff(&legacy_path, 1024 * 1024).unwrap(),
        SniffedRead::Legacy
    ));

    // 4. Unknown files: empty, random binary, UTF-8 BOM, truncated V2 prefix
    let empty_path = dir.path().join("empty.stalx");
    std::fs::write(&empty_path, []).unwrap();
    assert!(matches!(
        open_sniffed(&empty_path, 1024 * 1024).unwrap(),
        OpenedFile::Unknown { len: 0 }
    ));
    assert!(matches!(
        read_v2_or_sniff(&empty_path, 1024 * 1024).unwrap(),
        SniffedRead::Unknown { len: 0 }
    ));

    let random_path = dir.path().join("random.bin");
    std::fs::write(&random_path, vec![0xDEu8; 128 * 1024]).unwrap();
    assert!(matches!(
        open_sniffed(&random_path, 1024 * 1024).unwrap(),
        OpenedFile::Unknown { len } if len == 128 * 1024
    ));

    let bom_path = dir.path().join("bom.stalx");
    let mut bom_bytes = vec![0xEF, 0xBB, 0xBF];
    bom_bytes.extend_from_slice(&v2_bytes);
    std::fs::write(&bom_path, &bom_bytes).unwrap();
    assert!(matches!(
        open_sniffed(&bom_path, 1024 * 1024).unwrap(),
        OpenedFile::Unknown { len } if len == bom_bytes.len() as u64
    ));

    let trunc_path = dir.path().join("trunc.stalx");
    std::fs::write(&trunc_path, b"{\"format\":\"stalx\"").unwrap();
    assert!(matches!(
        open_sniffed(&trunc_path, 1024 * 1024).unwrap(),
        OpenedFile::Unknown { len: 17 }
    ));

    // 5. Oversized files refused with InvalidData regardless of format
    for path in [&v2_path, &legacy_path, &random_path] {
        let err = open_sniffed(path, 10).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        let err2 = read_v2_or_sniff(path, 10).unwrap_err();
        assert_eq!(err2.kind(), std::io::ErrorKind::InvalidData);
    }
}

#[test]
fn check_unchanged_streaming_accepts_same_and_refuses_modified_or_missing() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("check.stalx");
    let data = vec![0x5Cu8; 150 * 1024];
    std::fs::write(&path, &data).unwrap();
    let fp = Fingerprint::hash_file(&path, data.len() as u64).unwrap();

    check_unchanged(&path, &fp).unwrap();

    // Flip one byte (same length).
    let mut altered = data.clone();
    altered[100 * 1024] ^= 0xFF;
    std::fs::write(&path, &altered).unwrap();
    assert!(matches!(
        check_unchanged(&path, &fp),
        Err(WriteError::ExternallyModified { found_len: Some(len), .. }) if len == data.len() as u64
    ));

    // Grow by 1 byte.
    altered.push(1);
    std::fs::write(&path, &altered).unwrap();
    assert!(matches!(
        check_unchanged(&path, &fp),
        Err(WriteError::ExternallyModified { found_len: Some(len), .. }) if len == (data.len() + 1) as u64
    ));

    // Delete file.
    std::fs::remove_file(&path).unwrap();
    assert!(matches!(
        check_unchanged(&path, &fp),
        Err(WriteError::ExternallyModified {
            found_len: None,
            ..
        })
    ));
}

#[test]
fn open_sniffed_handles_hostile_whitespace_in_linear_time() {
    let dir = TempDir::new().unwrap();

    // 8 MiB of spaces followed by garbage: exponential chunk doubling must
    // finish in O(log N) iterations (not 2,048 fixed 4 KiB re-scans) and
    // classify Unknown with exact file length.
    let mut spaces_bad = vec![b' '; 8 * 1024 * 1024];
    spaces_bad.extend_from_slice(b"not-a-stalx-header");
    let bad_path = dir.path().join("hostile_spaces_bad.stalx");
    std::fs::write(&bad_path, &spaces_bad).unwrap();
    let expected_len = spaces_bad.len() as u64;
    assert!(matches!(
        open_sniffed(&bad_path, 16 * 1024 * 1024).unwrap(),
        OpenedFile::Unknown { len } if len == expected_len
    ));

    // When `incomplete_cap < file_len <= max_bytes`, sniffing must stop at
    // `<= incomplete_cap` bytes read (never overshooting via chunk doubling)
    // in O(log N) iterations and still report the full file length.
    let cap = 256 * 1024;
    let (format, len, stats) =
        super::atomic::sniff_with_cap_for_test(&bad_path, 16 * 1024 * 1024, cap).unwrap();
    assert_eq!(format, super::Format::Unknown);
    assert_eq!(len, expected_len);
    assert!(
        stats.bytes_read <= cap,
        "must never overshoot incomplete_cap: read {} > cap {cap}",
        stats.bytes_read
    );
    assert!(
        stats.iterations <= 10,
        "exponential chunk doubling must finish in O(log N) iterations, took {}",
        stats.iterations
    );

    // 8 MiB of pure spaces (EOF while Incomplete) also finishes cleanly.
    let pure_spaces_path = dir.path().join("hostile_spaces_eof.stalx");
    std::fs::write(&pure_spaces_path, vec![b' '; 8 * 1024 * 1024]).unwrap();
    assert!(matches!(
        read_v2_or_sniff(&pure_spaces_path, 16 * 1024 * 1024).unwrap(),
        SniffedRead::Unknown { len } if len == 8 * 1024 * 1024
    ));
}
