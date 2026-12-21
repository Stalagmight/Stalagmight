//! Thread-local work counters compiled only in test builds (`cfg(test)` or
//! `feature = "test-support"`). Used by regression tests and benchmarks to
//! prove that eliminated redundant clones, validations, topology rebuilds, and
//! derived-view recomputations do not creep back.

use std::cell::Cell;

/// Counts of expensive operations observed on the current thread since the
/// last [`reset_perf_counts`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PerfCounts {
    pub project_clones: usize,
    pub project_validates: usize,
    pub raw_positions: usize,
    pub adjusted_positions: usize,
    pub topology_builds: usize,
    pub gas_reach: usize,
}

thread_local! {
    static COUNTS: Cell<PerfCounts> = const { Cell::new(PerfCounts {
        project_clones: 0,
        project_validates: 0,
        raw_positions: 0,
        adjusted_positions: 0,
        topology_builds: 0,
        gas_reach: 0,
    }) };
}

/// Reset all thread-local counters to zero.
pub fn reset_perf_counts() {
    COUNTS.with(|c| c.set(PerfCounts::default()));
}

/// Read the current thread-local counters.
pub fn perf_counts() -> PerfCounts {
    COUNTS.with(Cell::get)
}

/// Run `f` and return its result alongside the delta in [`PerfCounts`].
pub fn measure_perf_counts<R>(f: impl FnOnce() -> R) -> (R, PerfCounts) {
    let before = perf_counts();
    let result = f();
    let after = perf_counts();
    let delta = PerfCounts {
        project_clones: after.project_clones.saturating_sub(before.project_clones),
        project_validates: after
            .project_validates
            .saturating_sub(before.project_validates),
        raw_positions: after.raw_positions.saturating_sub(before.raw_positions),
        adjusted_positions: after
            .adjusted_positions
            .saturating_sub(before.adjusted_positions),
        topology_builds: after.topology_builds.saturating_sub(before.topology_builds),
        gas_reach: after.gas_reach.saturating_sub(before.gas_reach),
    };
    (result, delta)
}

pub(crate) fn bump_project_clone() {
    COUNTS.with(|c| {
        let mut v = c.get();
        v.project_clones += 1;
        c.set(v);
    });
}

pub(crate) fn bump_project_validate() {
    COUNTS.with(|c| {
        let mut v = c.get();
        v.project_validates += 1;
        c.set(v);
    });
}

pub(crate) fn bump_raw_positions() {
    COUNTS.with(|c| {
        let mut v = c.get();
        v.raw_positions += 1;
        c.set(v);
    });
}

pub(crate) fn bump_adjusted_positions() {
    COUNTS.with(|c| {
        let mut v = c.get();
        v.adjusted_positions += 1;
        c.set(v);
    });
}

pub(crate) fn bump_topology_build() {
    COUNTS.with(|c| {
        let mut v = c.get();
        v.topology_builds += 1;
        c.set(v);
    });
}

pub(crate) fn bump_gas_reach() {
    COUNTS.with(|c| {
        let mut v = c.get();
        v.gas_reach += 1;
        c.set(v);
    });
}
