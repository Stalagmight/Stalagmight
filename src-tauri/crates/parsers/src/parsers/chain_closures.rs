//! Shared loop-closure emission for chain-based survey importers (Compass, Walls).
//!
//! After a survey is split into head-to-tail chains and placed via a spanning tree
//! (`ImportPlacement::FromImporting`), every `FromImporting` edge binds the child
//! chain's `import_station` to the same `StationId` as the target chain's
//! `target_station_index` (transitively across multi-way junctions).
//!
//! Loop closures are emitted only between distinct station groups that share a
//! station name - including intra-line loops where one chain revisits an earlier
//! station on itself - and never between slots that placement already unified.

use std::collections::{HashMap, HashSet};

use crate::models::{ImportClosure, ImportPlacement};

type Slot = (u32, u32);

/// Find the root of `slot` in a union-find map with path compression.
/// Slots absent from the map are singleton roots and are not inserted.
fn uf_find(parent: &mut HashMap<Slot, Slot>, slot: Slot) -> Slot {
    let mut root = slot;
    while let Some(&p) = parent.get(&root) {
        if p == root {
            break;
        }
        root = p;
    }
    let mut cur = slot;
    while let Some(&p) = parent.get(&cur) {
        if p == root {
            break;
        }
        parent.insert(cur, root);
        cur = p;
    }
    root
}

/// Union `from` into `into` so `into`'s root becomes the group's root.
/// Returns `true` when the two slots were in distinct groups.
fn uf_union_into(parent: &mut HashMap<Slot, Slot>, from: Slot, into: Slot) -> bool {
    let r_from = uf_find(parent, from);
    let r_into = uf_find(parent, into);
    if r_from == r_into {
        return false;
    }
    parent.insert(r_from, r_into);
    true
}

/// Emit loop closures for shared stations not already unified by
/// `FromImporting` placements.
///
/// Each item in `chains` is `(line_index, station_names, placement)`.
/// Placement merges are unified transitively first; then each non-empty station
/// name emits one closure per distinct group beyond its first occurrence.
/// Same-line revisits keep both endpoints on that line, and cross-line closures
/// prefer non-spur lines (lines touching at least two shared stations) over
/// degree-1 spurs or tails when selecting a merge group's representative slot.
pub(crate) fn build_chain_closures<'a, I>(chains: I) -> Vec<ImportClosure>
where
    I: IntoIterator<Item = (u32, &'a [String], Option<&'a ImportPlacement>)>,
{
    let mut items: Vec<(u32, &'a [String], Option<&'a ImportPlacement>)> =
        chains.into_iter().collect();
    items.sort_by_key(|&(line_index, _, _)| line_index);

    let line_lengths: HashMap<u32, usize> = items
        .iter()
        .map(|&(line_index, names, _)| (line_index, names.len()))
        .collect();
    let slot_in_bounds = |(line_index, station_index): Slot| -> bool {
        line_lengths
            .get(&line_index)
            .is_some_and(|&len| (station_index as usize) < len)
    };

    // Count distinct occurrences per station name so we can identify shared
    // stations and tell cycle-bearing lines (>= 2 shared station names) apart
    // from degree-1 spurs/tails (<= 1 shared station name).
    let mut name_occ_count: HashMap<&'a str, usize> = HashMap::new();
    for &(_, names, _) in &items {
        for name in names {
            if !name.is_empty() {
                *name_occ_count.entry(name.as_str()).or_insert(0) += 1;
            }
        }
    }
    let mut line_shared_names: HashMap<u32, usize> = HashMap::with_capacity(items.len());
    for &(line_index, names, _) in &items {
        let mut unique_shared: HashSet<&'a str> = HashSet::new();
        for name in names {
            if !name.is_empty()
                && name_occ_count
                    .get(name.as_str())
                    .is_some_and(|&count| count > 1)
            {
                unique_shared.insert(name.as_str());
            }
        }
        line_shared_names.insert(line_index, unique_shared.len());
    }
    let is_non_spur = |line_index: u32| -> bool {
        line_shared_names
            .get(&line_index)
            .is_some_and(|&count| count >= 2)
    };

    // Phase 1: unify station slots joined by spanning-tree placement merges.
    let mut merge_uf: HashMap<Slot, Slot> = HashMap::new();
    for &(line_index, _, placement) in &items {
        if let Some(ImportPlacement::FromImporting {
            import_station,
            target_line_index,
            target_station_index,
        }) = placement
        {
            let child = (line_index, *import_station);
            let target = (*target_line_index, *target_station_index);
            if slot_in_bounds(child) && slot_in_bounds(target) {
                uf_union_into(&mut merge_uf, child, target);
            }
        }
    }

    // Pick a deterministic representative slot for each merge group (preferring a
    // non-spur line over a degree-1 spur/tail, breaking ties by lowest slot) and
    // index every line's slots per station name so intra-line closures stay on
    // their own line regardless of which slot on that line joined placement.
    let mut best_slot_for_root: HashMap<Slot, Slot> = HashMap::new();
    let mut slots_on_line: HashMap<(u32, &'a str), Vec<Slot>> = HashMap::new();
    for &(line_index, names, _) in &items {
        for (k, name) in names.iter().enumerate() {
            if name.is_empty()
                || !name_occ_count
                    .get(name.as_str())
                    .is_some_and(|&count| count > 1)
            {
                continue;
            }
            let Ok(station_index) = u32::try_from(k) else {
                continue;
            };
            let slot = (line_index, station_index);
            let root = uf_find(&mut merge_uf, slot);
            best_slot_for_root
                .entry(root)
                .and_modify(|best| {
                    let cand_rank = (!is_non_spur(slot.0), slot);
                    let best_rank = (!is_non_spur(best.0), *best);
                    if cand_rank < best_rank {
                        *best = slot;
                    }
                })
                .or_insert(slot);
            slots_on_line
                .entry((line_index, name.as_str()))
                .or_default()
                .push(slot);
        }
    }

    // Phase 2: track closure-unified groups starting from the placement merges,
    // and emit one closure per distinct group for each shared station name.
    let mut closure_uf = merge_uf.clone();
    let mut canonical: HashMap<&'a str, Slot> = HashMap::new();
    let mut closures: Vec<ImportClosure> = Vec::new();

    for &(line_index, names, _) in &items {
        for (k, name) in names.iter().enumerate() {
            if name.is_empty() {
                continue;
            }
            let Ok(station_index) = u32::try_from(k) else {
                continue;
            };
            let slot = (line_index, station_index);
            let merge_root = uf_find(&mut merge_uf, slot);
            match canonical.get(name.as_str()).copied() {
                None => {
                    canonical.insert(name.as_str(), merge_root);
                }
                Some(canon_root) => {
                    let r_slot = uf_find(&mut closure_uf, merge_root);
                    let r_canon = uf_find(&mut closure_uf, canon_root);
                    if r_slot != r_canon {
                        let same_line_target = slots_on_line
                            .get(&(line_index, name.as_str()))
                            .and_then(|list| {
                                list.iter().copied().find(|&other| {
                                    other != slot && uf_find(&mut closure_uf, other) == r_canon
                                })
                            });
                        let (from_slot, to_slot) = match same_line_target {
                            Some(other) => (slot, other),
                            None => (
                                best_slot_for_root
                                    .get(&merge_root)
                                    .copied()
                                    .unwrap_or(merge_root),
                                best_slot_for_root
                                    .get(&canon_root)
                                    .copied()
                                    .unwrap_or(canon_root),
                            ),
                        };
                        closures.push(ImportClosure {
                            from_line_index: from_slot.0,
                            from_station_index: from_slot.1,
                            to_line_index: to_slot.0,
                            to_station_index: to_slot.1,
                        });
                        closure_uf.insert(r_slot, r_canon);
                    }
                }
            }
        }
    }

    closures
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn intra_line_loop_emits_single_closure() {
        let l0 = names(&["A1", "A2", "A3", "A1"]);
        let p0 = ImportPlacement::Origin;
        let closures = build_chain_closures([(0, l0.as_slice(), Some(&p0))]);
        assert_eq!(closures.len(), 1);
        assert_eq!(
            (
                closures[0].from_line_index,
                closures[0].from_station_index,
                closures[0].to_line_index,
                closures[0].to_station_index,
            ),
            (0, 3, 0, 0)
        );
    }

    #[test]
    fn open_chain_emits_zero_closures() {
        let l0 = names(&["A1", "A2", "A3"]);
        let p0 = ImportPlacement::Origin;
        let closures = build_chain_closures([(0, l0.as_slice(), Some(&p0))]);
        assert!(closures.is_empty());
    }

    #[test]
    fn reversed_placement_junction_emits_zero_closures() {
        let left = names(&["A", "B"]);
        let right = names(&["B", "C"]);
        let p_left = ImportPlacement::FromImporting {
            import_station: 1,
            target_line_index: 1,
            target_station_index: 0,
        };
        let p_right = ImportPlacement::Origin;
        let closures = build_chain_closures([
            (0, left.as_slice(), Some(&p_left)),
            (1, right.as_slice(), Some(&p_right)),
        ]);
        assert!(closures.is_empty(), "expected 0 closures, got {closures:?}");
    }

    #[test]
    fn three_way_junction_emits_zero_closures_for_transitive_merges() {
        let l0 = names(&["A", "B"]);
        let l1 = names(&["B", "C"]);
        let l2 = names(&["B", "D"]);
        let p0 = ImportPlacement::FromImporting {
            import_station: 1,
            target_line_index: 2,
            target_station_index: 0,
        };
        let p1 = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 0,
            target_station_index: 1,
        };
        let p2 = ImportPlacement::Origin;
        let closures = build_chain_closures([
            (0, l0.as_slice(), Some(&p0)),
            (1, l1.as_slice(), Some(&p1)),
            (2, l2.as_slice(), Some(&p2)),
        ]);
        assert!(closures.is_empty(), "expected 0 closures, got {closures:?}");
    }

    #[test]
    fn merged_pair_closing_to_third_line_emits_only_one_closure() {
        let l0 = names(&["A", "B", "C"]);
        let l1 = names(&["A", "D", "B"]);
        let l2 = names(&["B", "E"]);
        let p0 = ImportPlacement::Origin;
        let p1 = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 0,
            target_station_index: 0,
        };
        let p2 = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 1,
            target_station_index: 2,
        };
        let closures = build_chain_closures([
            (0, l0.as_slice(), Some(&p0)),
            (1, l1.as_slice(), Some(&p1)),
            (2, l2.as_slice(), Some(&p2)),
        ]);
        assert_eq!(closures.len(), 1, "expected 1 closure, got {closures:?}");
        assert_eq!(
            (
                closures[0].from_line_index,
                closures[0].from_station_index,
                closures[0].to_line_index,
                closures[0].to_station_index,
            ),
            (1, 2, 0, 1)
        );
    }

    #[test]
    fn figure_eight_on_single_line_emits_two_closures() {
        let l0 = names(&["A", "B", "A", "C", "A"]);
        let p0 = ImportPlacement::Origin;
        let closures = build_chain_closures([(0, l0.as_slice(), Some(&p0))]);
        assert_eq!(closures.len(), 2, "expected 2 closures, got {closures:?}");
        assert_eq!(
            (
                closures[0].from_line_index,
                closures[0].from_station_index,
                closures[0].to_line_index,
                closures[0].to_station_index,
            ),
            (0, 2, 0, 0)
        );
        assert_eq!(
            (
                closures[1].from_line_index,
                closures[1].from_station_index,
                closures[1].to_line_index,
                closures[1].to_station_index,
            ),
            (0, 4, 0, 0)
        );
    }

    #[test]
    fn intra_line_loop_attached_to_anchored_line_targets_same_line_slot() {
        let loop_names = names(&["B", "X", "Y", "B"]);
        let right_names = names(&["B", "C"]);
        let p_loop = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 1,
            target_station_index: 0,
        };
        let p_right = ImportPlacement::Origin;
        let closures = build_chain_closures([
            (0, loop_names.as_slice(), Some(&p_loop)),
            (1, right_names.as_slice(), Some(&p_right)),
        ]);
        assert_eq!(closures.len(), 1, "expected 1 closure, got {closures:?}");
        assert_eq!(
            (
                closures[0].from_line_index,
                closures[0].from_station_index,
                closures[0].to_line_index,
                closures[0].to_station_index,
            ),
            (0, 3, 0, 0)
        );

        let p_loop_rev = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 0,
            target_station_index: 0,
        };
        let closures_rev = build_chain_closures([
            (0, right_names.as_slice(), Some(&p_right)),
            (1, loop_names.as_slice(), Some(&p_loop_rev)),
        ]);
        assert_eq!(closures_rev.len(), 1, "got {closures_rev:?}");
        assert_eq!(
            (
                closures_rev[0].from_line_index,
                closures_rev[0].from_station_index,
                closures_rev[0].to_line_index,
                closures_rev[0].to_station_index,
            ),
            (1, 3, 1, 0)
        );

        // Closing slot itself unified by FromImporting (both line orders):
        // closure still keeps both endpoints on the loop line.
        let p_closing = ImportPlacement::FromImporting {
            import_station: 3,
            target_line_index: 1,
            target_station_index: 0,
        };
        let closures_closing = build_chain_closures([
            (0, loop_names.as_slice(), Some(&p_closing)),
            (1, right_names.as_slice(), Some(&p_right)),
        ]);
        assert_eq!(closures_closing.len(), 1, "got {closures_closing:?}");
        assert_eq!(
            (
                closures_closing[0].from_line_index,
                closures_closing[0].from_station_index,
                closures_closing[0].to_line_index,
                closures_closing[0].to_station_index,
            ),
            (0, 3, 0, 0)
        );

        let p_closing_rev = ImportPlacement::FromImporting {
            import_station: 3,
            target_line_index: 0,
            target_station_index: 0,
        };
        let closures_closing_rev = build_chain_closures([
            (0, right_names.as_slice(), Some(&p_right)),
            (1, loop_names.as_slice(), Some(&p_closing_rev)),
        ]);
        assert_eq!(
            closures_closing_rev.len(),
            1,
            "got {closures_closing_rev:?}"
        );
        assert_eq!(
            (
                closures_closing_rev[0].from_line_index,
                closures_closing_rev[0].from_station_index,
                closures_closing_rev[0].to_line_index,
                closures_closing_rev[0].to_station_index,
            ),
            (1, 0, 1, 3)
        );
    }

    #[test]
    fn intra_line_loop_on_station_already_closed_to_earlier_line_stays_same_line() {
        let l0 = names(&["A", "B"]);
        let l1 = names(&["A", "B", "X", "Y", "B"]);
        let p0 = ImportPlacement::Origin;
        let p1 = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 0,
            target_station_index: 0,
        };
        let closures_2 =
            build_chain_closures([(0, l0.as_slice(), Some(&p0)), (1, l1.as_slice(), Some(&p1))]);
        assert_eq!(closures_2.len(), 2, "got {closures_2:?}");
        assert_eq!(
            (
                closures_2[0].from_line_index,
                closures_2[0].from_station_index,
                closures_2[0].to_line_index,
                closures_2[0].to_station_index,
            ),
            (1, 1, 0, 1)
        );
        assert_eq!(
            (
                closures_2[1].from_line_index,
                closures_2[1].from_station_index,
                closures_2[1].to_line_index,
                closures_2[1].to_station_index,
            ),
            (1, 4, 1, 1)
        );

        let m0 = names(&["A", "B"]);
        let m1 = names(&["A", "C", "B"]);
        let m2 = names(&["B", "D", "E", "B"]);
        let pm0 = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 1,
            target_station_index: 0,
        };
        let pm1 = ImportPlacement::Origin;
        let pm2 = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 1,
            target_station_index: 2,
        };
        let closures_3 = build_chain_closures([
            (0, m0.as_slice(), Some(&pm0)),
            (1, m1.as_slice(), Some(&pm1)),
            (2, m2.as_slice(), Some(&pm2)),
        ]);
        assert_eq!(closures_3.len(), 2, "got {closures_3:?}");
        assert_eq!(
            (
                closures_3[0].from_line_index,
                closures_3[0].from_station_index,
                closures_3[0].to_line_index,
                closures_3[0].to_station_index,
            ),
            (1, 2, 0, 1)
        );
        assert_eq!(
            (
                closures_3[1].from_line_index,
                closures_3[1].from_station_index,
                closures_3[1].to_line_index,
                closures_3[1].to_station_index,
            ),
            (2, 3, 2, 0)
        );
    }

    #[test]
    fn cross_line_loop_prefers_loop_lines_over_spurs_and_tails_symmetrically() {
        // Tail as anchored root (line 2), Left joins Tail at B.
        let left = names(&["A", "B"]);
        let right = names(&["A", "C", "B"]);
        let tail = names(&["B", "D"]);
        let p_left = ImportPlacement::FromImporting {
            import_station: 1,
            target_line_index: 2,
            target_station_index: 0,
        };
        let p_right = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 0,
            target_station_index: 0,
        };
        let p_tail = ImportPlacement::Origin;
        let closures = build_chain_closures([
            (0, left.as_slice(), Some(&p_left)),
            (1, right.as_slice(), Some(&p_right)),
            (2, tail.as_slice(), Some(&p_tail)),
        ]);
        assert_eq!(closures.len(), 1, "got {closures:?}");
        assert_eq!(
            (
                closures[0].from_line_index,
                closures[0].from_station_index,
                closures[0].to_line_index,
                closures[0].to_station_index,
            ),
            (1, 2, 0, 1)
        );

        // Mirrored: Right joins Tail at B (from_slot side), Left joins Right at A.
        let p_left_m = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 1,
            target_station_index: 0,
        };
        let p_right_m = ImportPlacement::FromImporting {
            import_station: 2,
            target_line_index: 2,
            target_station_index: 0,
        };
        let closures_m = build_chain_closures([
            (0, left.as_slice(), Some(&p_left_m)),
            (1, right.as_slice(), Some(&p_right_m)),
            (2, tail.as_slice(), Some(&p_tail)),
        ]);
        assert_eq!(closures_m.len(), 1, "got {closures_m:?}");
        assert_eq!(
            (
                closures_m[0].from_line_index,
                closures_m[0].from_station_index,
                closures_m[0].to_line_index,
                closures_m[0].to_station_index,
            ),
            (1, 2, 0, 1)
        );

        // Spur-first: Spur (0): B->X joins Right (2) at B; Left (1): A->B joins Right at A;
        // Right (2): A->F->B is root. Must emit Left (1, 1) -> Right (2, 2), not Spur (0, 0).
        let spur = names(&["B", "X"]);
        let right_root = names(&["A", "F", "B"]);
        let p_spur = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 2,
            target_station_index: 2,
        };
        let p_left_s = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 2,
            target_station_index: 0,
        };
        let p_right_root = ImportPlacement::Origin;
        let closures_s = build_chain_closures([
            (0, spur.as_slice(), Some(&p_spur)),
            (1, left.as_slice(), Some(&p_left_s)),
            (2, right_root.as_slice(), Some(&p_right_root)),
        ]);
        assert_eq!(closures_s.len(), 1, "got {closures_s:?}");
        assert_eq!(
            (
                closures_s[0].from_line_index,
                closures_s[0].from_station_index,
                closures_s[0].to_line_index,
                closures_s[0].to_station_index,
            ),
            (1, 1, 2, 2)
        );
    }

    #[test]
    fn unsorted_line_indices_produce_deterministic_canonical_closures() {
        let l0 = names(&["A", "B"]);
        let l1 = names(&["A", "C", "B"]);
        let p0 = ImportPlacement::Origin;
        let p1 = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 0,
            target_station_index: 0,
        };
        let closures =
            build_chain_closures([(1, l1.as_slice(), Some(&p1)), (0, l0.as_slice(), Some(&p0))]);
        assert_eq!(closures.len(), 1, "expected 1 closure, got {closures:?}");
        assert_eq!(
            (
                closures[0].from_line_index,
                closures[0].from_station_index,
                closures[0].to_line_index,
                closures[0].to_station_index,
            ),
            (1, 2, 0, 1)
        );
    }

    #[test]
    fn empty_station_names_are_ignored() {
        let l0 = names(&["", "A", ""]);
        let l1 = names(&["", "B"]);
        let p0 = ImportPlacement::Origin;
        let p1 = ImportPlacement::Origin;
        let closures =
            build_chain_closures([(0, l0.as_slice(), Some(&p0)), (1, l1.as_slice(), Some(&p1))]);
        assert!(
            closures.is_empty(),
            "empty station names must not emit closures, got {closures:?}"
        );
    }

    #[test]
    fn out_of_bounds_and_cyclic_placements_do_not_panic_or_loop() {
        let l0 = names(&["A", "B"]);
        let l1 = names(&["B", "C"]);
        let p_oob_station = ImportPlacement::FromImporting {
            import_station: 1,
            target_line_index: 1,
            target_station_index: 99,
        };
        let p_oob_line = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 42,
            target_station_index: 0,
        };
        let closures_oob = build_chain_closures([
            (0, l0.as_slice(), Some(&p_oob_station)),
            (1, l1.as_slice(), Some(&p_oob_line)),
        ]);
        assert_eq!(closures_oob.len(), 1);
        assert_eq!(
            (
                closures_oob[0].from_line_index,
                closures_oob[0].from_station_index,
                closures_oob[0].to_line_index,
                closures_oob[0].to_station_index,
            ),
            (1, 0, 0, 1)
        );

        let p_cyc_0 = ImportPlacement::FromImporting {
            import_station: 1,
            target_line_index: 1,
            target_station_index: 0,
        };
        let p_cyc_1 = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 0,
            target_station_index: 1,
        };
        let closures_cyc = build_chain_closures([
            (0, l0.as_slice(), Some(&p_cyc_0)),
            (1, l1.as_slice(), Some(&p_cyc_1)),
        ]);
        assert!(
            closures_cyc.is_empty(),
            "mutually unified slots must not loop or emit closures, got {closures_cyc:?}"
        );
    }
}
