/**
 * The line scope: which lines the table shows (`FilterState.scope`), as the
 * Lines picker sets it - whole groups (Sections, or the unassigned lines) and
 * single lines.
 *
 * Groups are read live: a line that joins a Section in the scope shows at once.
 * A line that LEAVES one while the scope is on is still shown, marked, until
 * the scope changes or the user hides it (`heldLineIds`): assigning a line in a
 * table filtered to Unassigned must not make it vanish under the cursor.
 *
 * A project without Sections is one group of unassigned lines here, so the
 * same steps work on its flat list; the picker just draws no header for it.
 */
import type { Project } from '../../../types/project';
import type { Section } from '../../../types/ipc/Section';
import { UNGROUPED_GROUP_ID } from '../../../store/sectionsViewSlice';
import { groupLines, type GroupId } from '../../SingleSystemView/sectionsTree';
import type { LineScope } from '../types';

/** A Section with its lines, or the lines in none (`section` null). */
export interface LineGroup {
  id: GroupId;
  section: Section | null;
  lineIds: number[];
}

/** Every Section in panel order, then the unassigned lines - listed even when
 *  there are none, so "is anything unassigned?" has an answer. */
export function lineGroups(project: Pick<Project, 'lines' | 'cave_sections'>): LineGroup[] {
  const sections = project.cave_sections ?? [];
  const { members } = groupLines(project.lines, sections);
  const group = (id: GroupId, section: Section | null): LineGroup => ({
    id,
    section,
    lineIds: (members.get(id) ?? []).map((l) => l.id),
  });
  return [...sections.map((s) => group(s.id, s)), group(UNGROUPED_GROUP_ID, null)];
}

/** Only these lines, by id. */
export function linesOnly(lineIds: readonly number[]): LineScope {
  return { groupIds: [], lineIds: [...lineIds], heldLineIds: [] };
}

/** The scope with these groups and lines, holding on to the lines the groups have now. */
function scopeOf(groupIds: readonly GroupId[], lineIds: readonly number[], groups: readonly LineGroup[]): LineScope {
  return {
    groupIds: [...groupIds],
    lineIds: [...lineIds],
    heldLineIds: groups.flatMap((g) => (groupIds.includes(g.id) ? g.lineIds : [])),
  };
}

/** Only this group. */
export function groupOnly(group: LineGroup): LineScope {
  return scopeOf([group.id], [], [group]);
}

/**
 * What a scope covers right now: the lines in it, and those that have left it
 * since it was set (shown still, marked as such).
 */
export function resolveScope(
  scope: LineScope,
  project: Pick<Project, 'lines' | 'cave_sections'>,
): { shown: Set<number>; left: Set<number> } {
  const shown = new Set(scope.lineIds);
  const left = new Set<number>();
  if (scope.groupIds.length > 0) {
    for (const group of lineGroups(project)) {
      if (scope.groupIds.includes(group.id)) for (const id of group.lineIds) shown.add(id);
    }
    for (const id of scope.heldLineIds) if (!shown.has(id)) left.add(id);
  }
  return { shown, left };
}

/** Stop showing the lines that have left the scope. */
export function releaseLeftLines(scope: LineScope, left: ReadonlySet<number>): LineScope {
  return { ...scope, heldLineIds: scope.heldLineIds.filter((id) => !left.has(id)) };
}

/** A group's checkbox: all of its lines are in the scope, some of them, or
 *  none. An empty group is on only when it was picked itself. `picked` holds at
 *  least the scope's single lines. */
export function groupState(scope: LineScope | null, group: LineGroup, picked: ReadonlySet<number>): 'on' | 'some' | 'off' {
  if (scope === null || scope.groupIds.includes(group.id)) return 'on';
  const count = group.lineIds.filter((id) => picked.has(id)).length;
  if (count === 0) return 'off';
  return count === group.lineIds.length ? 'on' : 'some';
}

/** Tidy a hand-edited scope: a group with every line picked is that group (so
 *  unchecking a line and checking it again gets back to the live Section), and
 *  every group is no filter at all (null). */
function settle(groupIds: ReadonlySet<GroupId>, lineIds: ReadonlySet<number>, groups: readonly LineGroup[]): LineScope | null {
  const whole = groups.filter(
    (g) => groupIds.has(g.id) || (g.lineIds.length > 0 && g.lineIds.every((id) => lineIds.has(id))),
  );
  if (whole.length === groups.length) return null;
  const single = groups.filter((g) => !whole.includes(g)).flatMap((g) => g.lineIds.filter((id) => lineIds.has(id)));
  return scopeOf(whole.map((g) => g.id), single, groups);
}

const editable = (scope: LineScope | null, groups: readonly LineGroup[]) => ({
  groupIds: new Set(scope === null ? groups.map((g) => g.id) : scope.groupIds),
  lineIds: new Set(scope?.lineIds),
});

/** Check or uncheck a whole group: a partly picked one is completed first. */
export function toggleGroup(scope: LineScope | null, group: LineGroup, groups: readonly LineGroup[]): LineScope | null {
  const next = editable(scope, groups);
  if (groupState(scope, group, next.lineIds) === 'on') {
    next.groupIds.delete(group.id);
    for (const id of group.lineIds) next.lineIds.delete(id);
  } else {
    next.groupIds.add(group.id);
  }
  return settle(next.groupIds, next.lineIds, groups);
}

/** Check or uncheck one line. Taking one out of a whole group keeps its other
 *  lines, picked one by one from then on. */
export function toggleLine(scope: LineScope | null, lineId: number, groups: readonly LineGroup[]): LineScope | null {
  const next = editable(scope, groups);
  const group = groups.find((g) => g.lineIds.includes(lineId));
  if (group && next.groupIds.delete(group.id)) {
    for (const id of group.lineIds) if (id !== lineId) next.lineIds.add(id);
  } else if (!next.lineIds.delete(lineId)) {
    next.lineIds.add(lineId);
  }
  return settle(next.groupIds, next.lineIds, groups);
}
