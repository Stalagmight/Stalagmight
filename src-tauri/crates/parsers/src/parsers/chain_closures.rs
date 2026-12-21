//! Shared loop-closure emission for chain-based survey importers (Compass, Walls).
//!
//! After a survey is split into head-to-tail chains and placed via a spanning tree
//! (`ImportPlacement::FromImporting`), every `FromImporting` edge binds the child
//! chain's `import_station` to the exact same `StationId` as the target chain's
//! `target_station_index` (transitively across multi-way junctions).
//!
//! Loop closures are needed only between distinct station groups that share a
//! station name - including intra-line loops where one continuous chain revisits
//! an earlier station on itself (#839 I1) - and never between station slots that
//! placement has already unified (#839 I2).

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

/// Emit loop closures for all shared stations not already unified by
/// `FromImporting` placements.
///
/// Each item in `chains` is `(line_index, station_names, placement)`.
///
/// 1. Every in-bounds `FromImporting` edge unifies `(line_index, import_station)`
///    into `(target_line_index, target_station_index)`. Because each chain has at
///    most one placement, the root of each merge group is the exact slot that
///    mints the `StationId` at import time.
/// 2. Iterating chains in ascending `(line_index, station_index)` order, each
///    non-empty station name's first merge-group root becomes its canonical root;
///    every subsequent occurrence whose merge-group root is not yet unified with
///    that canonical root emits one `ImportClosure` from its merge-group root to
///    the canonical root and unifies the two groups.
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
    let mut closure_uf: HashMap<Slot, Slot> = merge_uf.clone();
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
                        closures.push(ImportClosure {
                            from_line_index: merge_root.0,
                            from_station_index: merge_root.1,
                            to_line_index: canon_root.0,
                            to_station_index: canon_root.1,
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
        // Left (0): A -> B placed onto Right (1): B -> C (anchored at C).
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
        // L2 is root; L0 joins L2 at B; L1 joins L0 at B.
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
        // L0: A -> B -> C (root)
        // L1: A -> D -> B (joins L0 at A)
        // L2: B -> E (joins L1 at B)
        // L1/2 and L2/0 share one StationId; only ONE closure to L0/1 is needed.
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
    fn intra_line_loop_attached_to_anchored_line_targets_merge_root() {
        // L0: B -> X -> Y -> B (joins L1 at slot 0 -> (1, 0))
        // L1: B -> C (anchored root)
        // L0/0 and L1/0 are unified into root (1, 0); L0/3 closes to (1, 0).
        let l0 = names(&["B", "X", "Y", "B"]);
        let l1 = names(&["B", "C"]);
        let p0 = ImportPlacement::FromImporting {
            import_station: 0,
            target_line_index: 1,
            target_station_index: 0,
        };
        let p1 = ImportPlacement::Origin;
        let closures = build_chain_closures([
            (0, l0.as_slice(), Some(&p0)),
            (1, l1.as_slice(), Some(&p1)),
        ]);
        assert_eq!(closures.len(), 1, "expected 1 closure, got {closures:?}");
        assert_eq!(
            (
                closures[0].from_line_index,
                closures[0].from_station_index,
                closures[0].to_line_index,
                closures[0].to_station_index,
            ),
            (0, 3, 1, 0)
        );
    }
}
