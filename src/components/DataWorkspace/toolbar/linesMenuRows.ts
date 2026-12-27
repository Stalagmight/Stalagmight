/**
 * The rows of the Lines menu below "All lines": the Sections (and Unassigned)
 * with their lines, or the flat list of lines in a project without Sections.
 * Pure: the search, its order and what starts open are unit-tested here.
 */
import type { GroupId } from '../../SingleSystemView/sectionsTree';
import type { LineGroup } from '../model/lineScope';

export type LinesMenuRow =
  | {
      kind: 'group';
      key: string;
      group: LineGroup;
      open: boolean;
      /** How many of its lines match, when its own name does not. */
      hits: number | null;
    }
  | { kind: 'line'; key: string; lineId: number; group: LineGroup; level: 1 | 2 };

/** Search ignores case. */
const fold = (text: string) => text.toLocaleLowerCase();

/** Where `query` occurs in `text`, as [start, end) pairs. */
export function hitsIn(text: string, query: string): [number, number][] {
  const needle = fold(query.trim());
  const hay = fold(text);
  // A character whose lower case has another length would shift the offsets.
  if (needle === '' || hay.length !== text.length) return [];
  const out: [number, number][] = [];
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
    out.push([at, at + needle.length]);
  }
  return out;
}

/**
 * The rows for `query`. Groups are closed until opened (`toggled`), so the
 * menu starts as a short list of Sections. A search lists what matches: first
 * the groups it names, with all their lines, then the groups that only hold
 * matching lines, with just those. A group found by name opens by itself only
 * when it is the one so found (or holds matching lines): "section" lists ten
 * names, not every line of the cave.
 */
export function linesMenuRows(
  groups: readonly LineGroup[],
  names: { group: (group: LineGroup) => string; line: (lineId: number) => string },
  query: string,
  toggled: ReadonlyMap<GroupId, boolean>,
): LinesMenuRow[] {
  const q = fold(query.trim());
  const matching = (group: LineGroup) => group.lineIds.filter((id) => fold(names.line(id)).includes(q));
  const lineRow = (group: LineGroup, lineId: number, level: 1 | 2): LinesMenuRow => ({
    kind: 'line',
    key: `line:${lineId}`,
    lineId,
    group,
    level,
  });
  if (!groups.some((g) => g.section !== null)) {
    return groups.flatMap((g) => matching(g).map((id) => lineRow(g, id, 1)));
  }

  const rows: LinesMenuRow[] = [];
  const push = (group: LineGroup, lineIds: readonly number[], openByDefault: boolean, hits: number | null) => {
    const open = toggled.get(group.id) ?? openByDefault;
    rows.push({ kind: 'group', key: `group:${group.id}`, group, open, hits });
    if (open) for (const id of lineIds) rows.push(lineRow(group, id, 2));
  };
  if (q === '') {
    for (const g of groups) push(g, g.lineIds, false, null);
    return rows;
  }
  const found = groups.map((group) => ({ group, named: fold(names.group(group)).includes(q), hits: matching(group) }));
  const named = found.filter((f) => f.named);
  for (const f of named) push(f.group, f.group.lineIds, named.length === 1 || f.hits.length > 0, null);
  for (const f of found) if (!f.named && f.hits.length > 0) push(f.group, f.hits, true, f.hits.length);
  return rows;
}
