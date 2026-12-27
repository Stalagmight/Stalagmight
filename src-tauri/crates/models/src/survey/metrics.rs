//! Closure metrics (plan 3.6), recomputed from raw positions every time.
//!
//! - `misclosure_distance`, `horizontal_misclosure`, `vertical_misclosure`:
//!   between the two ends' raw positions, each end's depth read on its `via`
//!   line (slot z, so a legacy hand-move z counts as today); the formulas are
//!   today's `Coordinates::distance_to` / `horizontal_distance_to`.
//! - `path_length`: the shortest path along SHOTS between the two stations
//!   (junctions are free, as one station; closures are not traversable). The
//!   shot graph is a forest (invariant 5), so that path is the unique tree
//!   path; it is summed from `a` to `b` with each shot weighing
//!   `length.max(0.0)` as today. Declared change: today's creation-time value
//!   also crossed merges and every existing closure at zero cost.
//! - `error_percentage`: `misclosure / path_length * 100`, `0` without a path.
//!   Two ends in different components (two datum-held pieces) have no path:
//!   `path_length` and `error_percentage` are `0`.

use crate::{ClosurePreview, LineId, StationId};

use super::{Project, RawPositions, Topology};

/// The shot forest rooted per component, indexed with heavy-light
/// decomposition (HLD) and an iterative bottom-up segment tree for O(log N)
/// to O(log^2 N) tree-path length queries with zero per-query allocations and
/// pure non-negative additions (no prefix-sum subtraction / cancellation).
pub(crate) struct ShotForest {
    parent: Vec<usize>,
    depth: Vec<usize>,
    /// Each dense station's tree (its root).
    root: Vec<usize>,
    /// The summed shot length of each tree, indexed by its root.
    tree_length: Vec<f64>,
    /// Top node of each station's heavy chain.
    head: Vec<usize>,
    /// Contiguous position in the HLD Euler order (`0..n`).
    pos: Vec<usize>,
    /// Iterative segment tree of length `2 * n` over HLD positions storing
    /// `up_length` (edge weight to parent; `0.0` for roots).
    seg: Vec<f64>,
    n: usize,
}

impl ShotForest {
    /// BFS from each component's lowest station over shots (lines in id
    /// order), followed by O(N) iterative HLD + segment-tree build, so the
    /// forest is a deterministic function of the model alone (line-order
    /// invariant).
    pub(crate) fn build(project: &Project) -> Self {
        let topology = project.topology();
        let n = topology.stations().len();
        let mut neighbours: Vec<Vec<(usize, f64)>> = vec![Vec::new(); n];
        project.for_each_shot_edge(|edge| {
            let w = edge.line.shots[edge.index].length.max(0.0);
            neighbours[edge.from].push((edge.to, w));
            neighbours[edge.to].push((edge.from, w));
        });
        let mut parent = vec![usize::MAX; n];
        let mut up_length = vec![0.0; n];
        let mut depth = vec![0; n];
        let mut seen = vec![false; n];
        let mut root_of = vec![usize::MAX; n];
        let mut tree_length = vec![0.0; n];
        let mut first_child = vec![usize::MAX; n];
        let mut next_sibling = vec![usize::MAX; n];
        let mut bfs_order = Vec::with_capacity(n);
        for root in 0..n {
            if seen[root] {
                continue;
            }
            seen[root] = true;
            root_of[root] = root;
            let mut queue = std::collections::VecDeque::from([root]);
            while let Some(u) = queue.pop_front() {
                bfs_order.push(u);
                for &(v, w) in &neighbours[u] {
                    if !seen[v] {
                        seen[v] = true;
                        parent[v] = u;
                        up_length[v] = w;
                        depth[v] = depth[u] + 1;
                        root_of[v] = root;
                        tree_length[root] += w;
                        next_sibling[v] = first_child[u];
                        first_child[u] = v;
                        queue.push_back(v);
                    }
                }
            }
        }

        // Bottom-up subtree sizes and heavy-child selection (ties to the lower
        // dense index, independent of line list order).
        let mut subtree = vec![1usize; n];
        let mut heavy = vec![usize::MAX; n];
        for &u in bfs_order.iter().rev() {
            let p = parent[u];
            if p != usize::MAX {
                subtree[p] += subtree[u];
                let cur = heavy[p];
                if cur == usize::MAX
                    || subtree[u] > subtree[cur]
                    || (subtree[u] == subtree[cur] && u < cur)
                {
                    heavy[p] = u;
                }
            }
        }

        // Iterative HLD decomposition: pushing the heavy child last ensures
        // every heavy chain occupies a contiguous `pos` interval.
        let mut head = vec![0usize; n];
        let mut pos = vec![0usize; n];
        let mut timer = 0usize;
        let mut stack: Vec<(usize, usize)> = Vec::new();
        for (r, &p) in parent.iter().enumerate() {
            if p != usize::MAX {
                continue;
            }
            stack.push((r, r));
            while let Some((u, h)) = stack.pop() {
                head[u] = h;
                pos[u] = timer;
                timer += 1;
                let hc = heavy[u];
                let mut child = first_child[u];
                while child != usize::MAX {
                    if child != hc {
                        stack.push((child, child));
                    }
                    child = next_sibling[child];
                }
                if hc != usize::MAX {
                    stack.push((hc, h));
                }
            }
        }

        // Bottom-up iterative segment tree over HLD positions.
        let mut seg = vec![0.0_f64; 2 * n];
        for u in 0..n {
            seg[n + pos[u]] = up_length[u];
        }
        for i in (1..n).rev() {
            seg[i] = seg[2 * i] + seg[2 * i + 1];
        }

        Self {
            parent,
            depth,
            root: root_of,
            tree_length,
            head,
            pos,
            seg,
            n,
        }
    }

    /// Inclusive range sum over HLD positions `[l..=r]`.
    fn range_sum(&self, l: usize, r: usize) -> f64 {
        let mut left = l + self.n;
        let mut right = r + self.n;
        let mut sum_l = 0.0;
        let mut sum_r = 0.0;
        while left <= right {
            if left & 1 == 1 {
                sum_l += self.seg[left];
                left += 1;
            }
            if right & 1 == 0 {
                sum_r += self.seg[right];
                if right == 0 {
                    break;
                }
                right -= 1;
            }
            left >>= 1;
            right >>= 1;
        }
        sum_l + sum_r
    }

    /// The tree-path length between `a` and `b` (dense); `None` when they are
    /// in different trees.
    pub(crate) fn path_length(&self, a: usize, b: usize) -> Option<f64> {
        if self.root.get(a)? != self.root.get(b)? {
            return None;
        }
        if a == b {
            return Some(0.0);
        }
        let (mut x, mut y) = (a, b);
        let mut total = 0.0;
        while self.head[x] != self.head[y] {
            if self.depth[self.head[x]] < self.depth[self.head[y]] {
                std::mem::swap(&mut x, &mut y);
            }
            let hx = self.head[x];
            total += self.range_sum(self.pos[hx], self.pos[x]);
            x = self.parent[hx];
        }
        if x != y {
            let (lo, hi) = if self.depth[x] < self.depth[y] {
                (x, y)
            } else {
                (y, x)
            };
            total += self.range_sum(self.pos[lo] + 1, self.pos[hi]);
        }
        Some(total)
    }

    /// The summed shot length of the tree `a` (dense) is in: 0.6.0's
    /// fallback length of a closure with no path between its ends ("the
    /// reachable line lengths" of the first end's merged lines).
    pub(crate) fn tree_length(&self, a: usize) -> f64 {
        self.root
            .get(a)
            .and_then(|&r| self.tree_length.get(r))
            .copied()
            .unwrap_or(0.0)
    }
}

impl Project {
    /// The shortest path along shots between two stations (junctions free,
    /// closures not traversable); `None` when they are not connected.
    pub fn shot_path_length(&self, a: StationId, b: StationId) -> Option<f64> {
        let topology = self.topology();
        let (da, db) = (topology.dense(a)?, topology.dense(b)?);
        ShotForest::build(self).path_length(da, db)
    }

    /// The metrics a closure between `a` and `b` would have (the closure
    /// preview, M2): raw positions, station depths. `None` when either station
    /// is on no line.
    pub fn closure_metrics(&self, a: StationId, b: StationId) -> Option<ClosurePreview> {
        let positions = self.raw_positions();
        let forest = ShotForest::build(self);
        self.closure_metrics_in(&positions, &forest, (a, None), (b, None))
    }

    /// [`Self::closure_metrics`] with each end's depth read on its `via` line
    /// (the slot the user picked).
    pub fn closure_metrics_via(
        &self,
        a: (StationId, Option<LineId>),
        b: (StationId, Option<LineId>),
    ) -> Option<ClosurePreview> {
        let positions = self.raw_positions();
        let forest = ShotForest::build(self);
        self.closure_metrics_in(&positions, &forest, a, b)
    }

    /// The metrics of every closure, in list order (one raw layout and one
    /// forest for all); `None` for a closure with an end on no line.
    pub fn closures_metrics(&self, positions: &RawPositions) -> Vec<Option<ClosurePreview>> {
        if self.closures.is_empty() {
            return Vec::new();
        }
        let forest = ShotForest::build(self);
        self.closures
            .iter()
            .map(|c| self.closure_metrics_in(positions, &forest, (c.a, c.a_via), (c.b, c.b_via)))
            .collect()
    }

    pub(crate) fn closure_metrics_in(
        &self,
        positions: &RawPositions,
        forest: &ShotForest,
        (a, a_via): (StationId, Option<LineId>),
        (b, b_via): (StationId, Option<LineId>),
    ) -> Option<ClosurePreview> {
        let topology = self.topology();
        let pa = self.end_coords(topology, positions, a, a_via)?;
        let pb = self.end_coords(topology, positions, b, b_via)?;
        let (dx, dy, dz) = (pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]);
        let horizontal_misclosure = (dx * dx + dy * dy).sqrt();
        let misclosure_distance = (dx * dx + dy * dy + dz * dz).sqrt();
        let vertical_misclosure = (pa[2] - pb[2]).abs();
        // No shot path (a closure between two datum-held pieces): 0.6.0's
        // fallback, the first end's piece, so the error % is a real figure
        // and is not graded as a perfect closure (review finding
        // B-derived-solver-1).
        let (da, db) = (topology.dense(a)?, topology.dense(b)?);
        let path_length = forest
            .path_length(da, db)
            .unwrap_or_else(|| forest.tree_length(da));
        let error_percentage = if path_length > 0.0 {
            (misclosure_distance / path_length) * 100.0
        } else {
            0.0
        };
        Some(ClosurePreview {
            path_length,
            misclosure_distance,
            error_percentage,
            horizontal_misclosure,
            vertical_misclosure,
        })
    }

    /// A closure end's raw position: the station's XY, its depth plus the
    /// hand-move z of its `via` line (else its first line).
    fn end_coords(
        &self,
        topology: &Topology,
        positions: &RawPositions,
        station: StationId,
        via: Option<LineId>,
    ) -> Option<[f64; 3]> {
        let slot = via
            .and_then(|line| topology.slot_on(station, line))
            .or_else(|| topology.first_slot(station))?;
        let [x, y, z] = positions.slot(self, slot)?;
        Some([x, y, z])
    }
}
