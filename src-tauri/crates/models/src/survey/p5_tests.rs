//! Correctness, oracle-equivalence, edge-case, and linear-scaling regression
//! tests for closure processing, archived-identity indexes, tree-path metrics,
//! and slot text formatting.
//!
//! All data is 100% synthetic in-memory; no fixture files are used.

use std::collections::{BTreeMap, HashSet};
use std::time::Instant;

use crate::linear_time::assert_linear;
use crate::{DatumRole, GpsCoordinates, LineId, ShotData, StationId, StationRef};

use super::metrics::ShotForest;
use super::ops_test_helpers::{assert_valid, branch, free_line, ok, run};
use super::slot_text::SlotTexts;
use super::test_helpers::{at, project};
use super::{
    ArchivedStation, ClosureEnd, ClosureStrategy, HiddenComment, LineMeta, Placement, Project,
    StartAt, ZeroDatum,
};

fn shot_len(azimuth: f64, length: f64, depth: f64, tag: &str) -> ShotData {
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

fn meta(name: &str) -> LineMeta {
    LineMeta {
        name: Some(name.to_string()),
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

/// Naive O(depth) BFS tree-path distance oracle along shots only.
fn naive_shot_path_length(project: &Project, a: StationId, b: StationId) -> Option<f64> {
    if a == b {
        return project.topology().contains(a).then_some(0.0);
    }
    let topology = project.topology();
    let n = topology.stations().len();
    let (da, db) = (topology.dense(a)?, topology.dense(b)?);
    let mut adj: Vec<Vec<(usize, f64)>> = vec![Vec::new(); n];
    project.for_each_shot_edge(|edge| {
        let w = edge.line.shots[edge.index].length.max(0.0);
        adj[edge.from].push((edge.to, w));
        adj[edge.to].push((edge.from, w));
    });
    let mut seen = vec![false; n];
    let mut queue = std::collections::VecDeque::from([(da, 0.0_f64)]);
    seen[da] = true;
    while let Some((u, dist)) = queue.pop_front() {
        if u == db {
            return Some(dist);
        }
        for &(v, w) in &adj[u] {
            if !seen[v] {
                seen[v] = true;
                queue.push_back((v, dist + w));
            }
        }
    }
    None
}

/// Naive per-item oracle for `Project::hidden_comments` matching the original
/// nested-scan specification.
fn naive_hidden_comments(after: &Project, before: &Project) -> Vec<HiddenComment> {
    let stored = |p: &Project, id: StationId| -> Option<String> {
        match p.stations.get(&id) {
            Some(s) => s.comment.clone(),
            None => p
                .stations
                .values()
                .flat_map(|s| &s.archived)
                .find(|r| r.id == id)
                .and_then(|r| r.comment.clone()),
        }
    };
    let holds = |shown: &str, text: &str| -> bool {
        shown == text
            || shown
                .strip_prefix(text)
                .is_some_and(|rest| rest.starts_with('\n'))
            || shown
                .strip_suffix(text)
                .is_some_and(|rest| rest.ends_with('\n'))
    };
    let shown_before = before.shown_comments();
    let shown_after = after.shown_comments();
    let mut out = Vec::new();
    for (&id, &text) in &shown_before {
        if shown_after.get(&id) == Some(&text) {
            continue;
        }
        let shown_elsewhere = shown_after.iter().any(|(&other, &now)| {
            other != id
                && holds(now, text)
                && stored(before, other)
                    .as_deref()
                    .is_none_or(|was| !holds(was, text))
        });
        if shown_elsewhere {
            continue;
        }
        let held_by = if stored(after, id).as_deref() == Some(text) {
            Some(id)
        } else {
            after
                .stations
                .values()
                .flat_map(|s| {
                    std::iter::once((s.id, s.comment.as_deref()))
                        .chain(s.archived.iter().map(|r| (r.id, r.comment.as_deref())))
                })
                .find(|&(other, comment)| {
                    other != id
                        && comment == Some(text)
                        && stored(before, other).as_deref() != Some(text)
                })
                .map(|(other, _)| other)
        };
        let Some(held_by) = held_by else { continue };
        if shown_after.get(&held_by) == Some(&text) {
            continue;
        }
        let Some(station) = before.stations.get(&id) else {
            continue;
        };
        out.push(HiddenComment {
            station: id,
            name: station.name.clone(),
            home_line: before.home_line(id),
            comment: text.to_string(),
            held_by,
        });
    }
    out
}

/// `closure_alignment` agrees with per-closure `closure_is_aligned` across all
/// strategies, same/cross component pairs, datum-held vs free pieces, and
/// aligned vs torn `Move` snaps.
#[test]
fn closure_alignment_matches_per_closure_check_across_all_shapes() {
    let mut p = project();
    // Piece A: datum-held
    let la = free_line(&mut p, [0.0, 0.0], run(90.0, 3, 10.0));
    let a0 = at(&p, la, 0);
    let a3 = at(&p, la, 3);
    p.placements.clear();
    p.push_datum(ZeroDatum {
        via: Some(la),
        ..ZeroDatum::new(a0, gps(20.5, -87.25))
    });
    // Piece B: datum-held, placed close to a0 so a Move snap would double-anchor
    let lb = free_line(&mut p, [0.0, 0.0], run(0.0, 2, 10.0));
    let b0 = at(&p, lb, 0);
    let b2 = at(&p, lb, 2);
    p.placements.retain(|pl| pl.station != b0);
    p.push_datum(ZeroDatum {
        via: Some(lb),
        ..ZeroDatum::new(b0, gps(20.5, -87.25))
    });
    // Piece C: free piece co-located with a3 (single datum across Move -> aligned)
    let lc = free_line(&mut p, [30.0, 0.0], run(180.0, 2, 10.0));
    let c0 = at(&p, lc, 0);
    let c2 = at(&p, lc, 2);

    // 1. Tie (always aligned)
    p.push_closure(a0, Some(la), a3, Some(la), ClosureStrategy::Tie);
    // 2. Move within 1 cm between two datum-held pieces (refused -> false)
    p.push_closure(a0, Some(la), b0, Some(lb), ClosureStrategy::Move);
    // 3. Move within 1 cm between datum-held and free piece (aligned -> true)
    p.push_closure(a3, Some(la), c0, Some(lc), ClosureStrategy::Move);
    // 4. Move far apart on same piece (torn -> false)
    p.push_closure(a0, Some(la), at(&p, la, 2), Some(la), ClosureStrategy::Move);
    // 5. Batch (never aligned)
    p.push_closure(b0, Some(lb), b2, Some(lb), ClosureStrategy::Batch);
    // 6. LeastSquaresWeighted (never aligned)
    p.push_closure(
        c0,
        Some(lc),
        c2,
        Some(lc),
        ClosureStrategy::LeastSquaresWeighted,
    );

    let raw = p.raw_positions();
    let batch = p.closure_alignment(&raw);
    let expected: Vec<bool> = p
        .closures
        .iter()
        .map(|c| p.closure_is_aligned(&raw, c))
        .collect();
    assert_eq!(batch, expected);
    assert_eq!(batch, vec![true, false, true, false, false, false]);
}

/// `depth_readings_of` resolves multi-hop transitive rigid-closure tie chains
/// in canonical sorted slot order and excludes torn/soft closures.
#[test]
fn depth_readings_of_follows_transitive_rigid_chains_only() {
    let mut p = project();
    let l1 = p
        .add_line(
            meta("L1"),
            StartAt::New,
            vec![shot_len(90.0, 10.0, 10.0, "dr-1")],
        )
        .unwrap();
    let l2 = p
        .add_line(
            meta("L2"),
            StartAt::New,
            vec![shot_len(90.0, 10.0, 14.0, "dr-2")],
        )
        .unwrap();
    let l3 = p
        .add_line(
            meta("L3"),
            StartAt::New,
            vec![shot_len(90.0, 10.0, 18.0, "dr-3")],
        )
        .unwrap();
    let l4 = p
        .add_line(
            meta("L4"),
            StartAt::New,
            vec![shot_len(90.0, 10.0, 22.0, "dr-4")],
        )
        .unwrap();
    let (s1, s2, s3, s4) = (at(&p, l1, 0), at(&p, l2, 0), at(&p, l3, 0), at(&p, l4, 0));
    for (s, x) in [(s1, 0.0), (s2, 0.0), (s3, 0.0), (s4, 50.0)] {
        p.placements.push(Placement {
            station: s,
            x,
            y: 0.0,
        });
    }
    // Rigid chain s1 --(Tie)-- s2 --(aligned Move)-- s3; soft Batch s3 -- s4 (not rigid).
    p.push_closure(s1, Some(l1), s2, Some(l2), ClosureStrategy::Tie);
    p.push_closure(s2, Some(l2), s3, Some(l3), ClosureStrategy::Move);
    p.push_closure(s3, Some(l3), s4, Some(l4), ClosureStrategy::Batch);

    let raw = p.raw_positions();
    let readings = p.depth_readings_of(&raw, s1);
    assert_eq!(
        readings,
        vec![
            (StationRef::new(l1, 0), 10.0),
            (StationRef::new(l2, 0), 14.0),
            (StationRef::new(l3, 0), 18.0),
        ]
    );
    // Starting from s3 gives the exact same canonical sorted readings.
    assert_eq!(p.depth_readings_of(&raw, s3), readings);
    // s4 is isolated from the rigid chain.
    assert_eq!(
        p.depth_readings_of(&raw, s4),
        vec![(StationRef::new(l4, 0), 22.0)]
    );
}

/// `hidden_comments` matches the naive specification oracle across archived
/// records, loop-archived nodes, restore carry-over moves, Combine "Both"
/// multi-line joins (including comments containing newlines), pre-existing
/// duplicate comments, and multiple distinct holders.
#[test]
fn hidden_comments_matches_naive_oracle_across_all_edge_cases() {
    let mut before = project();
    let l1 = free_line(&mut before, [0.0, 0.0], run(90.0, 9, 10.0));
    let s: Vec<StationId> = (0..=9).map(|i| at(&before, l1, i)).collect();

    // Assign a rich mix of comments in `before`:
    // s[0]: stays visible unchanged
    before.station_mut(s[0]).unwrap().comment = Some("kept".into());
    // s[1]: archived under its own id (merged into s[0]) -> hidden
    before.station_mut(s[1]).unwrap().comment = Some("archived-same-id".into());
    // s[2]: closure-archived behind s[0] -> hidden
    before.station_mut(s[2]).unwrap().comment = Some("closure-archived".into());
    // s[3]: moved by restore to a fresh hidden archived record -> hidden (held_by = new_id)
    before.station_mut(s[3]).unwrap().comment = Some("moved-to-record".into());
    // s[4]: joined with s[5] into Combine "Both" on s[0] ("part-a\nline2\npart-b") -> NOT hidden
    before.station_mut(s[4]).unwrap().comment = Some("part-a\nline2".into());
    before.station_mut(s[5]).unwrap().comment = Some("part-b".into());
    // s[6]: same text as s[7] which already held "shared-note" before:
    // s[6] becomes hidden in a record, s[7] still shows "shared-note" -> s[6] STILL hidden!
    before.station_mut(s[6]).unwrap().comment = Some("shared-note".into());
    before.station_mut(s[7]).unwrap().comment = Some("shared-note".into());
    // s[8]: duplicate moved text held by TWO new records -> first != id must match oracle!
    before.station_mut(s[8]).unwrap().comment = Some("dup-moved".into());
    // s[9]: deleted comment (gone completely) -> NOT hidden
    before.station_mut(s[9]).unwrap().comment = Some("deleted-note".into());

    let mut after = before.clone();
    // s[1] -> archived into s[0]
    after.stations.remove(&s[1]);
    after
        .station_mut(s[0])
        .unwrap()
        .archived
        .push(ArchivedStation {
            id: s[1],
            name: "S1".into(),
            comment: Some("archived-same-id".into()),
            external: None,
            into: None,
            lines: Vec::new(),
        });
    // s[2] -> closure-archived behind s[0]
    let cid = after.push_closure(s[2], Some(l1), s[0], Some(l1), ClosureStrategy::Batch);
    after
        .closures
        .iter_mut()
        .find(|c| c.id == cid)
        .unwrap()
        .archived = Some(ClosureEnd::A);
    // s[3] -> comment moved to fresh archived record
    after.station_mut(s[3]).unwrap().comment = None;
    let moved_id = after.counters.next_station_id;
    after.counters.next_station_id += 1;
    after
        .station_mut(s[0])
        .unwrap()
        .archived
        .push(ArchivedStation {
            id: moved_id,
            name: "M3".into(),
            comment: Some("moved-to-record".into()),
            external: None,
            into: None,
            lines: Vec::new(),
        });
    // s[4] + s[5] -> Combine "Both" shown on s[9] (which did not hold either before)
    after.station_mut(s[4]).unwrap().comment = None;
    after.station_mut(s[5]).unwrap().comment = None;
    after.station_mut(s[9]).unwrap().comment = Some("part-a\nline2\npart-b".into());
    // s[6] -> archived into s[0] while s[7] keeps its pre-existing "shared-note"
    after.stations.remove(&s[6]);
    after
        .station_mut(s[0])
        .unwrap()
        .archived
        .push(ArchivedStation {
            id: s[6],
            name: "S6".into(),
            comment: Some("shared-note".into()),
            external: None,
            into: None,
            lines: Vec::new(),
        });
    // s[8] -> cleared, and two fresh hidden records carry "dup-moved"
    after.station_mut(s[8]).unwrap().comment = None;
    let dup1 = after.counters.next_station_id;
    let dup2 = dup1 + 1;
    after.counters.next_station_id += 2;
    for (rid, name) in [(dup1, "D1"), (dup2, "D2")] {
        after
            .station_mut(s[0])
            .unwrap()
            .archived
            .push(ArchivedStation {
                id: rid,
                name: name.into(),
                comment: Some("dup-moved".into()),
                external: None,
                into: None,
                lines: Vec::new(),
            });
    }

    let got = after.hidden_comments(&before);
    let expected = naive_hidden_comments(&after, &before);
    assert_eq!(got, expected);
    // Verify expected exact stations are reported: s[1], s[2], s[3], s[6], s[8]
    let ids: Vec<StationId> = got.iter().map(|h| h.station).collect();
    assert_eq!(ids, vec![s[1], s[2], s[3], s[6], s[8]]);
}

/// Batched `restore_archived_identities` produces the exact same project state
/// and `RestoredIdentity` vector as sequential per-node restoration, including
/// rule-K line-length selection, comment carry-over/hiding, datums, hand moves,
/// closures, placements, and A1-collision broken-file fallback.
#[test]
fn restore_archived_identities_batched_matches_sequential_semantics() {
    let mut p = project();
    // Long line (100 m) and short line (20 m)
    let long = free_line(&mut p, [0.0, 0.0], run(90.0, 10, 10.0));
    let n2 = at(&p, long, 2);
    let short = branch(&mut p, n2, run(0.0, 2, 10.0));
    let n5 = at(&p, long, 5);
    let n8 = at(&p, long, 8);

    // Give n2 two records (long vs short -> long must win by rule K),
    // n5 a record with no comment (old comment must move),
    // n8 a record with its own comment (old comment must become hidden).
    p.station_mut(n2).unwrap().comment = Some("n2-old".into());
    p.station_mut(n5).unwrap().comment = Some("n5-old".into());
    p.station_mut(n8).unwrap().comment = Some("n8-old".into());

    let r_short = p.counters.next_station_id;
    let r_long = r_short + 1;
    let r_n5 = r_short + 2;
    let r_n8 = r_short + 3;
    p.counters.next_station_id += 4;

    p.station_mut(n2).unwrap().archived.extend([
        ArchivedStation {
            id: r_short,
            name: "ShortRec".into(),
            comment: None,
            external: None,
            into: None,
            lines: vec![short],
        },
        ArchivedStation {
            id: r_long,
            name: "LongRec".into(),
            comment: Some("long-rec-note".into()),
            external: None,
            into: None,
            lines: vec![long],
        },
    ]);
    p.station_mut(n5).unwrap().archived.push(ArchivedStation {
        id: r_n5,
        name: "N5Rec".into(),
        comment: None,
        external: Some("ext-n5".into()),
        into: None,
        lines: vec![long],
    });
    p.station_mut(n8).unwrap().archived.push(ArchivedStation {
        id: r_n8,
        name: "N8Rec".into(),
        comment: Some("n8-rec-note".into()),
        external: None,
        into: None,
        lines: vec![long],
    });

    // Attach datum, hand move, and closure to the restored nodes to verify all
    // references rekey cleanly in one batch.
    p.push_datum(ZeroDatum {
        via: Some(long),
        ..ZeroDatum::new(n2, gps(20.5, -87.25))
    });
    p.placements.clear();
    p.push_closure(n5, Some(long), n8, Some(long), ClosureStrategy::Batch);
    p.line_mut(long)
        .unwrap()
        .hand_moves
        .insert(n5, [1.0, 2.0, 0.5]);

    let restored = p.restore_archived_identities();
    assert_eq!(restored.len(), 3);
    // n2 chose r_long (100m > 20m), hiding "n2-old"
    assert_eq!(restored[0].old, n2);
    assert_eq!(restored[0].new, r_long);
    assert!(!restored[0].comment_moved);
    assert_eq!(restored[0].comment_hidden.as_deref(), Some("n2-old"));
    // n5 chose r_n5, moving "n5-old"
    assert_eq!(restored[1].old, n5);
    assert_eq!(restored[1].new, r_n5);
    assert!(restored[1].comment_moved);
    assert_eq!(restored[1].comment_hidden, None);
    assert_eq!(p.stations[&r_n5].comment.as_deref(), Some("n5-old"));
    // n8 chose r_n8, hiding "n8-old"
    assert_eq!(restored[2].old, n8);
    assert_eq!(restored[2].new, r_n8);
    assert!(!restored[2].comment_moved);
    assert_eq!(restored[2].comment_hidden.as_deref(), Some("n8-old"));

    // References all followed the batched rekey:
    assert_eq!(p.datums[0].station, r_long);
    assert_eq!(p.closures[0].a, r_n5);
    assert_eq!(p.closures[0].b, r_n8);
    assert_eq!(
        p.line(long).unwrap().hand_moves.get(&r_n5),
        Some(&[1.0, 2.0, 0.5])
    );
    assert!(!p.line(long).unwrap().hand_moves.contains_key(&n5));
    assert_valid(&p);
}

/// `restore_archived_identities` matches sequential per-node `rekey_node`
/// salvage bit-for-bit on crafted files with colliding archived ids:
/// duplicate target ids across two nodes, target colliding with an earlier
/// pending old id, and target colliding with an existing live station id.
#[test]
fn restore_archived_identities_handles_a1_collision_broken_file() {
    let mut p = project();
    let line = free_line(&mut p, [0.0, 0.0], run(90.0, 4, 10.0));
    let s0 = at(&p, line, 0);
    let s1 = at(&p, line, 1);
    let s2 = at(&p, line, 2);
    let s3 = at(&p, line, 3);
    let s4 = at(&p, line, 4);
    let r_dup = p.counters.next_station_id;
    p.counters.next_station_id += 1;

    // 1. s0 restores to fresh r_dup; s1 also has r_dup (pending_new collision).
    p.station_mut(s0).unwrap().archived.push(ArchivedStation {
        id: r_dup,
        name: "R0".into(),
        comment: Some("from-r0".into()),
        external: None,
        into: None,
        lines: vec![line],
    });
    p.station_mut(s1).unwrap().archived.push(ArchivedStation {
        id: r_dup,
        name: "R1-Collide".into(),
        comment: Some("from-r1".into()),
        external: None,
        into: None,
        lines: vec![line],
    });
    // 2. s2 restores to s0 (pending_old collision with s0's old id).
    p.station_mut(s2).unwrap().archived.push(ArchivedStation {
        id: s0,
        name: "R2-Takes-Old-S0".into(),
        comment: None,
        external: None,
        into: None,
        lines: vec![line],
    });
    // 3. s3 restores to s4 (existing live station id collision).
    p.station_mut(s3).unwrap().archived.push(ArchivedStation {
        id: s4,
        name: "R3-Live-Collide".into(),
        comment: None,
        external: None,
        into: None,
        lines: vec![line],
    });

    // Sequential reference oracle using one-by-one `rekey_node`.
    let mut seq = p.clone();
    let lengths = seq.measured_lengths();
    let mut seq_restored = Vec::new();
    let nodes: Vec<StationId> = seq.stations.keys().copied().collect();
    for node in nodes {
        let Some(station) = seq.stations.get(&node) else {
            continue;
        };
        if station.archived.is_empty() || !seq.native_lines(node).is_empty() {
            continue;
        }
        let Some(chosen) = Project::rule_k_measured(
            &lengths,
            station
                .archived
                .iter()
                .filter(|r| !r.is_history())
                .map(|r| (r.id, r.lines.clone())),
        ) else {
            continue;
        };
        let Some(station) = seq.stations.get_mut(&node) else {
            continue;
        };
        let old_name = station.name.clone();
        let Some(record) = station.swap_identity(chosen, Vec::new()) else {
            continue;
        };
        seq.rekey_node(node, record.id);
        seq_restored.push((node, old_name, record.id, record.name));
    }

    let restored = p.restore_archived_identities();
    assert_eq!(restored.len(), seq_restored.len());
    for (got, (old, old_name, new, _)) in restored.iter().zip(&seq_restored) {
        assert_eq!(got.old, *old);
        assert_eq!(got.old_name, *old_name);
        assert_eq!(got.new, *new);
    }
    // Exact post-restore state parity (detects any clobbering or skipped flush).
    assert_eq!(p.stations, seq.stations);
    assert_eq!(p.line(line).unwrap().start, seq.line(line).unwrap().start);
    let p_tos: Vec<_> = p.line(line).unwrap().shots.iter().map(|s| s.to).collect();
    let seq_tos: Vec<_> = seq.line(line).unwrap().shots.iter().map(|s| s.to).collect();
    assert_eq!(p_tos, seq_tos);
    assert_eq!(p.stations[&r_dup].name, "R1-Collide");
    assert_eq!(p.stations[&s0].name, "R2-Takes-Old-S0");
    assert_eq!(p.stations[&s4].name, "R3-Live-Collide");
}

/// `ShotForest::path_length` (HLD + iterative segment tree) matches a naive
/// BFS tree-path oracle on branching, deep, multi-component, and extreme-ratio
/// surveys with zero cancellation and exact line-order invariance.
#[test]
fn shot_forest_hld_matches_naive_oracle_and_avoids_cancellation() {
    let mut p = project();
    // Piece 1: a 1,000,000 m trunk followed by two tiny 0.001 m branches
    // (a prefix-sum subtraction would lose precision here; segment tree adds
    // only the path edges directly).
    let trunk = p
        .add_line(
            meta("Trunk"),
            StartAt::New,
            vec![
                shot_len(90.0, 999_999.0, 10.0, "c-0"),
                shot_len(90.0, 0.5, 10.0, "c-1"),
            ],
        )
        .unwrap();
    let j = at(&p, trunk, 2);
    let b1 = p
        .add_line(
            meta("B1"),
            StartAt::Station(j),
            vec![
                shot_len(0.0, 0.001, 10.0, "b1-0"),
                shot_len(0.0, 0.002, 10.0, "b1-1"),
            ],
        )
        .unwrap();
    let b2 = p
        .add_line(
            meta("B2"),
            StartAt::Station(j),
            vec![
                shot_len(180.0, 0.003, 10.0, "b2-0"),
                shot_len(180.0, 0.004, 10.0, "b2-1"),
            ],
        )
        .unwrap();
    // Deep comb off b1[1] to exercise multiple light/heavy chain hops.
    let deep = p
        .add_line(
            meta("Deep"),
            StartAt::Station(at(&p, b1, 1)),
            (0..60)
                .map(|i| shot_len(45.0, 1.0 + f64::from(i % 7) * 0.25, 10.0, &format!("d-{i}")))
                .collect(),
        )
        .unwrap();
    let sub = p
        .add_line(
            meta("Sub"),
            StartAt::Station(at(&p, deep, 30)),
            (0..20)
                .map(|i| shot_len(135.0, 2.5, 10.0, &format!("sub-{i}")))
                .collect(),
        )
        .unwrap();
    // Piece 2: separate component (cross-component queries must return None)
    let island = free_line(&mut p, [500.0, 500.0], run(90.0, 5, 7.0));
    p.placements.push(Placement {
        station: at(&p, trunk, 0),
        x: 0.0,
        y: 0.0,
    });
    assert_valid(&p);

    // Check extreme-ratio path (b1[2] <-> b2[2]): exact 0.001 + 0.002 + 0.003 + 0.004 = 0.010
    let tiny = p
        .shot_path_length(at(&p, b1, 2), at(&p, b2, 2))
        .expect("same tree");
    assert!(
        (tiny - 0.010).abs() < 1e-15,
        "expected exact 0.010 without trunk cancellation, got {tiny:.17}"
    );

    // Exhaustively check sample pairs across all branches & components against
    // the naive BFS oracle.
    let sample = [
        at(&p, trunk, 0),
        at(&p, trunk, 1),
        j,
        at(&p, b1, 1),
        at(&p, b1, 2),
        at(&p, b2, 2),
        at(&p, deep, 10),
        at(&p, deep, 30),
        at(&p, deep, 60),
        at(&p, sub, 20),
        at(&p, island, 0),
        at(&p, island, 5),
    ];
    let topology = p.topology();
    let forest = ShotForest::build(&p);
    for &a in &sample {
        for &b in &sample {
            let da = topology.dense(a).unwrap();
            let db = topology.dense(b).unwrap();
            let got = forest.path_length(da, db);
            let expected = naive_shot_path_length(&p, a, b);
            match (got, expected) {
                (Some(g), Some(e)) => {
                    assert!(
                        (g - e).abs() <= 1e-9 * e.max(1.0),
                        "a={a} b={b}: got {g} expected {e}"
                    );
                }
                (None, None) => {}
                other => panic!("a={a} b={b}: mismatch {other:?}"),
            }
        }
    }

    // Reordering `project.lines` must produce bit-identical `closures_metrics`.
    p.push_closure(
        at(&p, b1, 2),
        Some(b1),
        at(&p, sub, 20),
        Some(sub),
        ClosureStrategy::Batch,
    );
    let m1 = p.closures_metrics(&p.raw_positions());
    p.lines_mut().reverse();
    let m2 = p.closures_metrics(&p.raw_positions());
    assert_eq!(
        m1[0].as_ref().unwrap().path_length.to_bits(),
        m2[0].as_ref().unwrap().path_length.to_bits()
    );
}

/// `loop_closures_wire` using shared `IdentityIndex` matches per-closure
/// `closure_archive_wire` across chained archives, junction records, and
/// non-archiving closures.
#[test]
fn loop_closures_wire_matches_per_closure_archive_wire() {
    let mut p = project();
    let main = free_line(&mut p, [0.0, 0.0], run(90.0, 8, 10.0));
    let (m2, m4, m6) = (at(&p, main, 2), at(&p, main, 4), at(&p, main, 6));
    let b1 = branch(&mut p, m2, run(0.0, 3, 10.0));
    let b2 = branch(&mut p, m4, run(180.0, 3, 10.0));
    let b3 = branch(&mut p, m6, run(0.0, 3, 10.0));
    for (i, line) in [main, b1, b2, b3].into_iter().enumerate() {
        let chain = p.line_stations(line).unwrap().to_vec();
        for (j, sid) in chain.into_iter().enumerate() {
            if j > 0 || i == 0 {
                p.station_mut(sid).unwrap().name = format!("L{i}-{j}");
            }
        }
    }
    // Chained archive: b1[3] -> b2[3] -> main[8], plus non-archiving b3[3] <-> main[1].
    let (e1, e2, e3, m1, m8) = (
        at(&p, b1, 3),
        at(&p, b2, 3),
        at(&p, b3, 3),
        at(&p, main, 1),
        at(&p, main, 8),
    );
    ok(p.create_closure(
        e1,
        Some(b1),
        e2,
        Some(b2),
        ClosureStrategy::Batch,
        Some(e2),
        &[],
    ));
    ok(p.create_closure(
        e2,
        Some(b2),
        m8,
        Some(main),
        ClosureStrategy::Batch,
        Some(m8),
        &[],
    ));
    ok(p.create_closure(
        e3,
        Some(b3),
        m1,
        Some(main),
        ClosureStrategy::Batch,
        None,
        &[],
    ));
    assert_valid(&p);

    let raw = p.raw_positions();
    let aligned = p.closure_alignment(&raw);
    let wire = p.loop_closures_wire(&raw, &aligned);
    assert_eq!(wire.len(), p.closures.len());
    for (w, c) in wire.iter().zip(&p.closures) {
        assert_eq!(w.archived, p.closure_archive_wire(c), "closure {}", c.id);
    }
    // Verify chain resolution: e1 is shown_as m8.
    assert_eq!(wire[0].archived.as_ref().unwrap().shown_as.id, m8);
    assert_eq!(wire[1].archived.as_ref().unwrap().shown_as.id, m8);
    assert!(wire[2].archived.is_none());
}

/// High-degree junction (`> LINES_OF_SCAN`) verifies `Topology::slot_on`
/// binary search, `RecordIndex::home_line`, and `stations_wire` record caching.
/// High-degree closure-chain hub (`> CHAIN_DEDUPE_SCAN`) verifies exact
/// duplicate-free `closures_with` entries across the HashSet promotion threshold.
#[test]
fn high_degree_junction_and_closure_chain_hub_are_exact() {
    // 1. Junction with 30 lines (> LINES_OF_SCAN = 16)
    let mut p = project();
    let deg = 30usize;
    let l0 = p
        .add_line(
            meta("L0"),
            StartAt::New,
            vec![shot_len(0.0, 10.0, 10.0, "j0")],
        )
        .unwrap();
    let hub = at(&p, l0, 0);
    p.placements.push(Placement {
        station: hub,
        x: 0.0,
        y: 0.0,
    });
    let mut lines = vec![l0];
    for i in 1..deg {
        let lid = p
            .add_line(
                meta(&format!("L{i}")),
                StartAt::Station(hub),
                vec![shot_len(i as f64 * 10.0, 10.0, 10.0, &format!("j-{i}"))],
            )
            .unwrap();
        lines.push(lid);
    }
    // Archive multi-line record with scrambled line order so record_wire sorting is exercised.
    let rec_id = p.counters.next_station_id;
    p.counters.next_station_id += 1;
    p.station_mut(hub).unwrap().archived.push(ArchivedStation {
        id: rec_id,
        name: "HubRec".into(),
        comment: None,
        external: None,
        into: None,
        lines: vec![lines[25], lines[3], lines[18]],
    });
    let topology = p.topology();
    for &lid in &lines {
        assert_eq!(topology.slot_on(hub, lid), Some(StationRef::new(lid, 0)));
    }
    assert_eq!(topology.slot_on(hub, 99_999), None);

    let wire = p.stations_wire(&p.raw_positions());
    let hub_slots: Vec<_> = wire.iter().filter(|s| s.id == hub).collect();
    assert_eq!(hub_slots.len(), deg);
    for slot in &hub_slots {
        let recs = slot.archived.as_ref().unwrap();
        assert_eq!(recs.len(), 1);
        assert_eq!(recs[0].lines, vec![lines[3], lines[18], lines[25]]);
    }

    // 2. Closure-chain hub with 140 distinct spokes (> CHAIN_DEDUPE_SCAN = 128)
    //    PLUS parallel duplicate closures both below and above index 128 so
    //    both the linear-scan and HashSet deduplication branches must drop
    //    duplicate `(target, via)` entries.
    let mut ch = project();
    let k = 140usize;
    let main = p_line(&mut ch, k * 2 + 4);
    let hub_st = at(&ch, main, 0);
    for i in 0..k {
        let far = at(&ch, main, (i + 1) * 2);
        ch.push_closure(hub_st, Some(main), far, Some(main), ClosureStrategy::Batch);
    }
    // Parallel duplicate closures on spoke 0 (before 128) and spoke 135 (after 128).
    let far0 = at(&ch, main, 2);
    let far135 = at(&ch, main, 136 * 2);
    ch.push_closure(hub_st, Some(main), far0, Some(main), ClosureStrategy::Batch);
    ch.push_closure(
        hub_st,
        Some(main),
        far135,
        Some(main),
        ClosureStrategy::Batch,
    );

    let st_wire = ch.stations_wire(&ch.raw_positions());
    // Every spoke without a parallel closure has 1 direct closure (to hub) +
    // (k - 1) unique transitive closure-chain entries (to the other k - 1
    // spokes via hub), with zero duplicates even though hub has parallel
    // closures to far0 and far135.
    for i in 0..k {
        let idx = (i + 1) * 2;
        let list = st_wire[idx].closures_with.as_ref().unwrap();
        let expected_direct = if i == 0 || i == 135 { 2 } else { 1 };
        let expected_total = expected_direct + (k - 1);
        assert_eq!(
            list.len(),
            expected_total,
            "spoke {i} should have {expected_total} closure entries"
        );
        // Every transitive chain entry (`via_station.is_some()`) is unique.
        let chain_entries: Vec<_> = list
            .iter()
            .filter(|r| r.via_station.is_some())
            .map(|r| (r.station_ref, r.via_station))
            .collect();
        let unique_chain: HashSet<_> = chain_entries.iter().copied().collect();
        assert_eq!(
            chain_entries.len(),
            k - 1,
            "spoke {i} must deduplicate parallel closure-chain entries"
        );
        assert_eq!(
            unique_chain.len(),
            k - 1,
            "spoke {i} has duplicate closure-chain entries"
        );
    }
}

fn p_line(p: &mut Project, shots: usize) -> LineId {
    let line = p
        .add_line(
            meta("Main"),
            StartAt::New,
            (0..shots)
                .map(|i| shot_len(90.0, 5.0, 10.0, &format!("pl-{i}")))
                .collect(),
        )
        .unwrap();
    let start = at(p, line, 0);
    p.placements.push(Placement {
        station: start,
        x: 0.0,
        y: 0.0,
    });
    line
}

/// `zero_datums_wire_with` binary-search gap lookup matches every GPS fix's
/// gap identically even with interleaved placement datums and fixes.
#[test]
fn zero_datums_wire_with_matches_every_fix_gap() {
    let mut p = project();
    let l1 = free_line(&mut p, [0.0, 0.0], run(90.0, 6, 10.0));
    let l2 = free_line(&mut p, [100.0, 0.0], run(90.0, 6, 10.0));
    p.placements.clear();
    // Placement on l1[0], fix on l1[3], placement on l2[0], fix on l1[6], fix on l2[5]
    p.push_datum(ZeroDatum {
        via: Some(l1),
        ..ZeroDatum::new(at(&p, l1, 0), gps(20.5, -87.25))
    });
    p.push_datum(ZeroDatum {
        via: Some(l1),
        ..ZeroDatum::new(at(&p, l1, 3), gps(20.5001, -87.2495))
    });
    p.push_datum(ZeroDatum {
        via: Some(l2),
        ..ZeroDatum::new(at(&p, l2, 0), gps(20.501, -87.25))
    });
    p.push_datum(ZeroDatum {
        via: Some(l1),
        ..ZeroDatum::new(at(&p, l1, 6), gps(20.5002, -87.2490))
    });
    p.push_datum(ZeroDatum {
        via: Some(l2),
        ..ZeroDatum::new(at(&p, l2, 5), gps(20.5012, -87.2492))
    });
    let raw = p.raw_positions();
    let gaps_by_idx: BTreeMap<_, _> = p.gps_fix_gaps_from(&raw).into_iter().collect();
    let wire = p.zero_datums_wire_with(&raw);
    assert_eq!(wire.len(), 5);
    for (idx, zd) in wire.iter().enumerate() {
        match zd.role {
            DatumRole::Placement => assert!(zd.gap.is_none()),
            DatumRole::GpsFix => assert_eq!(zd.gap, gaps_by_idx.get(&idx).copied()),
        }
    }
}

/// `SlotTexts` formatting with archived closures matches per-slot `Project`
/// formatting bit-for-bit across native, foreign, and loop-end slots.
#[test]
fn slot_texts_matches_project_per_slot_with_archived_closures() {
    let mut p = project();
    let main = p_line(&mut p, 12);
    let m2 = at(&p, main, 2);
    let m10 = at(&p, main, 10);
    let side = branch(&mut p, m2, run(0.0, 4, 10.0));
    let s4 = at(&p, side, 4);
    p.push_closure(s4, Some(side), m10, Some(main), ClosureStrategy::Batch);
    p.closures.last_mut().unwrap().archived = Some(ClosureEnd::A);

    let mut texts = SlotTexts::new(&p);
    for line in p.lines() {
        let count = line.shots.len() + 1;
        for idx in 0..count {
            let slot = StationRef::new(line.id, idx as u32);
            assert_eq!(texts.slot_name_text(slot), p.slot_name_text(slot));
            assert_eq!(texts.slot_text(slot), p.slot_text(slot));
            assert_eq!(texts.slot_part(slot, true), p.slot_part(slot, true));
            assert_eq!(texts.slot_part(slot, false), p.slot_part(slot, false));
            let sid = p.station_at(slot).unwrap();
            assert_eq!(
                texts.station_marked(sid, Some(line.id)),
                p.station_marked(sid, Some(line.id))
            );
        }
        for idx in 0..line.shots.len() {
            assert_eq!(texts.shot_text(line.id, idx), p.shot_text(line.id, idx));
            assert_eq!(texts.shot_marked(line.id, idx), p.shot_marked(line.id, idx));
        }
    }
}

/// Hostile newline-dense comments: `hidden_comments` matches the naive oracle
/// and stays linear even when surviving comments consist of many newlines and
/// changed comments span distinct prefix/suffix lengths.
#[test]
fn hidden_comments_handles_newline_dense_hostile_input() {
    let mut before = project();
    let line = p_line(&mut before, 40);
    let chain = before.line_stations(line).unwrap().to_vec();
    // 10 changed comments with lengths 1..=10 (some hidden, some matched as
    // prefix/suffix of a newline-dense surviving comment).
    for (idx, &sid) in chain.iter().enumerate().skip(1).take(10) {
        let text = if idx <= 3 {
            "\n".repeat(idx - 1) + "x"
        } else {
            "a".repeat(idx)
        };
        before.station_mut(sid).unwrap().comment = Some(text);
    }
    let mut after = before.clone();
    let keep = chain[0];
    // Surviving station with a newline-dense comment holding "aa" as prefix and "aaa" as suffix.
    after.station_mut(chain[20]).unwrap().comment = Some(format!(
        "{}\n{}\n{}",
        "a".repeat(4),
        "\n".repeat(32),
        "a".repeat(5)
    ));
    for (idx, &sid) in chain.iter().enumerate().skip(1).take(10) {
        let text = before.stations[&sid].comment.clone();
        after.stations.remove(&sid);
        after
            .station_mut(keep)
            .unwrap()
            .archived
            .push(ArchivedStation {
                id: sid,
                name: format!("H{idx}"),
                comment: text,
                external: None,
                into: None,
                lines: vec![line],
            });
    }
    assert_eq!(
        after.hidden_comments(&before),
        naive_hidden_comments(&after, &before)
    );
}

/// Machine-independent linear scaling guards using `assert_linear`: compares
/// `n` vs `4 * n` on the same machine so CI speed cancels out while quadratic
/// regressions fail reliably.
#[test]
fn closure_processing_passes_scale_linearly() {
    // 1. closure_alignment: C closures x C datum-held components.
    assert_linear(
        "closure_alignment",
        250,
        |n| {
            let mut p = project();
            let mut ends = Vec::with_capacity(n);
            for i in 0..n {
                let lid = p
                    .add_line(
                        meta(&format!("C{i}")),
                        StartAt::New,
                        vec![shot_len(90.0, 5.0, 10.0, &format!("la-{n}-{i}"))],
                    )
                    .unwrap();
                let line = p.line(lid).unwrap();
                let (s0, s1) = (line.start, line.shots[0].to);
                p.push_datum(ZeroDatum {
                    via: Some(lid),
                    ..ZeroDatum::new(s0, gps(20.5 + (i as f64) * 1e-4, -87.25))
                });
                ends.push((s0, s1, lid));
            }
            for i in 0..n {
                let j = (i + 1) % n;
                p.push_closure(
                    ends[i].1,
                    Some(ends[i].2),
                    ends[j].0,
                    Some(ends[j].2),
                    ClosureStrategy::Move,
                );
            }
            let raw = p.raw_positions();
            (p, raw, n)
        },
        |(p, raw, n)| {
            let t = Instant::now();
            let aligned = p.closure_alignment(raw);
            let elapsed = t.elapsed();
            assert_eq!(aligned.len(), *n);
            elapsed
        },
    );

    // 2. loop_closures_wire + closure_removal + SlotTexts with archived closures.
    assert_linear(
        "loop_closures_wire_and_slot_texts",
        120,
        |n| {
            let mut p = project();
            let main = p_line(&mut p, n * 2);
            let chain = p.line_stations(main).unwrap().to_vec();
            for k in 0..n {
                let anchor = chain[k * 2];
                let target = chain[(k * 2 + n) % (n * 2)];
                let b = p
                    .add_line(
                        meta(&format!("B{k}")),
                        StartAt::Station(anchor),
                        vec![
                            shot_len(0.0, 4.0, 10.0, &format!("lb-{n}-{k}-0")),
                            shot_len(0.0, 4.0, 10.0, &format!("lb-{n}-{k}-1")),
                        ],
                    )
                    .unwrap();
                let b_end = p.line(b).unwrap().shots.last().unwrap().to;
                p.push_closure(b_end, Some(b), target, Some(main), ClosureStrategy::Batch);
                p.closures.last_mut().unwrap().archived = Some(ClosureEnd::A);
            }
            let raw = p.raw_positions();
            let aligned = p.closure_alignment(&raw);
            let cid0 = p.closures[0].id;
            (p, raw, aligned, cid0, n)
        },
        |(p, raw, aligned, cid0, n)| {
            let t = Instant::now();
            let wire = p.loop_closures_wire(raw, aligned);
            let rem = p.closure_removal(*cid0).unwrap();
            let mut texts = SlotTexts::new(p);
            let mut formatted = 0usize;
            for c in &p.closures {
                if !texts.station_marked(c.b, c.b_via).is_empty() {
                    formatted += 1;
                }
            }
            let elapsed = t.elapsed();
            assert_eq!(wire.len(), *n);
            assert!(rem.archived.is_some());
            assert_eq!(formatted, *n);
            elapsed
        },
    );

    // 3. restore_archived_identities on n lacking nodes across 3n shots.
    assert_linear(
        "restore_archived_identities",
        80,
        |n| {
            let mut p = project();
            let rmain = p_line(&mut p, n * 3);
            let rchain = p.line_stations(rmain).unwrap().to_vec();
            for k in 0..n {
                p.push_closure(
                    rchain[k * 2],
                    Some(rmain),
                    rchain[k * 2 + 10],
                    Some(rmain),
                    ClosureStrategy::Batch,
                );
            }
            for (i, &sid) in rchain.iter().enumerate().take(n) {
                let rid = p.counters.next_station_id;
                p.counters.next_station_id += 1;
                p.station_mut(sid).unwrap().archived.push(ArchivedStation {
                    id: rid,
                    name: format!("R{i}"),
                    comment: None,
                    external: None,
                    into: None,
                    lines: vec![rmain],
                });
            }
            (p, n)
        },
        |(base, n)| {
            let mut p = base.clone();
            let t = Instant::now();
            let restored = p.restore_archived_identities();
            let elapsed = t.elapsed();
            assert_eq!(restored.len(), *n);
            elapsed
        },
    );

    // 4. hidden_comments with hostile newline-dense surviving comments.
    assert_linear(
        "hidden_comments_newline_dense",
        80,
        |n| {
            let mut before = project();
            let line = p_line(&mut before, n * 2 + 2);
            let chain = before.line_stations(line).unwrap().to_vec();
            for (idx, &sid) in chain.iter().enumerate().skip(1).take(n) {
                before.station_mut(sid).unwrap().comment =
                    Some(format!("{:04}-{}", idx, "x".repeat(idx % 32 + 1)));
            }
            let mut after = before.clone();
            let keep = chain[0];
            let dense = "\n".repeat(64);
            for k in 1..=n {
                let sid = chain[k];
                let text = before.stations[&sid].comment.clone();
                after.stations.remove(&sid);
                after
                    .station_mut(keep)
                    .unwrap()
                    .archived
                    .push(ArchivedStation {
                        id: sid,
                        name: format!("H{k}"),
                        comment: text,
                        external: None,
                        into: None,
                        lines: vec![line],
                    });
                after.station_mut(chain[n + k]).unwrap().comment = Some(dense.clone());
            }
            (before, after, n)
        },
        |(before, after, n)| {
            let t = Instant::now();
            let hidden = after.hidden_comments(before);
            let elapsed = t.elapsed();
            assert_eq!(hidden.len(), *n);
            elapsed
        },
    );
}
