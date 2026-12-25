import { describe, expect, it } from 'vitest';
import type { ClosureRef } from '../../types/ipc/ClosureRef';
import type { StationRef } from '../../types/project';
import { alignedClosureTargets, isClosureChainEntry } from '../closureTies';

const ref = (line_id: number, station_index: number): StationRef => ({ line_id, station_index });
const entry = (
  closure_id: bigint,
  target: StationRef,
  via: StationRef | null,
): ClosureRef => ({ closure_id, station_ref: target, via_station: via, is_transitive: via !== null });

/**
 * The entries are the wire's, as `survey/wire/stations.rs` builds them (pinned
 * there by `closure_references_follow_todays_rule_with_a_station_as_the_merge_group`
 * and `closure_chains_let_two_partners_of_one_slot_see_each_other`).
 *
 * X = 1:1, Y = 2:1, Z = 3:1. Closure 7 joins X and Y (unaligned), closure 8
 * joins X and Z (aligned). X holds both directly, so Y sees Z "via X" under 8
 * and Z sees Y "via X" under 7: the closure-chain entries.
 */
const X = ref(1, 1);
const Y = ref(2, 1);
const Z = ref(3, 1);
const onX = [entry(7n, Y, null), entry(8n, Z, null)];
const onY = [entry(7n, X, null), entry(8n, Z, X)];
const onZ = [entry(8n, X, null), entry(7n, Y, X)];

describe('isClosureChainEntry', () => {
  it('a direct entry ties its holder', () => {
    expect(isClosureChainEntry(X, [], onX, onX[1]!)).toBe(false);
    expect(isClosureChainEntry(Y, [], onY, onY[0]!)).toBe(false);
  });

  it('an entry that reaches a third station through a partner is a chain entry', () => {
    expect(isClosureChainEntry(Y, [], onY, onY[1]!)).toBe(true);
    expect(isClosureChainEntry(Z, [], onZ, onZ[1]!)).toBe(true);
  });

  it("a junction's other slot is tied through the end's own slot, even when that slot is hidden", () => {
    // J is a junction with slots 4:0 (the closure end, say on a hidden line)
    // and 5:0. Closure 9 joins J and W = 6:2. On 5:0 the entry reaches W via
    // 4:0, which only `merged_with` says is the same station.
    const J = ref(4, 0);
    const J2 = ref(5, 0);
    const W = ref(6, 2);
    const onJ2 = [entry(9n, W, J)];
    expect(isClosureChainEntry(J2, [J], onJ2, onJ2[0]!)).toBe(false);
    // Without the junction it would be a third station: a chain entry.
    expect(isClosureChainEntry(J2, [], onJ2, onJ2[0]!)).toBe(true);
  });

  it("the far station's other slots are tied through the far end", () => {
    // Closure 9 joins A = 1:3 and W = 6:2, where W is a junction with 7:0.
    // A lists W directly and 7:0 via W; a slot of A's own junction (8:0) lists
    // W via A and 7:0 via W.
    const A = ref(1, 3);
    const A2 = ref(8, 0);
    const W = ref(6, 2);
    const W2 = ref(7, 0);
    const onA = [entry(9n, W, null), entry(9n, W2, W)];
    expect(isClosureChainEntry(A, [A2], onA, onA[1]!)).toBe(false);
    const onA2 = [entry(9n, W, A), entry(9n, W2, W)];
    expect(isClosureChainEntry(A2, [A], onA2, onA2[0]!)).toBe(false);
    expect(isClosureChainEntry(A2, [A], onA2, onA2[1]!)).toBe(false);
  });
});

describe('alignedClosureTargets', () => {
  const aligned = new Set([8n]);

  it('follows an aligned closure the holder is an end of', () => {
    expect(alignedClosureTargets(X, [], onX, aligned)).toEqual([Z]);
    expect(alignedClosureTargets(Z, [], onZ, aligned)).toEqual([X]);
  });

  it("does not follow the aligned closure of a partner's other tie (plan D15)", () => {
    // Y is tied to X only by the unaligned 7; 8 ties X and Z, not Y.
    expect(alignedClosureTargets(Y, [], onY, aligned)).toEqual([]);
  });

  it('follows nothing when no closure is aligned or there are no entries', () => {
    expect(alignedClosureTargets(X, [], onX, new Set())).toEqual([]);
    expect(alignedClosureTargets(X, [], undefined, aligned)).toEqual([]);
  });

  it('matches closure ids by value across mixed number and bigint types', () => {
    const numAligned = new Set<number>([8]) as unknown as ReadonlySet<bigint>;
    expect(alignedClosureTargets(X, [], onX, numAligned)).toEqual([Z]);

    const numEntryOnX = [entry(7 as unknown as bigint, Y, null), entry(8 as unknown as bigint, Z, null)];
    expect(alignedClosureTargets(X, [], numEntryOnX, new Set([8n]))).toEqual([Z]);

    const A = ref(1, 3);
    const W = ref(6, 2);
    const W2 = ref(7, 0);
    const mixedOnA = [entry(9 as unknown as bigint, W, null), entry(9n, W2, W)];
    expect(isClosureChainEntry(A, [], mixedOnA, mixedOnA[1]!)).toBe(false);
  });

  it('indexed high-degree hub path (> 8 entries) matches per-entry isClosureChainEntry exactly', () => {
    const holder = ref(10, 0);
    const mergedWith = [ref(11, 0), ref(12, 0)];
    const entries: ClosureRef[] = [];
    const alignedSet = new Set<bigint>();

    // Mix direct, junction-transitive, far-transitive, closure-chain, and
    // mixed number/bigint closure IDs across > 8 entries.
    for (let i = 1; i <= 12; i++) {
      const cid = i % 2 === 0 ? BigInt(i) : (i as unknown as bigint);
      const farEnd = ref(100 + i, 2);
      const farMember = ref(200 + i, 0);
      const thirdStation = ref(300 + i, 1);
      if (i % 3 === 0) {
        // Junction-transitive + far-transitive
        entries.push(entry(cid, farEnd, mergedWith[0]!));
        entries.push(entry(BigInt(i), farMember, farEnd));
      } else {
        // Direct + far-transitive
        entries.push(entry(cid, farEnd, null));
        entries.push(entry(BigInt(i), farMember, farEnd));
      }
      // Closure-chain entry via an unrelated third station
      entries.push(entry(BigInt(1000 + i), thirdStation, ref(400 + i, 0)));
      if (i % 2 === 0) {
        alignedSet.add(BigInt(i));
        alignedSet.add(BigInt(1000 + i));
      }
    }
    expect(entries.length).toBeGreaterThan(8);

    const got = alignedClosureTargets(holder, mergedWith, entries, alignedSet);
    const expected = entries
      .filter((e) => alignedSet.has(BigInt(e.closure_id as unknown as number)) && !isClosureChainEntry(holder, mergedWith, entries, e))
      .map((e) => e.station_ref);
    expect(got).toEqual(expected);
    expect(got.length).toBe(12); // 6 aligned closures x (farEnd + farMember), 0 chain entries
  });

  it('matches oracle across the exact 8 vs 9 switchover boundary, high mergedWith, and empty aligned', () => {
    const holder = ref(50, 0);
    const makeEntries = (count: number, mergedWith: StationRef[]): ClosureRef[] => {
      const list: ClosureRef[] = [];
      for (let i = 0; i < count; i++) {
        const cid = BigInt(i + 1);
        const target = ref(500 + i, 0);
        if (i % 4 === 0 && mergedWith.length > 0) {
          list.push(entry(cid, target, mergedWith[0]!));
        } else if (i % 4 === 3 && i >= 1) {
          // Chain entry via unrelated slot (must be excluded)
          list.push(entry(BigInt(9000 + i), target, ref(999, i)));
        } else {
          list.push(entry(cid, target, null));
        }
      }
      return list;
    };

    for (const len of [8, 9]) {
      const merged = [ref(51, 0), ref(52, 0)];
      const list = makeEntries(len, merged);
      const aligned = new Set<bigint>(list.map((e) => e.closure_id));
      const expected = list
        .filter((e) => !isClosureChainEntry(holder, merged, list, e))
        .map((e) => e.station_ref);
      expect(alignedClosureTargets(holder, merged, list, aligned)).toEqual(expected);
      expect(alignedClosureTargets(holder, merged, list, new Set())).toEqual([]);
    }

    // High mergedWith (> 8) with small closuresWith (<= 8) triggers indexed path too.
    const bigMerged = Array.from({ length: 12 }, (_, i) => ref(60 + i, 0));
    const smallList = makeEntries(4, bigMerged);
    const aligned = new Set<bigint>(smallList.map((e) => e.closure_id));
    const expected = smallList
      .filter((e) => !isClosureChainEntry(holder, bigMerged, smallList, e))
      .map((e) => e.station_ref);
    expect(alignedClosureTargets(holder, bigMerged, smallList, aligned)).toEqual(expected);
  });
});
