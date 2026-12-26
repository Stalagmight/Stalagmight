/** How the line scope reads on the Lines button and its filter chip. */
import type { TFunction } from 'i18next';
import { formatNumber } from '../../../i18n/format';
import type { DataModelCtx, LineScope } from '../types';
import { elideMiddle } from '../model/elideMiddle';
import { resolveScope, type LineGroup } from '../model/lineScope';

/** Names spelled out before "+N". */
const NAMES_SHOWN = 2;

export function groupName(t: TFunction, group: LineGroup): string {
  return group.section?.name ?? t('caveSections.unassigned');
}

/** "5 lines". */
export function lineCountText(t: TFunction, count: number): string {
  return t('dataWorkspace.status.lines', { count, countFormatted: formatNumber(count) });
}

/** The one group a scope consists of; undefined for any other scope. `group`
 *  is null when its Section no longer exists. */
export function soleGroup(scope: LineScope | null, groups: readonly LineGroup[]): { group: LineGroup | null } | undefined {
  if (!scope || scope.groupIds.length !== 1 || scope.lineIds.length > 0) return undefined;
  return { group: groups.find((g) => g.id === scope.groupIds[0]) ?? null };
}

/** "Section 03 (5 lines)", "Section 03, Section 04 +2 (18 lines)", "All but
 *  Section 05 (45 lines)", "Lines: Main, Side". With `room`, the names share
 *  that many graphemes, each giving way in its middle. */
export function scopeText(
  t: TFunction,
  ctx: DataModelCtx,
  scope: LineScope,
  groups: readonly LineGroup[],
  room = Infinity,
): string {
  const { groupIds, lineIds } = scope;
  const lineNames = lineIds.map((id) => ctx.lineNames.get(id) ?? String(id));
  const list = (names: readonly string[]) => {
    const each = Math.floor(room / Math.min(names.length, NAMES_SHOWN));
    const shown = names.slice(0, NAMES_SHOWN).map((name) => elideMiddle(name, each)).join(', ');
    const more = names.length - NAMES_SHOWN;
    return more > 0 ? t('dataToolbar.chips.namesMore', { names: shown, count: more }) : shown;
  };
  if (groupIds.length === 0) {
    return lineIds.length === 0 ? t('dataToolbar.chips.linesNone') : t('dataToolbar.chips.lines', { names: list(lineNames) });
  }
  const lines = lineCountText(t, resolveScope(scope, ctx.project).shown.size);
  const out = groups.filter((g) => !groupIds.includes(g.id));
  // One Section switched off in a longer list: say which, not the other nine.
  if (lineIds.length === 0 && out.length === 1 && groups.length > NAMES_SHOWN + 1) {
    return t('dataToolbar.chips.scope', { names: t('dataToolbar.chips.allBut', { name: list([groupName(t, out[0]!)]) }), lines });
  }
  const groupNames = groupIds.map((id) => {
    const group = groups.find((g) => g.id === id);
    return group ? groupName(t, group) : t('dataToolbar.lines.deletedSection');
  });
  return t('dataToolbar.chips.scope', { names: list([...groupNames, ...lineNames]), lines });
}
