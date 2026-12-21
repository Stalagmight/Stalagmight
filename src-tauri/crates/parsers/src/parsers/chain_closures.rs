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
/// When a line closes back onto a group it already visits at an earlier slot,
/// that same-line slot is targeted so closure attachment stays on that line.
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

    // Record the first slot on each line for every merge-group root so an
    // intra-line loop joined to a sibling line keeps its closure endpoints on
    // its own line (preserving detach ownership and partial-import survival).
    let mut line_slot_for_root: HashMap<(u32, Slot), Slot> = HashMap::new();
    for &(line_index, names, _) in &items {
        for (k, name) in names.iter().enumerate() {
            if name.is_empty() {
                continue;
            }
            let Ok(station_index) = u32::try_from(k) else {
                continue;
            };
            let slot = (line_index, station_index);
            let root = uf_find(&mut merge_uf, slot);
            line_slot_for_root.entry((line_index, root)).or_insert(slot);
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
            let merge_root = uf_find(&mut merge_uf, (line_index, station_index));
            match canonical.get(name.as_str()).copied() {
                None => {
                    canonical.insert(name.as_str(), merge_root);
                }
                Some(canon_root) => {
                    if uf_union_into(&mut closure_uf, merge_root, canon_root) {
                        let to_slot = line_slot_for_root
                            .get(&(merge_root.0, canon_root))
                            .copied()
                            .unwrap_or(canon_root);
                        closures.push(ImportClosure {
                            from_line_index: merge_root.0,
                            from_station_index: merge_root.1,
                            to_line_index: to_slot.0,
                            to_station_index: to_slot.1,
                        });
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
        // Pass line 1 ahead of line 0; canonical target must still be line 0's B.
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
        // Out-of-bounds target_station_index and non-existent target_line_index are ignored.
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
        // Neither invalid edge unified (0, 1) and (1, 0), so they remain distinct
        // and emit a closure using only in-bounds slots.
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

        // Cyclic mutual FromImporting edges terminate cleanly and unify the pair.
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
