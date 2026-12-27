import { describe, expect, it } from 'vitest';
import { UNGROUPED_GROUP_ID as UNASSIGNED } from '../../../../store/sectionsViewSlice';
import type { LineScope } from '../../types';
import { groupOnly, groupState, holdMembers, lineGroups, linesOnly, releaseLeftLines, resolveScope, toggleGroup, toggleLine } from '../lineScope';
import { makeProject, SECTIONS } from './fixtures';

/** Upper level: 1, 2. Lower level: 3. Unassigned: 4. */
const project = makeProject([{ id: 1, section: 7 }, { id: 2, section: 7 }, { id: 3, section: 8 }, { id: 4 }], SECTIONS);
const groups = lineGroups(project);
const [upper, lower, unassigned] = groups as [(typeof groups)[0], (typeof groups)[0], (typeof groups)[0]];
const scope = (groupIds: number[], lineIds: number[] = [], heldLineIds: number[] = []): LineScope => ({ groupIds, lineIds, heldLineIds });
const covered = (s: LineScope | null) => (s === null ? 'all' : [...resolveScope(s, project).shown].sort());

describe('lineGroups', () => {
  it('lists the Sections in panel order, then the unassigned lines', () => {
    expect(groups.map((g) => [g.id, g.lineIds])).toEqual([[7, [1, 2]], [8, [3]], [UNASSIGNED, [4]]]);
  });

  it('lists Unassigned with no line in it, and a line of an unknown Section there', () => {
    expect(lineGroups(makeProject([{ id: 1, section: 7 }], SECTIONS)).map((g) => g.lineIds)).toEqual([[1], [], []]);
    expect(lineGroups(makeProject([{ id: 1, section: 99 }], SECTIONS))[2]!.lineIds).toEqual([1]);
  });

  it('is one group of unassigned lines without Sections', () => {
    expect(lineGroups(makeProject([{ id: 1 }, { id: 2 }]))).toEqual([{ id: UNASSIGNED, section: null, lineIds: [1, 2] }]);
  });
});

describe('resolveScope', () => {
  it('covers the lines of the groups and the single lines', () => {
    expect(covered(scope([7], [4]))).toEqual([1, 2, 4]);
    expect(covered(scope([UNASSIGNED]))).toEqual([4]);
    expect(covered(linesOnly([]))).toEqual([]);
  });

  it('follows the membership: a line that joins shows, one that leaves is told apart until released', () => {
    const picked = groupOnly(upper);
    expect(picked).toEqual(scope([7], [], [1, 2]));
    const moved = makeProject([{ id: 1, section: 8 }, { id: 2, section: 7 }, { id: 3, section: 7 }, { id: 4 }], SECTIONS);
    const now = resolveScope(picked, moved);
    expect([...now.shown]).toEqual([2, 3]);
    expect([...now.left]).toEqual([1]);
    expect(resolveScope(releaseLeftLines(picked, now.left), moved).left.size).toBe(0);
    // Undo: the line is back, and nothing is left over.
    expect(resolveScope(picked, project).left.size).toBe(0);
  });

  it('does not count a picked line that was deleted', () => {
    expect(covered(linesOnly([1, 99]))).toEqual([1]);
    expect(resolveScope(scope([], [99]), project)).toEqual({ shown: new Set(), left: new Set() });
  });

  it('a deleted Section keeps its lines on screen, as lines that have left', () => {
    const without = makeProject([{ id: 1 }, { id: 2 }, { id: 3, section: 8 }, { id: 4 }], [SECTIONS[1]!]);
    expect(resolveScope(groupOnly(upper), without)).toEqual({ shown: new Set(), left: new Set([1, 2]) });
  });
});

describe('holdMembers', () => {
  const join3 = makeProject([{ id: 1, section: 7 }, { id: 2, section: 7 }, { id: 3, section: 7 }, { id: 4 }], SECTIONS);

  it('a line that joined after the pick stays too when it moves on', () => {
    const held = holdMembers(groupOnly(upper), join3);
    expect(held.heldLineIds).toEqual([1, 2, 3]);
    expect([...resolveScope(held, project).left]).toEqual([3]);
  });

  it('a hidden line that comes back is held again', () => {
    const away = makeProject([{ id: 1, section: 8 }, { id: 2, section: 7 }, { id: 3, section: 8 }, { id: 4 }], SECTIONS);
    const hidden = releaseLeftLines(groupOnly(upper), new Set([1]));
    expect(resolveScope(holdMembers(hidden, away), away).left.size).toBe(0);
    expect([...resolveScope(holdMembers(hidden, project), away).left]).toEqual([1]);
  });

  it('lets go of a deleted line, whose id a new one may get', () => {
    const without = makeProject([{ id: 1, section: 7 }, { id: 3, section: 8 }, { id: 4 }], SECTIONS);
    const reused = makeProject([{ id: 1, section: 7 }, { id: 3, section: 8 }, { id: 4 }, { id: 2 }], SECTIONS);
    expect(resolveScope(holdMembers(groupOnly(upper), without), reused).left.size).toBe(0);
  });

  it('is the same scope when nothing changes, and for single lines', () => {
    const picked = groupOnly(upper);
    expect(holdMembers(picked, project)).toBe(picked);
    const lines = linesOnly([1]);
    expect(holdMembers(lines, join3)).toBe(lines);
  });
});

describe('groupState', () => {
  const state = (s: LineScope | null, g: (typeof groups)[0]) => groupState(s, g, new Set(s?.lineIds));
  it('is on, some or off', () => {
    expect(state(null, upper)).toBe('on');
    expect(state(scope([7]), upper)).toBe('on');
    expect(state(scope([], [1]), upper)).toBe('some');
    expect(state(scope([], [1, 2]), upper)).toBe('on');
    expect(state(scope([8]), upper)).toBe('off');
  });
  it('an empty group is on only when picked itself', () => {
    const empty = { ...upper, lineIds: [] };
    expect(state(scope([7]), empty)).toBe('on');
    expect(state(scope([8]), empty)).toBe('off');
  });
});

describe('toggleGroup / toggleLine', () => {
  it('unchecking a group from "all" leaves the others, live', () => {
    const s = toggleGroup(null, lower, groups);
    expect(s).toEqual(scope([7, UNASSIGNED], [], [1, 2, 4]));
    expect(toggleGroup(s, lower, groups)).toBeNull();
  });

  it('completes a partly checked group before unchecking it', () => {
    const some = toggleLine(null, 1, groups);
    expect(some).toEqual(scope([8, UNASSIGNED], [2], [3, 4]));
    expect(toggleGroup(some, upper, groups)).toBeNull();
    const only = linesOnly([1]);
    const whole = toggleGroup(only, upper, groups);
    expect(whole).toEqual(scope([7], [], [1, 2]));
    expect(toggleGroup(whole, upper, groups)).toEqual(linesOnly([]));
  });

  it('unchecking a line and checking it again gets back to the live Section', () => {
    const picked = groupOnly(upper);
    const without = toggleLine(picked, 2, groups);
    expect(without).toEqual(linesOnly([1]));
    expect(toggleLine(without, 2, groups)).toEqual(picked);
  });

  it('unchecks a line picked by itself that has joined a picked group since', () => {
    expect(toggleLine(scope([7], [1], [1, 2]), 1, groups)).toEqual(linesOnly([2]));
  });

  it('adds single lines beside a group', () => {
    expect(toggleLine(groupOnly(lower), 1, groups)).toEqual(scope([8], [1], [3]));
    expect(covered(toggleGroup(groupOnly(lower), unassigned, groups))).toEqual([3, 4]);
  });

  it('an empty Section can be switched on and off by itself', () => {
    const p = makeProject([{ id: 1, section: 7 }, { id: 4 }], SECTIONS);
    const gs = lineGroups(p);
    const s = toggleGroup(null, gs[1]!, gs);
    expect(s?.groupIds).toEqual([7, UNASSIGNED]);
    expect(toggleGroup(s, gs[1]!, gs)).toBeNull();
  });

  it('a Section that no longer exists drops out with the next change', () => {
    expect(toggleGroup(scope([99], [], [1]), lower, groups)).toEqual(scope([8], [], [3]));
  });

  it('without Sections toggles plain lines, and all of them is no filter', () => {
    const flat = lineGroups(makeProject([{ id: 1 }, { id: 2 }, { id: 3 }]));
    expect(toggleLine(null, 2, flat)).toEqual(linesOnly([1, 3]));
    expect(toggleLine(linesOnly([1, 3]), 2, flat)).toBeNull();
    expect(toggleLine(linesOnly([1]), 1, flat)).toEqual(linesOnly([]));
    expect(toggleLine(linesOnly([]), 3, flat)).toEqual(linesOnly([3]));
  });
});
