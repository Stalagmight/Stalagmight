//! Release-build benchmarks for closure processing, archived-identity indexes,
//! and tree-path metrics.
//!
//! Independent sweeps across closures, components/anchors, changed comments,
//! restored identities, path depth, junction degree, and closure-chain hubs.
//! Fully synthetic in-memory data only; no fixture files.
//!
//! Run with:
//! ```text
//! cargo test --release --manifest-path src-tauri/Cargo.toml -p stalagmight-models --lib p5_bench -- --ignored --nocapture --test-threads=1
//! ```

use std::hint::black_box;
use std::time::Instant;

use crate::{GpsCoordinates, LineId, ShotData, StationId};

use super::{
    ArchivedStation, ClosureEnd, ClosureStrategy, LineMeta, Placement, Project, StartAt, ZeroDatum,
};

fn shot(azimuth: f64, length: f64, depth: f64, tag: &str) -> ShotData {
    ShotData {
        uuid: Some(uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_OID, tag.as_bytes()).to_string()),
        azimuth_in: azimuth,
        azimuth_out: azimuth,
        length,
        depth_in: depth,
        depth_out: depth,
        ..ShotData::default()
    }
}

fn meta(name: String) -> LineMeta {
    LineMeta {
        name: Some(name),
        color: "#4ecdc4".to_string(),
        ..LineMeta::default()
    }
}

fn gps(lat: f64, lon: f64) -> GpsCoordinates {
    GpsCoordinates {
        latitude: lat,
        longitude: lon,
        depth_reference: 0.0,
    }
}

fn runs() -> usize {
    std::env::var("STALAGMIGHT_PERF_RUNS")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|&n| n > 0)
        .unwrap_or(9)
}

fn bench<T>(name: &str, size: &str, mut f: impl FnMut() -> T) -> T {
    let n = runs();
    // Warmup
    let mut last = black_box(f());
    let mut times = Vec::with_capacity(n);
    for _ in 0..n {
        let start = Instant::now();
        last = black_box(f());
        times.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    times.sort_by(f64::total_cmp);
    let median = times[times.len() / 2];
    let min = times[0];
    println!("{name:<44}\t{size:<20}\tmedian={median:8.3} ms\tmin={min:8.3} ms");
    last
}

/// `components` datum-held pieces (each 2 shots) joined by `closures` closures
/// (mix of `Move` snaps and `Batch` closures between components).
fn sweep_components_and_closures(components: usize, closures: usize) -> Project {
    let mut p = Project::new("P5-Align", None);
    let mut ends: Vec<(StationId, StationId, LineId)> = Vec::with_capacity(components);
    for i in 0..components {
        let shots = vec![
            shot(90.0, 5.0, 10.0, &format!("al-{i}-0")),
            shot(90.0, 5.0, 10.0, &format!("al-{i}-1")),
        ];
        let line = p
            .add_line(meta(format!("C{i}")), StartAt::New, shots)
            .expect("add line");
        let chain = p.line_stations(line).expect("chain").to_vec();
        let lat = 20.5 + (i as f64) * 1e-4;
        p.push_datum(ZeroDatum {
            via: Some(line),
            ..ZeroDatum::new(chain[0], gps(lat, -87.25))
        });
        ends.push((chain[0], *chain.last().expect("end"), line));
    }
    for k in 0..closures {
        let i = k % components;
        let j = (k + 1 + (k / components)) % components;
        if i == j {
            continue;
        }
        let strategy = if k % 2 == 0 {
            ClosureStrategy::Move
        } else {
            ClosureStrategy::Batch
        };
        p.push_closure(
            ends[i].1,
            Some(ends[i].2),
            ends[j].0,
            Some(ends[j].2),
            strategy,
        );
    }
    p
}

/// Deep cave trunk of `shots_count` shots with `closure_count` closures
/// archiving one end each and spanning long tree paths.
fn sweep_deep_archived_closures(shots_count: usize, closure_count: usize) -> Project {
    let mut p = Project::new("P5-Deep", None);
    let shots: Vec<ShotData> = (0..shots_count)
        .map(|i| shot(90.0, 5.0, 10.0 + (i % 5) as f64 * 0.1, &format!("dp-{i}")))
        .collect();
    let main = p
        .add_line(meta("Main".to_string()), StartAt::New, shots)
        .expect("main");
    let chain = p.line_stations(main).expect("chain").to_vec();
    p.push_datum(ZeroDatum {
        via: Some(main),
        ..ZeroDatum::new(chain[0], gps(20.5, -87.25))
    });
    // Create branches so archived closures are non-overlapping (valid C1/C2).
    let step = (shots_count / closure_count.max(1)).max(1);
    for k in 0..closure_count {
        let anchor_idx = (k * step) % shots_count;
        let target_idx = (anchor_idx + shots_count / 2) % shots_count;
        let anchor = chain[anchor_idx];
        let target = chain[target_idx];
        let b_shots = vec![
            shot(0.0, 4.0, 10.0, &format!("dpb-{k}-0")),
            shot(0.0, 4.0, 10.0, &format!("dpb-{k}-1")),
        ];
        let branch = p
            .add_line(meta(format!("B{k}")), StartAt::Station(anchor), b_shots)
            .expect("branch");
        let b_end = p
            .line(branch)
            .expect("branch")
            .shots
            .last()
            .expect("end")
            .to;
        let cid = p.push_closure(
            b_end,
            Some(branch),
            target,
            Some(main),
            ClosureStrategy::Batch,
        );
        if let Some(c) = p.closures.iter_mut().find(|c| c.id == cid) {
            c.archived = Some(ClosureEnd::A);
        }
    }
    p
}

/// Pair of states `(before, after)` with `stations` commented stations where
/// `changed` of them become archived records or move comments.
fn sweep_hidden_comments(stations: usize, changed: usize) -> (Project, Project) {
    let mut before = Project::new("P5-Comments", None);
    let shots: Vec<ShotData> = (0..stations)
        .map(|i| shot(90.0, 5.0, 10.0, &format!("hc-{i}")))
        .collect();
    let line = before
        .add_line(meta("Main".to_string()), StartAt::New, shots)
        .expect("line");
    let chain = before.line_stations(line).expect("chain").to_vec();
    before.placements.push(Placement {
        station: chain[0],
        x: 0.0,
        y: 0.0,
    });
    for (i, &sid) in chain.iter().enumerate() {
        if let Some(s) = before.station_mut(sid) {
            s.comment = Some(format!("note-{i}"));
        }
    }
    let mut after = before.clone();
    // Simulate `changed` stations losing visibility of their comment: half
    // merged away into archived records on `holder` (valid A1: removed from
    // `after.stations`), half moved to a fresh archived record id (simulating
    // restore carry-over into a hidden record).
    let holder = chain[0];
    for (i, &sid) in chain
        .iter()
        .enumerate()
        .take(changed.min(chain.len() - 1) + 1)
        .skip(1)
    {
        let text = format!("note-{i}");
        if i % 2 == 0 {
            // Archived under its own id (station record moved into holder.archived).
            after.stations.remove(&sid);
            if let Some(h) = after.station_mut(holder) {
                h.archived.push(ArchivedStation {
                    id: sid,
                    name: format!("A{i}"),
                    comment: Some(text),
                    external: None,
                    into: None,
                    lines: Vec::new(),
                });
            }
        } else {
            // Moved to a fresh archived record id (simulating restore carry-over).
            if let Some(s) = after.station_mut(sid) {
                s.comment = None;
            }
            let new_id = after.counters.next_station_id;
            after.counters.next_station_id += 1;
            if let Some(h) = after.station_mut(holder) {
                h.archived.push(ArchivedStation {
                    id: new_id,
                    name: format!("M{i}"),
                    comment: Some(text),
                    external: None,
                    into: None,
                    lines: Vec::new(),
                });
            }
        }
    }
    (before, after)
}

/// Survey with `shots_count` shots, `closure_count` closures, and `lacking`
/// nodes that have no native line and need `restore_archived_identities`.
fn sweep_restore_identities(shots_count: usize, closure_count: usize, lacking: usize) -> Project {
    let mut p = Project::new("P5-Restore", None);
    let shots: Vec<ShotData> = (0..shots_count)
        .map(|i| shot(90.0, 5.0, 10.0, &format!("ri-{i}")))
        .collect();
    let main = p
        .add_line(meta("Main".to_string()), StartAt::New, shots)
        .expect("main");
    let chain = p.line_stations(main).expect("chain").to_vec();
    p.push_datum(ZeroDatum {
        via: Some(main),
        ..ZeroDatum::new(chain[0], gps(20.5, -87.25))
    });
    for k in 0..closure_count {
        let a = chain[(k * 3) % shots_count];
        let b = chain[(k * 3 + 20) % shots_count];
        if a != b {
            p.push_closure(a, Some(main), b, Some(main), ClosureStrategy::Batch);
        }
    }
    for (i, &sid) in chain.iter().enumerate().take(lacking.min(chain.len())) {
        let rec_id = p.counters.next_station_id;
        p.counters.next_station_id += 1;
        if let Some(s) = p.station_mut(sid) {
            s.archived.push(ArchivedStation {
                id: rec_id,
                name: format!("R{i}"),
                comment: Some(format!("rec-comment-{i}")),
                external: None,
                into: None,
                lines: vec![main],
            });
        }
    }
    p
}

/// One hub junction where `degree` lines meet, with `degree - 1` archived
/// records on the hub station.
fn sweep_junction_hub(degree: usize) -> Project {
    let mut p = Project::new("P5-Hub", None);
    let l0 = p
        .add_line(
            meta("L0".to_string()),
            StartAt::New,
            vec![shot(0.0, 10.0, 10.0, "hub-0-0")],
        )
        .expect("l0");
    let hub = p.line_stations(l0).expect("l0")[0];
    p.placements.push(Placement {
        station: hub,
        x: 0.0,
        y: 0.0,
    });
    for i in 1..degree {
        let line = p
            .add_line(
                meta(format!("L{i}")),
                StartAt::Station(hub),
                vec![shot(
                    (i as f64 * 360.0) / degree as f64,
                    10.0,
                    10.0,
                    &format!("hub-{i}-0"),
                )],
            )
            .expect("branch");
        let rec_id = p.counters.next_station_id;
        p.counters.next_station_id += 1;
        if let Some(s) = p.station_mut(hub) {
            s.archived.push(ArchivedStation {
                id: rec_id,
                name: format!("H{i}"),
                comment: None,
                external: None,
                into: None,
                lines: vec![line],
            });
        }
    }
    p
}

/// Star of `k` direct closures meeting at one hub slot (tests closure-chain
/// serialization in `SlotRelations::attach_closure_chains`).
fn sweep_closure_chain_hub(k: usize) -> Project {
    let mut p = Project::new("P5-ChainHub", None);
    let shots: Vec<ShotData> = (0..(k * 3 + 5))
        .map(|i| shot(90.0, 5.0, 10.0, &format!("ch-{i}")))
        .collect();
    let main = p
        .add_line(meta("Main".to_string()), StartAt::New, shots)
        .expect("main");
    let chain = p.line_stations(main).expect("chain").to_vec();
    p.placements.push(Placement {
        station: chain[0],
        x: 0.0,
        y: 0.0,
    });
    let hub = chain[0];
    for i in 0..k {
        let far = chain[(i + 1) * 3];
        p.push_closure(hub, Some(main), far, Some(main), ClosureStrategy::Batch);
    }
    p
}

#[test]
#[ignore = "manual performance benchmark for closure processing"]
fn p5_bench() {
    println!(
        "=== Closure Processing Benchmark Suite (runs={}) ===",
        runs()
    );

    println!("\n-- Sweep 1: closure_alignment (C closures x A anchors) --");
    for &(c, a) in &[(100, 100), (1000, 1000), (3000, 3000), (5000, 5000)] {
        let p = sweep_components_and_closures(a, c);
        let raw = p.raw_positions();
        let aligned = bench("closure_alignment", &format!("C={c}, A={a}"), || {
            p.closure_alignment(&raw)
        });
        assert_eq!(aligned.len(), p.closures.len());
    }

    println!("\n-- Sweep 2: loop_closures_wire (C archived closures on deep cave) --");
    for &(shots, c) in &[(500, 100), (3000, 500), (6000, 1000), (12000, 1500)] {
        let p = sweep_deep_archived_closures(shots, c);
        let raw = p.raw_positions();
        let aligned = p.closure_alignment(&raw);
        let wire = bench("loop_closures_wire", &format!("S={shots}, C={c}"), || {
            p.loop_closures_wire(&raw, &aligned)
        });
        assert_eq!(wire.len(), p.closures.len());
    }

    println!("\n-- Sweep 3: closures_metrics (path depth D x C closures) --");
    for &(shots, c) in &[
        (3000, 0),
        (12000, 0),
        (500, 200),
        (3000, 1000),
        (12000, 1500),
    ] {
        let p = sweep_deep_archived_closures(shots, c);
        let raw = p.raw_positions();
        let m = bench("closures_metrics", &format!("D={shots}, C={c}"), || {
            p.closures_metrics(&raw)
        });
        assert_eq!(m.len(), p.closures.len());
    }

    println!("\n-- Sweep 4: hidden_comments (S stations, K changed notes) --");
    for &(s, k) in &[(1000, 200), (3000, 500), (6000, 1000)] {
        let (before, after) = sweep_hidden_comments(s, k);
        let hidden = bench("hidden_comments", &format!("S={s}, K={k}"), || {
            after.hidden_comments(&before)
        });
        assert_eq!(hidden.len(), k);
    }

    println!("\n-- Sweep 5: restore_archived_identities (3000 shots, 500 closures, L lacking) --");
    for &lacking in &[10, 100, 300] {
        let template = sweep_restore_identities(3000, 500, lacking);
        let restored = bench(
            "restore_archived_identities",
            &format!("L={lacking}"),
            || {
                let mut copy = template.clone();
                copy.restore_archived_identities()
            },
        );
        assert_eq!(restored.len(), lacking);
    }

    println!("\n-- Sweep 6: stations_wire (junction hub degree J with J-1 records) --");
    for &deg in &[50, 200, 500] {
        let p = sweep_junction_hub(deg);
        let raw = p.raw_positions();
        let st = bench("stations_wire (junction hub)", &format!("J={deg}"), || {
            p.stations_wire(&raw)
        });
        assert_eq!(st.len(), deg * 2);
    }

    println!("\n-- Sweep 7: stations_wire (closure-chain hub with K direct closures) --");
    for &k in &[20, 50, 100, 250] {
        let p = sweep_closure_chain_hub(k);
        let raw = p.raw_positions();
        let st = bench("stations_wire (chain hub)", &format!("K={k}"), || {
            p.stations_wire(&raw)
        });
        assert!(!st.is_empty());
    }

    println!("\n-- Sweep 8: closure_removal / lines_shown_differently (S shots, C archived) --");
    for &(shots, c) in &[(500, 100), (3000, 500)] {
        let p = sweep_deep_archived_closures(shots, c);
        let cid = p.closures[0].id;
        let rem = bench("closure_removal", &format!("S={shots}, C={c}"), || {
            p.closure_removal(cid).expect("removal")
        });
        assert!(rem.archived.is_some());
    }

    println!("\n-- Sweep 9: project_state_wire end-to-end (deep cave + archived closures) --");
    for &(shots, c) in &[(500, 100), (3000, 500), (12000, 1500)] {
        let p = sweep_deep_archived_closures(shots, c);
        let raw = p.raw_positions();
        let st = bench(
            "project_state_wire_with",
            &format!("S={shots}, C={c}"),
            || p.project_state_wire_with(&raw, false),
        );
        assert_eq!(st.project.loop_closures.len(), c);
    }
}
