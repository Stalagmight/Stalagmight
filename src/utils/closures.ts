import type { ClosureStrategy } from '../types/ipc/ClosureStrategy';
import type { DatumRole } from '../types/ipc/DatumRole';

/**
 * Runtime loop-closure identifier.
 *
 * Rust `u64` closure ids are typed as `bigint` via ts-rs, but JSON IPC delivers
 * plain JS `number`s while some frontend callers wrap ids in `BigInt(...)`.
 * Use {@link sameClosureId}, {@link closureIdKey}, and {@link hasClosureId}
 * instead of strict `===` or `Set`/`Map` lookups keyed on raw `bigint`.
 */
export type ClosureId = bigint | number;

/** Canonical string key for a loop-closure id across `number` and `bigint`. */
export function closureIdKey(id: ClosureId): string {
  return String(id);
}

/**
 * Whether two closure ids denote the same numeric value, even when one is a
 * JS `number` (from JSON IPC) and the other is a `bigint` (`BigInt(...)`).
 */
export function sameClosureId(
  a: ClosureId | null | undefined,
  b: ClosureId | null | undefined,
): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if ((typeof a === 'number' && !Number.isFinite(a)) || (typeof b === 'number' && !Number.isFinite(b))) {
    return false;
  }
  return String(a) === String(b);
}

/**
 * O(1) membership test for a closure id in a `Set` whose entries may be
 * `bigint`, `number`, or canonical `string` keys.
 */
export function hasClosureId(
  set: ReadonlySet<ClosureId | string>,
  id: ClosureId | null | undefined,
): boolean {
  if (id === null || id === undefined) return false;
  if (typeof id === 'number' && !Number.isFinite(id)) return false;
  if (set.has(id)) return true;
  if (set.has(String(id))) return true;
  if (typeof id === 'bigint') {
    const asNumber = Number(id);
    return Number.isSafeInteger(asNumber) && BigInt(asNumber) === id && set.has(asNumber);
  }
  return Number.isSafeInteger(id) && set.has(BigInt(id));
}

/**
 * Per-strategy eligibility for the least-squares closure-adjustment solve.
 * Mirrors `Project::closure_is_eligible` in the Rust backend: `Move` closures are
 * already coincident (snap-to-merge) and the deferred proportional/equal
 * strategies are not solved.
 *
 * Declared as a full `Record<ClosureStrategy, boolean>` so that adding a variant
 * to the generated `ClosureStrategy` union is a compile error here until it is
 * classified - preventing silent drift from the backend. Keep in sync with
 * `src-tauri/src/models/project.rs`.
 */
const CLOSURE_STRATEGY_ELIGIBILITY: Record<ClosureStrategy, boolean> = {
  Batch: true,
  LeastSquaresWeighted: true,
  Move: false,
  ProportionalByLength: false,
  EqualDistribution: false,
};

/** Strategies that participate in the solve (derived from the classification map). */
export const CLOSURE_ELIGIBLE_STRATEGIES: readonly ClosureStrategy[] = (
  Object.keys(CLOSURE_STRATEGY_ELIGIBILITY) as ClosureStrategy[]
).filter((s) => CLOSURE_STRATEGY_ELIGIBILITY[s]);

/**
 * Whether the project has at least one closure the closure-adjusted view would
 * actually move. When false, the adjusted geometry is identical to measured, so
 * the Display-menu toggle is disabled and the adjusted view auto-reverts to
 * measured rather than presenting an identical, confusingly read-only view.
 */
export function hasEligibleClosures(
  loopClosures: ReadonlyArray<{ strategy: ClosureStrategy }>
): boolean {
  return loopClosures.some((lc) => CLOSURE_STRATEGY_ELIGIBILITY[lc.strategy]);
}

/**
 * Whether the Closures Computed View can differ from the Raw Data View: an
 * eligible closure, or a GPS fix the solve pulls the survey toward (#741). A
 * GPS fix never moves raw geometry, so it is a reason to adjust on its own.
 * Every gate on "is the computed view worth offering / computing" reads this.
 */
export function hasAdjustmentInputs(project: {
  loop_closures: ReadonlyArray<{ strategy: ClosureStrategy }>;
  zero_datums: ReadonlyArray<{ role: DatumRole }>;
}): boolean {
  return hasEligibleClosures(project.loop_closures) || project.zero_datums.some((zd) => zd.role === 'GpsFix');
}
