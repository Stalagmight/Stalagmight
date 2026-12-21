//! Size and speed of the v2 format on the bench shape (25 shots per line,
//! junction starts, LRUD on 70% of shots), for comparison with the SQLite
//! numbers of the persistence map (E3 section 7.4). Ignored; run on demand,
//! in release, on a real disk:
//!
//! ```text
//! STALX_BENCH_DIR=$HOME/.cache/stalx-v2-bench cargo test --release \
//!   -p stalagmight-persistence --lib stalx_v2::format_v2_bench_tests -- --ignored --nocapture
//! ```

use std::io::Write as _;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use super::format_v2_diff_tests::survey;
use super::{
    decode, encode, probe_path, survey_digest, write_atomic, DecodeOptions, Extras, Guard, Mode,
};

fn median(mut v: Vec<Duration>) -> f64 {
    v.sort();
    v[v.len() / 2].as_secs_f64() * 1e3
}

fn time(reps: usize, mut f: impl FnMut()) -> f64 {
    f();
    median(
        (0..reps)
            .map(|_| {
                let t = Instant::now();
                f();
                t.elapsed()
            })
            .collect(),
    )
}

fn gzip_len(bytes: &[u8]) -> usize {
    let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
    e.write_all(bytes).unwrap();
    e.finish().unwrap().len()
}

#[test]
#[ignore = "bench: run on demand in release"]
fn sizes_and_speeds() {
    let dir: PathBuf = std::env::var("STALX_BENCH_DIR").map_or_else(
        |_| std::env::temp_dir().join("stalx-v2-bench"),
        PathBuf::from,
    );
    std::fs::create_dir_all(&dir).unwrap();
    println!("| shots | v2 bytes | gzip | encode ms | decode ms | validate ms | probe us | durable write ms | survey digest ms |");
    println!("|---|---|---|---|---|---|---|---|---|");
    for (lines, reps) in [(12, 25), (200, 11), (800, 7), (4000, 3)] {
        let p = survey(lines, 25, 7);
        let extras = Extras::default();
        let bytes = encode(&p, &extras, Mode::Normal).unwrap();
        let encode_ms = time(reps, || {
            let _ = encode(&p, &extras, Mode::Normal).unwrap();
        });
        let decode_ms = time(reps, || {
            let _ = decode(&bytes, &DecodeOptions::default()).unwrap();
        });
        let validate_ms = time(reps, || {
            let _ = p.validate();
        });
        let path = dir.join(format!("bench-{lines}.stalx"));
        let _ = std::fs::remove_file(&path);
        let write_ms = time(reps, || {
            write_atomic(&path, &bytes, Guard::Overwrite).unwrap();
        });
        // The link check of the (unlinked) file on disk, as every link reader
        // makes it: it stops at the first body member (review finding O1).
        let probe_us = time(reps * 20, || {
            let _ = probe_path(&path).unwrap();
        }) * 1e3;
        // What a save, an open or a link read of a SpeleoDB copy marked
        // un-uploaded adds to tell a stale mark from un-uploaded work (S2).
        let digest_ms = time(reps, || {
            let _ = survey_digest(&bytes, "3a7bd3e2360a3d29eea436fcfb7e44c735d117c4").unwrap();
        });
        println!(
            "| {} | {} | {} | {encode_ms:.2} | {decode_ms:.2} | {validate_ms:.2} | {probe_us:.1} | {write_ms:.2} | {digest_ms:.2} |",
            lines * 25,
            bytes.len(),
            gzip_len(&bytes),
        );
    }
}

/// Comprehensive before/after review benchmark: cold vs warm encode, decode,
/// guarded write (`Guard::Expect`), `rewrite_local` with 50 undo entries,
/// `probe_path` (canonical vs non-canonical), `survey_digest`, high-degree hub
/// validation (`Topology::slot_on`), and realistic random-UUIDv4 survey size
/// profiles (Bench, DMP, Compass-ft, Mixed-Credit) + 5 MiB SpeleoDB capacity.
#[test]
#[ignore = "bench: run on demand in release"]
fn review_suite() {
    use super::test_helpers::Rng;
    use super::{
        rewrite_local, rewrite_local_keeping_history, History, RawJson, PUSH_BYTE_CAP,
    };
    use crate::models::survey::{LineMeta, Project, StartAt};
    use crate::models::{Person, ShotData, SurveyCredit};
    use std::sync::Arc;

    let dir: PathBuf = std::env::var("STALX_BENCH_DIR").map_or_else(
        |_| std::env::temp_dir().join("stalx-v2-bench-review"),
        PathBuf::from,
    );
    std::fs::create_dir_all(&dir).unwrap();

    fn random_uuid(rng: &mut Rng) -> String {
        let a = rng.next() as u32;
        let b = (rng.next() & 0xffff) as u16;
        let c = 0x4000 | ((rng.next() & 0x0fff) as u16);
        let d = 0x8000 | ((rng.next() & 0x3fff) as u16);
        let e = rng.next() & 0xffff_ffff_ffff;
        format!("{a:08x}-{b:04x}-{c:04x}-{d:04x}-{e:012x}")
    }

    // 1) Core operations on 20k and 100k bench surveys (cold encode, warm encode,
    //    decode, guarded write, rewrite_local, rewrite_local_keeping_history, digest)
    println!("\n=== CORE OPERATIONS (20k & 100k shots, with 50 undo entries) ===");
    println!("| shots | bytes | cold_enc ms | warm_enc ms | decode ms | guard_write ms | rewrite_local ms | rewrite_keep_hist ms | digest ms | canon_probe us | noncanon_probe ms |");
    println!("|---|---|---|---|---|---|---|---|---|---|---|");

    let undo_entries: Vec<RawJson> = (0..50)
        .map(|i| {
            RawJson::parse(&format!(
                r#"{{"t":"2026-12-01T12:{:02}:{:02}.000000000Z","k":"update_shot","label":"Edit shot A{i}-A{}","label_parts":["Edit shot ",{{"t":"s","n":"A{i}"}},"-",{{"t":"s","n":"A{}"}}],"ops":[{{"shot":"11111111-2222-4333-8444-{i:012x}","before":{{"length":5.5,"az_in":90.0,"az_out":90.0,"d_in":10.0,"d_out":10.5}},"after":{{"length":5.75,"az_in":90.0,"az_out":90.0,"d_in":10.0,"d_out":10.5}}}}]}}"#,
                i / 60,
                i % 60,
                i + 1,
                i + 1
            ))
            .unwrap()
        })
        .collect();

    for (lines, reps) in [(800, 7), (4000, 3)] {
        let base_p = survey(lines, 25, 42);
        let mut extras = Extras::default();
        extras.history = History {
            undo: undo_entries.clone(),
            redo: Vec::new(),
        };
        let bytes = encode(&base_p, &extras, Mode::Normal).unwrap();

        // Cold encode: fresh project whose ShotUuidIndex cache has NOT been built.
        // (`Project::clone()` resets caches; also verify `validate` + `encode` cold.)
        let cold_enc_ms = median(
            (0..reps)
                .map(|_| {
                    let fresh = base_p.clone();
                    let t = Instant::now();
                    let _ = encode(&fresh, &extras, Mode::Normal).unwrap();
                    t.elapsed()
                })
                .collect(),
        );
        let warm_enc_ms = time(reps, || {
            let _ = encode(&base_p, &extras, Mode::Normal).unwrap();
        });
        let decode_ms = time(reps, || {
            let _ = decode(&bytes, &DecodeOptions::default()).unwrap();
        });

        let path = dir.join(format!("review-{lines}.stalx"));
        let _ = std::fs::remove_file(&path);
        let mut fp = write_atomic(&path, &bytes, Guard::Overwrite).unwrap();
        let guard_write_ms = time(reps, || {
            fp = write_atomic(&path, &bytes, Guard::Expect(&fp)).unwrap();
        });

        let rewrite_local_ms = time(reps, || {
            let _ = rewrite_local(&bytes, &extras).unwrap();
        });
        let rewrite_keep_ms = time(reps, || {
            let _ = rewrite_local_keeping_history(&bytes, &extras).unwrap();
        });
        let digest_ms = time(reps, || {
            let _ = survey_digest(&bytes, "3a7bd3e2360a3d29eea436fcfb7e44c735d117c4").unwrap();
        });
        let canon_probe_us = time(reps * 20, || {
            let _ = probe_path(&path).unwrap();
        }) * 1e3;

        // Non-canonical: space after `"format":` breaks canonical layout so
        // `probe_path` must scan past the body to find trailing header keys.
        let mut noncanon = bytes.clone();
        if let Some(pos) = noncanon.windows(9).position(|w| w == b"\"format\":") {
            noncanon.insert(pos + 9, b' ');
        }
        let nc_path = dir.join(format!("review-noncanon-{lines}.stalx"));
        std::fs::write(&nc_path, &noncanon).unwrap();
        let noncanon_probe_ms = time(reps, || {
            let h = probe_path(&nc_path).unwrap();
            assert!(h.complete);
        });

        println!(
            "| {} | {} | {cold_enc_ms:.2} | {warm_enc_ms:.2} | {decode_ms:.2} | {guard_write_ms:.2} | {rewrite_local_ms:.2} | {rewrite_keep_ms:.2} | {digest_ms:.2} | {canon_probe_us:.1} | {noncanon_probe_ms:.2} |",
            lines * 25,
            bytes.len()
        );
    }

    // 2) High-degree hub validation (Topology::slot_on O(N^2) vs O(N log N))
    println!("\n=== HUB VALIDATION (N lines meeting at 1 station with N datums/archived) ===");
    println!("| hub_lines | validate ms |");
    println!("|---|---|");
    for hub_lines in [500usize, 2000, 5000] {
        let mut p = Project::new_at(
            "Hub",
            None,
            chrono::DateTime::from_timestamp(1_763_640_000, 0).unwrap(),
        );
        let mut rng = Rng(99);
        let mut hub = None;
        for i in 0..hub_lines {
            let start = match hub {
                None => StartAt::New,
                Some(s) => StartAt::Station(s),
            };
            let shot = ShotData {
                uuid: Some(random_uuid(&mut rng)),
                azimuth_in: (i % 360) as f64,
                azimuth_out: (i % 360) as f64,
                length: 5.0,
                depth_in: 10.0,
                depth_out: 10.0,
                ..Default::default()
            };
            let line_id = p
                .add_line(
                    LineMeta {
                        name: Some(format!("L{i}")),
                        color: "#4ecdc4".to_string(),
                        ..Default::default()
                    },
                    start,
                    vec![shot],
                )
                .unwrap();
            let s = p.line(line_id).unwrap().start;
            hub = Some(s);
            p.datums.push(crate::models::survey::ZeroDatum {
                station: s,
                via: Some(line_id),
                gps: crate::models::GpsCoordinates::new(20.5, -87.25, 0.0).unwrap(),
                accuracy_m: None,
                entrance: None,
                correction: None,
            });
        }
        let val_ms = time(3, || {
            let v = p.validate();
            assert!(v.is_empty());
        });
        println!("| {hub_lines} | {val_ms:.2} |");
    }

    // 3) Realistic random-UUIDv4 size profiles (20,000 shots)
    println!("\n=== REALISTIC SIZE PROFILES (20,000 shots, real random UUIDv4s) ===");
    println!("| profile | raw bytes | B/shot | gzip-6 bytes | ratio | 5 MiB ceiling (shots) |");
    println!("|---|---|---|---|---|---|");

    let build_profile = |kind: &str| -> Project {
        let mut rng = Rng(12345);
        let mut p = Project::new_at(
            format!("Profile {kind}"),
            Some("Riviera Maya".to_string()),
            chrono::DateTime::from_timestamp(1_763_640_000, 0).unwrap(),
        );
        let team_a = Arc::new(SurveyCredit {
            surveyors: vec![Person {
                name: "Alice Diver".to_string(),
                email: Some("alice@example.org".to_string()),
            }],
            explorers: Vec::new(),
            date: chrono::NaiveDate::from_ymd_opt(2026, 5, 10),
        });
        let team_b = Arc::new(SurveyCredit {
            surveyors: vec![Person {
                name: "Bob Cartographer".to_string(),
                email: Some("bob@example.org".to_string()),
            }],
            explorers: Vec::new(),
            date: chrono::NaiveDate::from_ymd_opt(2026, 5, 11),
        });
        for i in 0..800usize {
            let mut depth = 12.0;
            let shots: Vec<ShotData> = (0..25)
                .map(|j| {
                    let az = ((rng.range(0.0, 360.0) * 10.0).round() / 10.0) % 360.0;
                    let len_ft = (rng.range(5.0, 45.0) * 10.0).round() / 10.0;
                    let inc_deg = (rng.range(-15.0, 15.0) * 10.0).round() / 10.0;
                    let d_in = depth;
                    let (len_m, d_out, l, r, u, d, pin, pout, temp, marker, credit) = match kind {
                        "bench-rand-uuid" => {
                            let lrud = rng.chance(0.7);
                            let lm = (rng.range(0.5, 12.0) * 100.0).round() / 100.0;
                            let do_ = ((d_in + rng.range(-1.5, 1.5)).max(0.5) * 10.0).round() / 10.0;
                            (
                                lm,
                                do_,
                                lrud.then(|| (rng.range(0.2, 6.0) * 10.0).round() / 10.0),
                                lrud.then(|| (rng.range(0.2, 6.0) * 10.0).round() / 10.0),
                                lrud.then(|| (rng.range(0.2, 4.0) * 10.0).round() / 10.0),
                                lrud.then(|| (rng.range(0.2, 4.0) * 10.0).round() / 10.0),
                                None,
                                None,
                                rng.chance(0.5).then(|| (rng.range(22.0, 26.0) * 10.0).round() / 10.0),
                                rng.chance(0.05).then(|| rng.below(4) as u32),
                                None,
                            )
                        }
                        "dmp-raw" => {
                            let lm = (rng.range(1.0, 15.0) * 100.0).round() / 100.0;
                            let do_ = ((d_in + rng.range(-1.0, 1.0)).max(0.5) * 10.0).round() / 10.0;
                            (
                                lm,
                                do_,
                                Some((rng.range(0.5, 6.0) * 10.0).round() / 10.0),
                                Some((rng.range(0.5, 6.0) * 10.0).round() / 10.0),
                                Some((rng.range(0.5, 4.0) * 10.0).round() / 10.0),
                                Some((rng.range(0.5, 4.0) * 10.0).round() / 10.0),
                                Some(inc_deg),
                                Some(inc_deg),
                                Some((rng.range(23.0, 25.0) * 10.0).round() / 10.0),
                                Some(0u32),
                                None,
                            )
                        }
                        "compass-ft-raw" => {
                            let lm = len_ft * 0.3048;
                            let do_ = d_in + lm * inc_deg.to_radians().sin();
                            (
                                lm,
                                do_,
                                Some(((rng.range(1.0, 20.0) * 10.0).round() / 10.0) * 0.3048),
                                Some(((rng.range(1.0, 20.0) * 10.0).round() / 10.0) * 0.3048),
                                Some(((rng.range(1.0, 15.0) * 10.0).round() / 10.0) * 0.3048),
                                Some(((rng.range(1.0, 15.0) * 10.0).round() / 10.0) * 0.3048),
                                Some(inc_deg),
                                None,
                                None,
                                None,
                                None,
                            )
                        }
                        "mixed-credit-60-40" => {
                            let lrud = rng.chance(0.7);
                            let lm = (rng.range(0.5, 12.0) * 100.0).round() / 100.0;
                            let do_ = ((d_in + rng.range(-1.5, 1.5)).max(0.5) * 10.0).round() / 10.0;
                            let cr = if j < 15 {
                                Some(Arc::clone(&team_a))
                            } else {
                                Some(Arc::clone(&team_b))
                            };
                            (
                                lm,
                                do_,
                                lrud.then(|| (rng.range(0.2, 6.0) * 10.0).round() / 10.0),
                                lrud.then(|| (rng.range(0.2, 6.0) * 10.0).round() / 10.0),
                                lrud.then(|| (rng.range(0.2, 4.0) * 10.0).round() / 10.0),
                                lrud.then(|| (rng.range(0.2, 4.0) * 10.0).round() / 10.0),
                                None,
                                None,
                                None,
                                None,
                                cr,
                            )
                        }
                        _ => unreachable!(),
                    };
                    depth = d_out;
                    ShotData {
                        uuid: Some(random_uuid(&mut rng)),
                        azimuth_in: az,
                        azimuth_out: az,
                        length: len_m,
                        depth_in: d_in,
                        depth_out: d_out,
                        left: l,
                        right: r,
                        up: u,
                        down: d,
                        pitch_in: pin,
                        pitch_out: pout,
                        temperature: temp,
                        marker_index: marker,
                        credit,
                        ..Default::default()
                    }
                })
                .collect();
            let start = if i == 0 {
                StartAt::New
            } else {
                let ids: Vec<_> = p.stations.keys().copied().collect();
                StartAt::Station(ids[rng.below(ids.len())])
            };
            p.add_line(
                LineMeta {
                    name: Some(format!("Line {i}")),
                    color: "#4ecdc4".to_string(),
                    ..Default::default()
                },
                start,
                shots,
            )
            .unwrap();
        }
        let ids: Vec<_> = p.stations.keys().copied().collect();
        for id in ids {
            let st = p.station_mut(id).unwrap();
            st.name = format!("A{id}");
            if kind == "compass-ft-raw" {
                st.external = Some(st.name.clone());
            }
        }
        let first = p.lines()[0].start;
        p.set_placement(first, 0.0, 0.0).unwrap();
        p
    };

    for kind in [
        "bench-rand-uuid",
        "dmp-raw",
        "compass-ft-raw",
        "mixed-credit-60-40",
    ] {
        let p = build_profile(kind);
        let bytes = encode(&p, &Extras::default(), Mode::Normal).unwrap();
        let gz = gzip_len(&bytes);
        let bps = bytes.len() as f64 / 20_000.0;
        let ratio = bytes.len() as f64 / gz as f64;
        let ceiling = (PUSH_BYTE_CAP as f64 / bps) as usize;
        println!(
            "| {kind} | {} | {bps:.1} | {gz} | {ratio:.2}x | {ceiling} |",
            bytes.len()
        );
    }
}
