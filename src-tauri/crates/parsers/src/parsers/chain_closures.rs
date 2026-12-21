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

use std::collections::HashMap;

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
/// Same-line revisits target that line's earlier slot so closure ownership
/// stays on the loop line across detach and partial-import refusal.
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

    // Phase 1: unify station slots joined by spanning-tree placement merges.
    // Direct every child slot into its target slot so each merge group's root
    // is the StationId-minting root slot.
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

    // Phase 2: track closure-unified groups starting from the placement merges,
    // and emit one closure per distinct group for each shared station name.
    // Each station name remembers its earliest actual slot alongside its merge
    // root (so cross-line closures attach to that line rather than an anchored
    // sibling tail), and each (line_index, name) remembers its earliest slot on
    // that line (so same-line loops stay self-contained on their own line).
    let mut closure_uf = merge_uf.clone();
    let mut canonical: HashMap<&'a str, (Slot, Slot)> = HashMap::new();
    let mut first_on_line: HashMap<(u32, &'a str), Slot> = HashMap::new();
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
                    canonical.insert(name.as_str(), (slot, merge_root));
                }
                Some((canon_slot, canon_root)) => {
                    let r_slot = uf_find(&mut closure_uf, merge_root);
                    let r_canon = uf_find(&mut closure_uf, canon_root);
                    if r_slot != r_canon {
                        let same_line_target = first_on_line
                            .get(&(line_index, name.as_str()))
                            .copied()
                            .filter(|&prev| uf_find(&mut closure_uf, prev) == r_canon);
                        let (from_slot, to_slot) = match same_line_target {
                            Some(prev) => (slot, prev),
                            None => (merge_root, canon_slot),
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
            first_on_line
                .entry((line_index, name.as_str()))
                .or_insert(slot);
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
        // Loop as line 0 joining anchored Right (line 1) at B: closure stays on line 0.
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

        // Reversed line indices: Right is line 0, Loop is line 1 joining (0, 0).
        // Closure must still stay on line 1 ((1, 3) -> (1, 0)).
        let p_loop_rev = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 0,
            target_station_index: 0,
        };
        let closures_rev = build_chain_closures([
            (0, right_names.as_slice(), Some(&p_right)),
            (1, loop_names.as_slice(), Some(&p_loop_rev)),
        ]);
        assert_eq!(
            closures_rev.len(),
            1,
            "expected 1 closure, got {closures_rev:?}"
        );
        assert_eq!(
            (
                closures_rev[0].from_line_index,
                closures_rev[0].from_station_index,
                closures_rev[0].to_line_index,
                closures_rev[0].to_station_index,
            ),
            (1, 3, 1, 0)
        );

        // Closing slot itself unified by FromImporting: closure still stays on line 0.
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
    }

    #[test]
    fn intra_line_loop_on_station_already_closed_to_earlier_line_stays_same_line() {
        // 2-line: L0 = [A, B], L1 = [A, B, X, Y, B] joined at A.
        // L1/1 closes cross-line to L0/1, then L1/4 closes intra-line to L1/1.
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

        // 3-line: L0 = [A, B] joins L1 at A; L1 = [A, C, B] root; L2 = [B, D, E, B] joins L1 at B.
        // L1/2 closes to L0/1; L2/0 shares L1/2's StationId; L2/3 closes intra-line to L2/0.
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
    fn cross_line_loop_at_anchored_tail_targets_loop_line_not_tail() {
        // Left (0): A->B joins Tail (2) at B; Right (1): A->C->B joins Left at A;
        // Tail (2): B->D is the anchored root.
        // Right's loop closure must target Left (0, 1), not Tail (2, 0).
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
