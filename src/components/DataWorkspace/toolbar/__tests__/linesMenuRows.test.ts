import { describe, expect, it } from 'vitest';
import { lineGroups, type LineGroup } from '../../model/lineScope';
import { makeProject } from '../../model/__tests__/fixtures';
import { hitsIn, linesMenuRows } from '../linesMenuRows';

const pad = (n: number) => String(n).padStart(2, '0');
/** Ten Sections of five lines ("Traverse 01" ...), but 49 and 50 in none. */
const sections = Array.from({ length: 10 }, (_, i) => ({ id: 101 + i, name: `Section ${pad(i + 1)}`, color: '#123456' }));
const lines = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, ...(i < 48 ? { section: 101 + Math.floor(i / 5) } : {}) }));
const names = { group: (g: LineGroup) => g.section?.name ?? 'Unassigned', line: (id: number) => `Traverse ${pad(id)}` };
const groups = lineGroups(makeProject(lines, sections));

const show = (query: string, toggled = new Map<number, boolean>(), gs = groups) =>
  linesMenuRows(gs, names, query, toggled).map((r) =>
    r.kind === 'line' ? `${'  '.repeat(r.level - 1)}${names.line(r.lineId)}` : `${r.open ? 'v' : '>'} ${names.group(r.group)}${r.hits === null ? '' : ` (${r.hits})`}`,
  );

describe('linesMenuRows', () => {
  it('starts as the closed Sections and Unassigned: 11 rows, not 50', () => {
    const rows = show('');
    expect(rows).toHaveLength(11);
    expect(rows[0]).toBe('> Section 01');
    expect(rows[10]).toBe('> Unassigned');
    expect(show('', new Map([[110, true]])).slice(9)).toEqual(['v Section 10', '  Traverse 46', '  Traverse 47', '  Traverse 48', '> Unassigned']);
  });

  it('finds a Section by name first, with all its lines, then the lines that match elsewhere', () => {
    expect(show('03')).toEqual([
      'v Section 03', '  Traverse 11', '  Traverse 12', '  Traverse 13', '  Traverse 14', '  Traverse 15',
      'v Section 01 (1)', '  Traverse 03',
    ]);
  });

  it('lists many Sections found by name closed', () => {
    expect(show('SECTION')).toHaveLength(10);
    expect(show(' section ').every((r) => r.startsWith('>'))).toBe(true);
  });

  it('finds the unassigned lines by that word', () => {
    expect(show('unass')).toEqual(['v Unassigned', '  Traverse 49', '  Traverse 50']);
  });

  it('what the user opened or closed wins over the search', () => {
    expect(show('03', new Map([[103, false]]))[0]).toBe('> Section 03');
    expect(show('section', new Map([[103, true]]))).toHaveLength(15);
  });

  it('is the flat list without Sections', () => {
    const flat = lineGroups(makeProject([{ id: 1 }, { id: 2 }, { id: 12 }]));
    expect(show('', new Map(), flat)).toEqual(['Traverse 01', 'Traverse 02', 'Traverse 12']);
    expect(show('2', new Map(), flat)).toEqual(['Traverse 02', 'Traverse 12']);
    expect(show('unassigned', new Map(), flat)).toEqual([]);
  });

  it('gives nothing when nothing matches', () => {
    expect(show('zzz')).toEqual([]);
  });
});

describe('hitsIn', () => {
  it('finds every place, ignoring case', () => {
    expect(hitsIn('Section 03 - 03', '03')).toEqual([[8, 10], [13, 15]]);
    expect(hitsIn('Upper level', ' UPP ')).toEqual([[0, 3]]);
    expect(hitsIn('Upper level', '')).toEqual([]);
  });
});
