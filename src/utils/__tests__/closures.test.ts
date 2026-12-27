import { describe, it, expect } from 'vitest';
import {
  CLOSURE_ELIGIBLE_STRATEGIES,
  closureIdKey,
  hasAdjustmentInputs,
  hasClosureId,
  hasEligibleClosures,
  sameClosureId,
} from '../closures';
import type { ClosureStrategy } from '../../types/ipc/ClosureStrategy';

const c = (strategy: ClosureStrategy) => ({ strategy });

describe('hasEligibleClosures', () => {
  it('is false for an empty list', () => {
    expect(hasEligibleClosures([])).toBe(false);
  });

  it('is true when a Batch or LeastSquaresWeighted closure is present', () => {
    expect(hasEligibleClosures([c('Batch')])).toBe(true);
    expect(hasEligibleClosures([c('LeastSquaresWeighted')])).toBe(true);
    expect(hasEligibleClosures([c('Move'), c('Batch')])).toBe(true);
  });

  it('is false when only ineligible (Move / deferred) closures are present', () => {
    expect(hasEligibleClosures([c('Move')])).toBe(false);
    expect(hasEligibleClosures([c('ProportionalByLength'), c('EqualDistribution')])).toBe(false);
  });

  it('eligible set mirrors the backend (Batch + LeastSquaresWeighted only)', () => {
    expect([...CLOSURE_ELIGIBLE_STRATEGIES].sort()).toEqual(['Batch', 'LeastSquaresWeighted']);
  });
});

describe('hasAdjustmentInputs (#741)', () => {
  const placement = { role: 'Placement' as const };
  const fix = { role: 'GpsFix' as const };

  it('is false with no eligible closure and only placement datums', () => {
    expect(hasAdjustmentInputs({ loop_closures: [c('Move')], zero_datums: [placement, placement] })).toBe(false);
  });

  it('is true for a GPS fix alone, with no closure at all', () => {
    expect(hasAdjustmentInputs({ loop_closures: [], zero_datums: [placement, fix] })).toBe(true);
  });

  it('is still true for an eligible closure with no datum', () => {
    expect(hasAdjustmentInputs({ loop_closures: [c('Batch')], zero_datums: [] })).toBe(true);
  });
});

describe('closure id comparison helpers', () => {
  it('closureIdKey produces identical canonical strings for equivalent number and bigint ids', () => {
    expect(closureIdKey(1)).toBe('1');
    expect(closureIdKey(1n)).toBe('1');
    expect(closureIdKey(0)).toBe('0');
    expect(closureIdKey(0n)).toBe('0');
  });

  it('sameClosureId matches equivalent number and bigint ids by value', () => {
    expect(sameClosureId(1, 1)).toBe(true);
    expect(sameClosureId(1n, 1n)).toBe(true);
    expect(sameClosureId(1, 1n)).toBe(true);
    expect(sameClosureId(1n, 1)).toBe(true);
    expect(sameClosureId(-0, 0n)).toBe(true);
    expect(sameClosureId(1, 2n)).toBe(false);
    expect(sameClosureId(1.5, 1n)).toBe(false);
    expect(sameClosureId(Number.NaN, Number.NaN)).toBe(false);
    expect(sameClosureId(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toBe(false);
    expect(sameClosureId(null, 1n)).toBe(false);
    expect(sameClosureId(1, undefined)).toBe(false);
    expect(sameClosureId(9007199254740993n, 9007199254740992)).toBe(false);
  });

  it('hasClosureId matches across Set<number>, Set<bigint>, and Set<string> symmetrically', () => {
    const numSet = new Set<number>([1, 42, 9007199254740991, 9007199254740992]);
    const bigSet = new Set<bigint>([0n, 1n, 42n, 9007199254740991n, 9007199254740992n, 9007199254740993n]);
    const strSet = new Set<string>(['1', '42']);

    expect(hasClosureId(numSet, 1n)).toBe(true);
    expect(hasClosureId(numSet, 42)).toBe(true);
    expect(hasClosureId(numSet, 9007199254740991n)).toBe(true);
    expect(hasClosureId(numSet, 9007199254740992n)).toBe(false);
    expect(hasClosureId(numSet, 2n)).toBe(false);
    expect(hasClosureId(numSet, 1.5)).toBe(false);
    expect(hasClosureId(numSet, Number.NaN)).toBe(false);

    expect(hasClosureId(bigSet, -0)).toBe(true);
    expect(hasClosureId(bigSet, 1)).toBe(true);
    expect(hasClosureId(bigSet, 42n)).toBe(true);
    expect(hasClosureId(bigSet, 9007199254740991)).toBe(true);
    expect(hasClosureId(bigSet, 9007199254740992)).toBe(false);
    expect(hasClosureId(bigSet, 9007199254740993n)).toBe(true);

    expect(hasClosureId(strSet, 1n)).toBe(true);
    expect(hasClosureId(strSet, 42)).toBe(true);
    expect(hasClosureId(strSet, null)).toBe(false);
    expect(hasClosureId(strSet, undefined)).toBe(false);
  });
});
