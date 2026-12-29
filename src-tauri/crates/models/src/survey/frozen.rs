//! Frozen shots (plan 3.8): a shot is frozen when both its ends reach a
//! placement datum's station without it, over shots and aligned closures
//! (snaps and ties). Editing it would have to move a datum-anchored rigid
//! loop, so geometry edits refuse it. GPS fixes freeze nothing.
//!
//! Ported from `models/src/project/distance.rs` (`compute_frozen_shots`,
//! Tarjan's bridges in `O(V + E)`) on stations: a junction is one node, so
//! today's zero-cost merge edges are gone (contracting an edge changes no
//! other edge's bridge status). A non-bridge shot in a component with a
//! placement datum is frozen; a bridge shot is frozen when both of its sides
//! hold one. The output is positional (`{line_id, shot_index}`), lines in
//! list order, for the wire.

use crate::FrozenShotRef;

use super::{LineId, Project};

impl Project {
    /// Every frozen shot, lines in list order, shots in chain order, for the
    /// alignment `aligned` (parallel to `closures`).
    pub fn frozen_shots(&self, aligned: &[bool]) -> Vec<FrozenShotRef> {
        let topology = self.topology();
        let n = topology.stations().len();
        if self.datums.is_empty() || n == 0 {
            return Vec::new();
        }
        // Fast-exit when no closure is aligned: each topology component has at
        // most one placement datum, so a shot can only be frozen if it lies on
        // a shot cycle (invalid model). An undirected multigraph with `V`
        // vertices, `E` edges and `C` connected components is a forest iff
        // `E == V - C`; in that case every shot is a bridge with at most one
        // placement datum in its component, so nothing can be frozen.
        let any_aligned = self
            .closures
            .iter()
            .zip(aligned)
            .any(|(_, &is_aligned)| is_aligned);
        if !any_aligned {
            let shot_count: usize = self.lines().iter().map(|line| line.shots.len()).sum();
            if shot_count == n.saturating_sub(topology.components().len()) {
                return Vec::new();
            }
        }
        let mut is_datum = vec![false; n];
        let mut any = false;
        for d in self.placement_datums().into_iter().flatten() {
            if let Some(i) = topology.dense(self.datums[d].station) {
                is_datum[i] = true;
                any = true;
            }
        }
        if !any {
            return Vec::new();
        }

        // Edges: shots (lines in list order) then aligned closures; each edge
        // has an id so the tree edge to a parent is skipped once (multigraph).
        let mut adj: Vec<Vec<(usize, usize)>> = vec![Vec::new(); n];
        let mut shot_edges: Vec<(LineId, usize, usize, usize)> = Vec::new();
        let mut edge_count = 0;
        for (position, line) in self.lines().iter().enumerate() {
            let Some(chain) = topology.chain_at(position) else {
                continue;
            };
            for index in 0..line.shots.len() {
                let (Some(a), Some(b)) = (
                    chain.get(index).and_then(|&s| topology.dense(s)),
                    chain.get(index + 1).and_then(|&s| topology.dense(s)),
                ) else {
                    continue;
                };
                adj[a].push((b, edge_count));
                adj[b].push((a, edge_count));
                shot_edges.push((line.id, index, a, b));
                edge_count += 1;
            }
        }
        for (closure, &is_aligned) in self.closures.iter().zip(aligned) {
            if !is_aligned {
                continue;
            }
            if let (Some(a), Some(b)) = (topology.dense(closure.a), topology.dense(closure.b)) {
                adj[a].push((b, edge_count));
                adj[b].push((a, edge_count));
                edge_count += 1;
            }
        }

        // Iterative Tarjan: discovery time, low link, datums per DFS subtree.
        let mut disc = vec![0u32; n];
        let mut low = vec![0u32; n];
        let mut visited = vec![false; n];
        let mut subtree = vec![0u32; n];
        let mut parent = vec![usize::MAX; n];
        let mut parent_edge = vec![usize::MAX; n];
        let mut bridge_to = vec![false; n];
        let mut root_of = vec![usize::MAX; n];
        let mut total = vec![0u32; n];
        let mut timer: u32 = 1;
        for start in 0..n {
            if visited[start] {
                continue;
            }
            visited[start] = true;
            disc[start] = timer;
            low[start] = timer;
            timer += 1;
            subtree[start] = u32::from(is_datum[start]);
            root_of[start] = start;
            let mut stack: Vec<(usize, usize)> = vec![(start, 0)];
            while let Some(&mut (u, ref mut next)) = stack.last_mut() {
                if *next < adj[u].len() {
                    let (w, edge) = adj[u][*next];
                    *next += 1;
                    if !visited[w] {
                        visited[w] = true;
                        disc[w] = timer;
                        low[w] = timer;
                        timer += 1;
                        subtree[w] = u32::from(is_datum[w]);
                        parent[w] = u;
                        parent_edge[w] = edge;
                        root_of[w] = start;
                        stack.push((w, 0));
                    } else if edge != parent_edge[u] {
                        low[u] = low[u].min(disc[w]);
                    }
                } else {
                    stack.pop();
                    if let Some(&(p, _)) = stack.last() {
                        low[p] = low[p].min(low[u]);
                        subtree[p] += subtree[u];
                        if low[u] > disc[p] {
                            bridge_to[u] = true;
                        }
                    }
                }
            }
            total[start] = subtree[start];
        }

        let mut frozen = Vec::new();
        for (line_id, index, a, b) in shot_edges {
            let all = total[root_of[a]];
            if all == 0 {
                continue;
            }
            let child = if parent[b] == a && bridge_to[b] {
                Some(b)
            } else if parent[a] == b && bridge_to[a] {
                Some(a)
            } else {
                None
            };
            let is_frozen = match child {
                Some(c) => subtree[c] > 0 && all - subtree[c] > 0,
                None => true,
            };
            if is_frozen {
                frozen.push(FrozenShotRef {
                    line_id,
                    shot_index: u32::try_from(index).unwrap_or(u32::MAX),
                });
            }
        }
        frozen
    }

    /// Whether shot `index` of line `line` is frozen (see [`Self::frozen_shots`]).
    pub fn is_shot_frozen(&self, line: LineId, index: usize) -> bool {
        let aligned = self.closure_alignment(&self.raw_positions());
        let index = u32::try_from(index).unwrap_or(u32::MAX);
        self.frozen_shots(&aligned)
            .iter()
            .any(|f| f.line_id == line && f.shot_index == index)
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used, reason = "test module: known-valid literals")]
mod tests {
    use super::*;
    use crate::survey::{ClosureStrategy, LineMeta, StartAt, ZeroDatum};
    use crate::{GpsCoordinates, ShotData};

    fn shot(len: f64, az: f64) -> ShotData {
        ShotData {
            azimuth_in: az,
            azimuth_out: az,
            length: len,
            depth_in: 10.0,
            depth_out: 10.0,
            ..ShotData::default()
        }
    }

    #[test]
    fn fast_exit_skips_forest_without_aligned_closures_and_preserves_cyclic_invalid_models() {
        let mut project = Project::new("frozen-fast-exit", None);
        let gps = GpsCoordinates::new(20.0, -87.0, 0.0).unwrap();
        let line_id = project
            .add_line(
                LineMeta {
                    name: Some("Main".into()),
                    ..LineMeta::default()
                },
                StartAt::New,
                vec![shot(10.0, 0.0), shot(10.0, 90.0), shot(10.0, 180.0)],
            )
            .unwrap();
        let chain = project.topology().chain(line_id).unwrap().to_vec();
        project.push_datum(ZeroDatum {
            via: Some(line_id),
            ..ZeroDatum::new(chain[0], gps)
        });
        // Batch closure is not aligned (`aligned = [false]`), so forest fast-exit fires.
        project.push_closure(
            chain[0],
            Some(line_id),
            chain[3],
            Some(line_id),
            ClosureStrategy::Batch,
        );
        let raw = project.raw_positions();
        let aligned = project.closure_alignment(&raw);
        assert_eq!(aligned, vec![false]);
        assert!(project.frozen_shots(&aligned).is_empty());

        // Switching to Tie aligns the closure -> loop shots become frozen.
        project.closures[0].strategy = ClosureStrategy::Tie;
        let aligned_tie = project.closure_alignment(&project.raw_positions());
        assert_eq!(aligned_tie, vec![true]);
        assert_eq!(project.frozen_shots(&aligned_tie).len(), 3);

        // Invalid cyclic shot graph with no aligned closures must NOT falsely fast-exit.
        project.closures.clear();
        project.lines_mut()[0].shots[2].to = chain[0];
        let frozen_cycle = project.frozen_shots(&[]);
        assert_eq!(frozen_cycle.len(), 3);
    }

    #[test]
    fn multi_datum_single_tree_freezes_nothing_and_aligned_closure_between_anchored_components_freezes_bridges(
    ) {
        let mut project = Project::new("frozen-multi-datum", None);
        let gps_a = GpsCoordinates::new(20.0, -87.0, 0.0).unwrap();
        let gps_b = GpsCoordinates::new(20.001, -87.0, 0.0).unwrap();

        // Component 1: a0 --(0)--> a1 --(1)--> a2 with two datums on one tree.
        // Only the first datum is the component's placement datum; the second
        // is a GPS fix and freezes nothing.
        let line_a = project
            .add_line(
                LineMeta {
                    name: Some("A".into()),
                    ..LineMeta::default()
                },
                StartAt::New,
                vec![shot(10.0, 0.0), shot(10.0, 0.0)],
            )
            .unwrap();
        let chain_a = project.topology().chain(line_a).unwrap().to_vec();
        project.push_datum(ZeroDatum {
            via: Some(line_a),
            ..ZeroDatum::new(chain_a[0], gps_a)
        });
        project.push_datum(ZeroDatum {
            via: Some(line_a),
            ..ZeroDatum::new(chain_a[2], gps_b)
        });
        assert_eq!(project.placement_datums(), vec![Some(0)]);
        assert!(project.frozen_shots(&[]).is_empty());

        // Component 2: b0 --(0)--> b1 --(1)--> b2 with its own placement datum at b2.
        let line_b = project
            .add_line(
                LineMeta {
                    name: Some("B".into()),
                    ..LineMeta::default()
                },
                StartAt::New,
                vec![shot(10.0, 0.0), shot(10.0, 0.0)],
            )
            .unwrap();
        let chain_b = project.topology().chain(line_b).unwrap().to_vec();
        project.push_datum(ZeroDatum {
            via: Some(line_b),
            ..ZeroDatum::new(chain_b[2], gps_b)
        });

        // Without an aligned closure joining the two anchored components,
        // every shot remains unfrozen.
        assert!(project.frozen_shots(&[]).is_empty());

        // Joining a1 and b1 with an aligned Tie freezes the bridge path
        // between the two placement datums (a0->a1 and b1->b2), while leaving
        // dangling branches (a1->a2 and b0->b1) unfrozen.
        project.push_closure(
            chain_a[1],
            Some(line_a),
            chain_b[1],
            Some(line_b),
            ClosureStrategy::Tie,
        );
        let aligned = project.closure_alignment(&project.raw_positions());
        assert_eq!(aligned, vec![true]);
        let frozen: Vec<(LineId, u32)> = project
            .frozen_shots(&aligned)
            .into_iter()
            .map(|f| (f.line_id, f.shot_index))
            .collect();
        assert_eq!(frozen, vec![(line_a, 0), (line_b, 1)]);
    }
}
