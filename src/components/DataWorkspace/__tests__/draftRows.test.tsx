/**
 * Typing new shots into the Data grid, over the synthetic three-line survey and
 * a backend that stores a created shot the way the real one does (its place, the
 * station it adds). Keys only, except where the mouse is what is tested.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
  }),
}));
vi.mock('../../../utils/ipc', async (original) => ({ ...(await original<object>()), invokeIpc: vi.fn(() => Promise.resolve(undefined)) }));
const blocked = vi.hoisted(() => ({ value: false, notified: 0 }));
vi.mock('../../../hooks/useEditingBlocked', () => ({
  useEditingBlocked: () => blocked.value,
  isEditingBlockedNow: () => blocked.value,
  editingBlockedNoticeNow: () => (blocked.value ? 'Read-only' : null),
  useEditingBlockedNotice: () => (blocked.value ? 'Read-only' : null),
  notifyIfEditingBlocked: () => {
    if (blocked.value) blocked.notified++;
    return blocked.value;
  },
}));

vi.setConfig({ testTimeout: 20_000 });

import '../../../i18n';
import { DataWorkspace } from '../DataWorkspace';
import { useDataWorkspaceStore } from '../store';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { defaultConfig, type Config } from '../../../types/config';
import type { Line, Shot, ShotData, Station } from '../../../types/project';
import { surveyDataFromLegacy } from '../../../types/survey-data';
import { useExitConfirm } from '../../../utils/exitConfirm';
import { confirmWorkspaceDrafts, hasWorkspaceDrafts } from '../../../utils/workspaceDrafts';
import { LINES, makeProject, STATIONS } from './dataFixtures';

// ── A backend: lines and stations it stores, and the state it hands back ─────

let lines: Line[];
let stations: Station[];
let nextId: number;
/** Resolves the creates one by one when set; otherwise they answer at once. */
let gate: (() => void)[] | null;
let refuse: string | null;
/** Holds the answer back after the shot is stored and published. */
let answer: Promise<void> | null;

function publish() {
  useProjectStore.setState({ project: { ...makeProject(lines) }, surveyData: surveyDataFromLegacy(lines, stations) } as never);
}

const createShot = vi.fn(async (lineId: number, shot: ShotData, after?: number, before?: number) => {
  if (gate) await new Promise<void>((resolve) => gate!.push(resolve));
  if (refuse) return { success: false, error: refuse, warnings: [], line_ids: [] };
  const line = lines.find((l) => l.id === lineId)!;
  const at = before !== undefined ? line.shots.findIndex((s) => s.id === before) : after !== undefined ? line.shots.findIndex((s) => s.id === after) + 1 : line.shots.length;
  const id = nextId++;
  lines = lines.map((l) => (l.id !== lineId ? l : { ...l, shots: [...l.shots.slice(0, at), { ...shot, id } as Shot, ...l.shots.slice(at)] }));
  // The station it adds: before the first one, or at the end of the new shot.
  const index = at === 0 && before !== undefined ? 0 : at + 1;
  const own = stations.filter((s) => s.station_ref.line_id === lineId);
  const added = { ...own[0]!, id: 1000 + id, name: `n${id}`, merged_with: [], closures_with: [], shown: undefined, is_zero_datum: false, station_ref: { line_id: lineId, station_index: index } } as unknown as Station;
  stations = [
    ...stations.filter((s) => s.station_ref.line_id !== lineId),
    ...own.map((s) => (s.station_ref.station_index < index ? s : { ...s, station_ref: { ...s.station_ref, station_index: s.station_ref.station_index + 1 } })),
    added,
  ];
  publish();
  if (answer) await answer;
  return { success: true, error: null, warnings: [], line_ids: [], shot_id: id };
});
const updateShot = vi.fn(() => Promise.resolve({ success: true }));

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  blocked.value = false;
  blocked.notified = 0;
  lines = LINES;
  stations = STATIONS;
  nextId = 901;
  gate = null;
  refuse = null;
  answer = null;
  createShot.mockClear();
  updateShot.mockClear();
  useProjectStore.setState({ config: structuredClone(defaultConfig) as Config, warnings: [], frozenShots: [], createShot, updateShot } as never);
  publish();
  useUIStore.setState({ toasts: [], geometryMode: 'measured', selection: null, multiSelection: [], appMode: 'data', activeDialog: null });
  useDataWorkspaceStore.setState({ ...useDataWorkspaceStore.getInitialState(), showLineHeaders: true });
});
afterEach(async () => {
  // Saves go one after the other: let none of this test's hold up the next's.
  const waiting = gate ?? [];
  gate = null;
  waiting.forEach((go) => go());
  await new Promise((r) => setTimeout(r, 0));
  vi.unstubAllGlobals();
});

// ── Hands ───────────────────────────────────────────────────────────────────

const store = () => useDataWorkspaceStore.getState();
const grid = () => document.querySelector<HTMLElement>('[role="grid"]')!;
const editor = () => screen.queryByTestId('data-grid-cell-editor') as HTMLTextAreaElement | null;
const press = (key: string, init: KeyboardEventInit = {}) => void fireEvent.keyDown(editor() ?? grid(), { key, ...init });
function type(text: string) {
  if (!editor()) press(text[0]!);
  fireEvent.change(editor()!, { target: { value: text } });
}
/** `['5.5', 'Tab', ...]`: a word that is no key name is typed. */
const KEYS = new Set(['Tab', 'Enter', 'Escape', 'Insert', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowRight']);
const keys = (...all: string[]) => all.forEach((k) => (KEYS.has(k) ? press(k) : type(k)));
const click = (testId: string) => {
  const el = screen.getByTestId(testId);
  fireEvent.mouseDown(el);
  fireEvent.mouseUp(el);
};
/** The active cell as `row key / column`. */
const cursor = () => {
  const testId = document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid') ?? '';
  return `${store().activeRowKey} ${testId.replace(/^data-grid-cell-\d+-/, '')}`;
};
const drafts = () => store().drafts;
const draftRow = () => document.querySelector<HTMLElement>('.dw-row-draft');
const bar = () => screen.queryByTestId('data-draft-bar-text')?.textContent ?? null;
const lengths = (lineId: number) => lines.find((l) => l.id === lineId)!.shots.map((s) => s.length);
const settled = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

function open() {
  render(<DataWorkspace />);
  act(() => grid().focus());
}

describe('a missed shot, inside a line', () => {
  it('Insert, four readings, Enter: one create at its place, the cursor on the new shot', async () => {
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert');
    expect(cursor()).toBe(`${drafts()[0]!.key} length`);
    expect(draftRow()).toHaveTextContent('2 → 2a');
    expect(draftRow()).toHaveTextContent('draft');
    expect(bar()).toContain('New shot 2 → 2a on line Main');
    expect(bar()).toContain('Depth In 2.0 m carried from station 2');
    expect(bar()).toContain('The next shot starts at 1.0 m');

    keys('5.5', 'Tab', '258', 'Tab', 'Tab', '9.5');
    expect(createShot).not.toHaveBeenCalled();
    keys('Enter');
    await settled();
    expect(createShot).toHaveBeenCalledTimes(1);
    expect(createShot).toHaveBeenCalledWith(1, expect.objectContaining({ length: 5.5, azimuth_in: 258, azimuth_out: 258, depth_in: 2, depth_out: 9.5 }), undefined, 103);
    expect(lengths(1)).toEqual([8.25, 6.5, 5.5, 11, 7.25]);
    expect(drafts()).toEqual([]);
    expect(cursor()).toBe('sh:1:901 length');
    expect(screen.queryByTestId('data-draft-bar')).toBeNull();
    // Typing goes on from there.
    keys('Enter');
    expect(cursor()).toBe('sh:1:103 length');
  });

  it('Enter alone goes from one empty field to the next', () => {
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert', '5.5', 'Enter');
    expect(cursor()).toMatch(/azimuth$/);
    expect(bar()).toContain('Still needed: Az, Depth Out');
    keys('258', 'Enter');
    expect(cursor()).toMatch(/depth_out$/);
    expect(createShot).not.toHaveBeenCalled();
  });

  it('Insert in a filled row saves it and opens the next one after it, without waiting', async () => {
    gate = [];
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert', '1', 'Tab', '10', 'Tab', 'Tab', '3', 'Insert');
    // The first is on its way; the second already takes the keys, and goes on from it.
    expect(drafts().map((d) => d.saving)).toEqual([true, false]);
    expect(draftRow()).toHaveTextContent('saving');
    keys('2', 'Tab', '20');
    expect(bar()).toContain('New shot 2a → 2aa');
    await settled();
    act(() => gate!.shift()!());
    await settled();
    // Its row moved up into the table; what was being typed is still being typed.
    expect(editor()).toHaveValue('20');
    keys('Tab', 'Tab', '4', 'Enter');
    await settled();
    act(() => gate!.shift()!());
    await settled();
    expect(lengths(1)).toEqual([8.25, 6.5, 1, 2, 11, 7.25]);
    expect(createShot.mock.calls[1]![1]).toMatchObject({ depth_in: 3, depth_out: 4 });
    expect(cursor()).toBe('sh:1:902 length');
  });

  it('goes on from a shot that is stored before its save has answered', async () => {
    let answered = () => {};
    answer = new Promise((resolve) => (answered = resolve));
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert', '1', 'Tab', '10', 'Tab', 'Tab', '3', 'Insert');
    await settled();
    // Stored: the shot is in the table, and the next one runs from it.
    expect(lengths(1)).toEqual([8.25, 6.5, 1, 11, 7.25]);
    expect(document.querySelectorAll('.dw-row-draft')).toHaveLength(1);
    expect(bar()).toContain('New shot n901 → n901a');
    expect(bar()).toContain('Depth In 3.0 m');
    keys('2', 'Tab', '20', 'Tab', 'Tab', '4', 'Enter');
    await act(async () => answered());
    await settled();
    expect(lengths(1)).toEqual([8.25, 6.5, 1, 2, 11, 7.25]);
    expect(createShot.mock.calls[1]![1]).toMatchObject({ depth_in: 3 });
  });

  it('a value typed on while the shot is being saved is refused whole, never half', async () => {
    gate = [];
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert', '1', 'Tab', '10', 'Tab', 'Tab', '3', 'Enter');
    await settled();
    press('5');
    act(() => gate!.shift()!());
    await settled();
    expect(cursor()).toBe('sh:1:901 length');
    // The rest of "5.4": ".4" alone would replace the length just saved.
    press('.');
    press('4');
    expect(editor()).toBeNull();
    // The next value is a new one.
    keys('Tab');
    press('2');
    expect(editor()).toHaveValue('2');
  });

  it('keeps the cursor on a shot a filter hides until its save has answered', async () => {
    let answered = () => {};
    answer = new Promise((resolve) => (answered = resolve));
    act(() => store().setFilters({ conditions: [{ id: 'c', colKey: 'length', op: 'gt', value: '7' }] }));
    open();
    click('data-cell-sh-1-3-length');
    keys('Insert', '1', 'Tab', '10', 'Tab', 'Tab', '3', 'Enter');
    await settled();
    // Not on the shot below: a digit typed now must not change it.
    expect(cursor()).toBe(`${drafts()[0]!.key} length`);
    press('9');
    expect(editor()).toBeNull();
    await act(async () => answered());
    await settled();
    expect(cursor()).toBe('sh:1:901 length');
  });

  it('before a shot, before the first one, and from a station', () => {
    open();
    const place = (testId: string, key: string, init: KeyboardEventInit = {}) => {
      click(testId);
      press(key, init);
      const { place: at } = drafts()[drafts().length - 1]!;
      press('Escape');
      return at;
    };
    expect(place('data-cell-sh-1-3-length', 'ArrowUp', { altKey: true })).toEqual({ kind: 'between', after: 102, before: 103 });
    expect(place('data-cell-sh-1-3-length', 'ArrowDown', { altKey: true })).toEqual({ kind: 'between', after: 103, before: 104 });
    expect(place('data-cell-sh-1-1-length', 'ArrowUp', { altKey: true })).toEqual({ kind: 'start' });
    expect(place('data-cell-st-1-2-comment', 'Insert')).toEqual({ kind: 'between', after: 102, before: 103 });
    expect(place('data-cell-st-1-0-comment', 'Insert')).toEqual({ kind: 'start' });
    expect(place('data-cell-st-1-4-comment', 'Insert')).toEqual({ kind: 'end' });
  });
});

describe('transcribing at the end of a line', () => {
  it('Enter after the last shot was edited opens the next one; each Enter saves and opens another; an empty one ends', async () => {
    open();
    click('data-cell-sh-2-2-depth_out');
    keys('4', 'Enter');
    expect(updateShot).toHaveBeenCalledWith(2, 202, { depth_out: 4 });
    expect(drafts()[0]!.place).toEqual({ kind: 'end' });
    expect(cursor()).toMatch(/length$/);
    keys('5', 'Tab', '50', 'Tab', 'Tab', '3', 'Enter', '6', 'Tab', '60', 'Tab', 'Tab', '3.5', 'Enter');
    await settled();
    expect(lengths(2)).toEqual([4.5, 6, 5, 6]);
    expect(createShot.mock.calls.map((c) => [c[2], c[3]])).toEqual([[undefined, undefined], [undefined, undefined]]);
    expect(createShot.mock.calls[1]![1]).toMatchObject({ depth_in: 3, depth_out: 3.5 });
    // The next empty one is there, and quiet.
    expect(drafts()).toHaveLength(1);
    expect(draftRow()!.querySelector('.sg-cell-missing')).toBeNull();
    keys('Enter');
    expect(drafts()).toEqual([]);
    expect(cursor()).toBe('sh:2:902 length');
    // The other lines never got a value.
    expect(lengths(3)).toEqual([5, 3, 9]);
  });

  it('only walking down a column stops at the last shot', () => {
    open();
    click('data-cell-sh-2-1-length');
    keys('Enter');
    expect(cursor()).toBe('sh:2:202 length');
    keys('Enter');
    expect(cursor()).toBe('sh:2:202 length');
    expect(drafts()).toEqual([]);
  });

  it('a run of Tabs in the saved rows returns to the column it began in', () => {
    open();
    click('data-cell-sh-1-1-length');
    keys('9', 'Tab', '45', 'Enter');
    expect(cursor()).toBe('sh:1:102 length');
  });
});

describe('giving a row up', () => {
  it('Escape leaves the cell first, then the row, and goes back to where it was opened', () => {
    open();
    click('data-cell-sh-1-2-depth_in');
    keys('Insert', '5.5', 'Tab', '2');
    keys('Escape');
    expect(editor()).toBeNull();
    expect(drafts()).toHaveLength(1);
    keys('Escape');
    expect(drafts()).toEqual([]);
    expect(cursor()).toBe('sh:1:102 depth_in');
    expect(createShot).not.toHaveBeenCalled();
  });

  it('an untouched row goes when the cursor leaves it; one with a reading stays, and the bar leads back', async () => {
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert', 'Tab', 'Tab', 'Tab', 'ArrowUp');
    await settled();
    expect(drafts()).toEqual([]);

    click('data-cell-sh-1-2-length');
    keys('Insert', '5.5', 'Enter', 'ArrowDown');
    await settled();
    expect(drafts()).toHaveLength(1);
    expect(bar()).toContain('Unsaved shot 2 → 2a on line Main');
    // Giving it up from there leaves the cursor alone.
    const here = cursor();
    fireEvent.click(screen.getByTestId('data-draft-go-to'));
    expect(cursor()).toBe(`${drafts()[0]!.key} length`);
    keys('ArrowDown');
    fireEvent.click(screen.getByTestId('data-draft-discard'));
    expect(drafts()).toEqual([]);
    expect(cursor().split(' ')[0]).toBe(here.split(' ')[0]);
    expect(grid()).toHaveFocus();
  });

  it('after a click it waits, so a double click lands on the row it aimed at', async () => {
    open();
    click('data-cell-sh-1-1-length');
    keys('Insert');
    click('data-cell-sh-1-3-length');
    await settled();
    expect(drafts()).toHaveLength(1);
    await waitFor(() => expect(drafts()).toEqual([]), { timeout: 2000 });
    expect(cursor()).toBe('sh:1:103 length');
  });

  it('Escape on a column header menu closes the menu, not the row', () => {
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert', '5.5', 'Tab');
    fireEvent.contextMenu(screen.getAllByRole('columnheader', { name: /Az/ })[0]!);
    expect(screen.getByTestId('data-header-menu')).toBeInTheDocument();
    press('Escape');
    expect(screen.queryByTestId('data-header-menu')).toBeNull();
    expect(drafts()).toHaveLength(1);
    press('Escape');
    expect(drafts()).toEqual([]);
  });

  it('Delete empties a required cell instead of refusing', () => {
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert', '5.5', 'Tab', '20', 'Tab', 'Delete');
    expect(useUIStore.getState().toasts).toEqual([]);
    expect(bar()).toContain('Still needed: Depth In, Depth Out');
    expect(drafts()[0]!.data).toMatchObject({ length: 5.5, azimuth_in: 20 });
  });
});

describe('when it cannot be saved', () => {
  it('a refused shot comes back with everything typed, and so does the one waiting behind it', async () => {
    gate = [];
    open();
    click('data-cell-sh-2-2-length');
    keys('Insert', '5', 'Tab', '50', 'Tab', 'Tab', '3', 'Enter', '6', 'Tab', '60', 'Tab', 'Tab', '3.5', 'Enter');
    await settled();
    refuse = 'Line "Branch B" has reached the maximum of 2 shots';
    act(() => gate!.shift()!());
    await settled();
    expect(createShot).toHaveBeenCalledTimes(1);
    expect(lengths(2)).toEqual([4.5, 6]);
    expect(drafts().map((d) => [d.data.length, d.saving])).toEqual([[5, false], [6, false], [undefined, false]]);
  });

  it('after a refusal the row above is saved first, so each shot lands where its row is', async () => {
    gate = [];
    open();
    click('data-cell-sh-1-1-length');
    act(() => press('ArrowUp', { altKey: true }));
    keys('5', 'Tab', '50', 'Tab', '1', 'Tab', '3', 'Insert', '6', 'Tab', '60', 'Tab', 'Tab', '4', 'Tab');
    await settled();
    refuse = 'too long';
    act(() => gate!.shift()!());
    await settled();
    refuse = null;
    gate = null;
    createShot.mockClear();
    const [first, second] = drafts();
    act(() => store().requestFocus({ rowKey: second!.key, takeFocus: true }));
    keys('Enter');
    expect(cursor()).toBe(`${first!.key} length`);
    expect(createShot).not.toHaveBeenCalled();
    expect(useUIStore.getState().toasts.map((t) => t.message)).toContain('Save the new shot above it first.');
    keys('Enter');
    await settled();
    act(() => store().requestFocus({ rowKey: second!.key, takeFocus: true }));
    keys('Enter');
    await settled();
    expect(lengths(1).slice(0, 3)).toEqual([5, 6, 8.25]);
  });

  it('a waiting shot whose neighbours went is given up aloud, not kept out of sight', async () => {
    gate = [];
    open();
    click('data-cell-sh-2-1-length');
    keys('Insert', '5', 'Tab', '50', 'Tab', 'Tab', '3', 'Enter');
    await settled();
    lines = lines.filter((l) => l.id !== 2);
    stations = stations.filter((s) => s.station_ref.line_id !== 2);
    act(() => publish());
    refuse = 'gone';
    act(() => gate!.shift()!());
    await settled();
    expect(drafts()).toEqual([]);
    expect(useUIStore.getState().toasts.map((t) => t.message)).toContain('The new shot was discarded: the shots beside it are gone.');
  });

  it('keys do nothing but say why while editing is blocked, and the menu offers no change', () => {
    blocked.value = true;
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert');
    expect(drafts()).toEqual([]);
    expect(blocked.notified).toBe(1);
    fireEvent.contextMenu(screen.getByTestId('data-row-sh-1-2'));
    expect(screen.queryByTestId('data-ctx-insert-after')).toBeNull();
    expect(screen.queryByTestId('data-ctx-edit-line')).toBeNull();
    expect(screen.getByTestId('data-ctx-show-on-map')).toBeInTheDocument();
  });

  it('a row left open when editing is blocked keeps its readings and locks', () => {
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert', '5.5', 'Tab');
    blocked.value = true;
    act(() => publish());
    expect(draftRow()).toHaveTextContent('5.5');
    expect(screen.getByTestId('data-draft-save')).toBeDisabled();
    press('7');
    expect(editor()).toBeNull();
    expect(drafts()[0]!.data.length).toBe(5.5);
  });
});

describe('undo beside a draft', () => {
  const undoLast = (id: number) => {
    lines = lines.map((l) => ({ ...l, shots: l.shots.filter((s) => s.id !== id) }));
    stations = stations.filter((s) => s.id !== 1000 + id);
    act(() => publish());
  };

  it('the next shot of a run stays at the end and takes the depth of the shot that is last now', async () => {
    open();
    click('data-cell-sh-2-2-length');
    keys('Insert', '5', 'Tab', '50', 'Tab', 'Tab', '3', 'Enter');
    await settled();
    expect(bar()).toContain('Depth In 3.0 m');
    undoLast(901);
    expect(drafts()).toHaveLength(1);
    expect(bar()).toContain('New shot 2 → 3');
    expect(bar()).toContain('Depth In 2.0 m');
    keys('Enter');
    expect(cursor()).toBe('sh:2:202 length');
  });

  it('the cursor on an undone shot stays in its place, not at the top of the table', async () => {
    open();
    click('data-cell-sh-3-1-length');
    keys('Insert', '5', 'Tab', '50', 'Tab', 'Tab', '3', 'Enter');
    await settled();
    expect(cursor()).toBe('sh:3:901 length');
    undoLast(901);
    expect(cursor()).toMatch(/^sh:3:30[12] length$/);
  });

  it('a draft goes with its line, and says so when something was typed', () => {
    open();
    click('data-cell-sh-2-2-length');
    keys('Insert', '5', 'Tab');
    lines = lines.filter((l) => l.id !== 2);
    stations = stations.filter((s) => s.station_ref.line_id !== 2);
    act(() => publish());
    expect(drafts()).toEqual([]);
    expect(useUIStore.getState().toasts.map((t) => t.message)).toEqual(['The new shot was discarded: the shots beside it are gone.']);
  });
});

describe('filters, sorting and columns', () => {
  it('a sorted table goes back to survey order first and says so', () => {
    act(() => useDataWorkspaceStore.setState({ sort: { colKey: 'length', dir: 'asc' } }));
    open();
    click('data-cell-sh-3-2-length');
    keys('Insert');
    expect(store().sort).toBeNull();
    expect(useUIStore.getState().toasts.map((t) => t.message)).toEqual(['Back to survey order to add the shot.']);
    expect(drafts()[0]!.place).toEqual({ kind: 'between', after: 302, before: 303 });
    expect(cursor()).toBe(`${drafts()[0]!.key} length`);
  });

  it('sorting hides an unfinished row, and the bar brings it back', () => {
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert', '5.5', 'Tab');
    act(() => store().setSort({ colKey: 'length', dir: 'asc' }));
    expect(draftRow()).toBeNull();
    fireEvent.click(screen.getByTestId('data-draft-go-to'));
    expect(store().sort).toBeNull();
    expect(cursor()).toBe(`${drafts()[0]!.key} length`);
  });

  it('in a sorted table Enter follows the order that is shown, across lines', () => {
    act(() => useDataWorkspaceStore.setState({ sort: { colKey: 'length', dir: 'asc' } }));
    open();
    click('data-cell-sh-3-2-length'); // 3 m, then Branch B's 4.5 m
    keys('Enter');
    expect(cursor()).toBe('sh:2:201 length');
  });

  it('a saved shot the filters hide is shown all the same', async () => {
    act(() => store().setFilters({ conditions: [{ id: 'c', colKey: 'length', op: 'gt', value: '7' }] }));
    open();
    click('data-cell-sh-1-3-length');
    keys('Insert', '1', 'Tab', '10', 'Tab', 'Tab', '3', 'Enter');
    await settled();
    expect(cursor()).toBe('sh:1:901 length');
    expect(screen.getByTestId('data-row-revealed-sh-1-4')).toBeInTheDocument();
    // In a run the cursor is on the next row already: the saved one shows too.
    click('data-cell-sh-1-5-length');
    keys('Insert', '2', 'Tab', '10', 'Tab', 'Tab', '3', 'Enter');
    await settled();
    expect(screen.getByTestId('data-row-revealed-sh-1-6')).toBeInTheDocument();
  });

  it('shows a hidden column a new shot needs, only while it is open', () => {
    act(() => useDataWorkspaceStore.setState({ hiddenColumns: ['azimuth', 'azimuth_in', 'azimuth_out', 'depth_out'] }));
    open();
    expect(screen.queryByTestId('data-grid-header-azimuth')).toBeNull();
    click('data-cell-sh-1-2-length');
    keys('Insert', '1', 'Enter');
    expect(cursor()).toMatch(/azimuth$/);
    keys('Escape');
    expect(screen.queryByTestId('data-grid-header-azimuth')).toBeNull();
    expect(store().hiddenColumns).toEqual(['azimuth', 'azimuth_in', 'azimuth_out', 'depth_out']);
  });

  it('pastes a row of readings into the draft, and refuses several', () => {
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert');
    const paste = (text: string) => fireEvent.paste(grid(), { clipboardData: { getData: () => text } });
    paste('1\t10\t2\t3\n4\t40\t5\t6');
    expect(useUIStore.getState().toasts.map((t) => t.message)).toEqual(['Nothing pasted. A new shot takes one row.']);
    expect(drafts()[0]!.data).toEqual({});
    paste('1\t10\t2\t3');
    expect(drafts()[0]!.data).toMatchObject({ length: 1, azimuth_in: 10, depth_in: 2, depth_out: 3 });
    expect(updateShot).not.toHaveBeenCalled();
  });
});

describe('the menus', () => {
  const texts = () => screen.getAllByRole('menuitem').map((el) => el.textContent);
  const dialog = () => ({ name: useUIStore.getState().activeDialog, data: useUIStore.getState().dialogData });

  it('a line header offers line actions and no cell actions', () => {
    open();
    fireEvent.contextMenu(screen.getByTestId('data-line-header-2'));
    expect(texts()).toEqual([
      'Add shots at endIns / Alt+Down', 'Edit Line...', 'Move to section...',
      'Show on map', 'Open in Survey', 'Copy row name', 'Filter to this line', 'Collapse line', 'Delete Line...',
    ]);
    fireEvent.click(screen.getByTestId('data-ctx-add-shots'));
    expect(drafts()[0]).toMatchObject({ lineId: 2, place: { kind: 'end' } });
    expect(cursor()).toBe(`${drafts()[0]!.key} length`);
    expect(grid()).toHaveFocus();
  });

  it('opens Edit Line, Delete Line and the section list from the header', () => {
    open();
    const pick = (id: string) => {
      fireEvent.contextMenu(screen.getByTestId('data-line-header-2'));
      fireEvent.click(screen.getByTestId(id));
    };
    pick('data-ctx-edit-line');
    expect(dialog()).toMatchObject({ name: 'edit-line', data: { lineId: 2 } });
    pick('data-ctx-delete-line');
    expect(dialog()).toMatchObject({ name: 'confirm-delete', data: { type: 'line', lineId: 2 } });
    pick('data-ctx-move-to-section');
    const menu = screen.getByTestId('data-section-menu');
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByTestId('data-section-menu')).toBeNull();
    expect(grid()).toHaveFocus();
  });

  it('has a button on the header that opens the same menu', () => {
    open();
    fireEvent.click(screen.getByTestId('data-line-more-3'));
    fireEvent.click(screen.getByTestId('data-ctx-add-shots'));
    expect(drafts()[0]).toMatchObject({ lineId: 3, place: { kind: 'end' } });
  });

  it('a shot starts with Insert before and after, and offers Delete', () => {
    open();
    fireEvent.contextMenu(screen.getByTestId('data-row-sh-1-2'));
    const all = texts();
    expect(all.slice(0, 3)).toEqual(['Insert shot beforeAlt+Up', 'Insert shot afterIns / Alt+Down', 'Edit Line...']);
    expect(screen.getByTestId('data-grid-context-delete-rows')).toBeEnabled();
    fireEvent.click(screen.getByTestId('data-ctx-insert-before'));
    expect(drafts()[0]!.place).toEqual({ kind: 'between', after: 101, before: 102 });
  });

  it('an unsaved row can be saved or discarded from its menu', async () => {
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert', '1', 'Tab', '10', 'Tab', 'Tab', '3', 'Tab');
    fireEvent.contextMenu(draftRow()!.querySelector('[role="gridcell"]')!);
    expect(screen.getAllByText('Discard shot')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('data-ctx-draft-save'));
    await settled();
    expect(lengths(1)).toEqual([8.25, 6.5, 1, 11, 7.25]);
  });

  it('opens from the keyboard on the active row', () => {
    open();
    click('data-cell-sh-1-2-length');
    press('F10', { shiftKey: true });
    expect(screen.getByTestId('data-ctx-insert-before')).toHaveFocus();
  });
});

describe('leaving', () => {
  it('an unfinished shot outlives a switch to another mode; an untouched one does not', () => {
    const { unmount } = render(<DataWorkspace />);
    click('data-cell-sh-1-2-length');
    keys('Insert', '5.5', 'Tab');
    unmount();
    expect(drafts()).toHaveLength(1);
    const again = render(<DataWorkspace />);
    expect(draftRow()).toHaveTextContent('5.5');
    keys('Escape');
    keys('Insert');
    expect(drafts()).toHaveLength(1);
    again.unmount();
    expect(drafts()).toEqual([]);
  });

  it('whoever closes the project is asked first, when something was typed', async () => {
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert');
    expect(hasWorkspaceDrafts()).toBe(false);
    keys('5.5', 'Tab');
    expect(hasWorkspaceDrafts()).toBe(true);
    // Signing out leaves the project open.
    expect(hasWorkspaceDrafts({ signedOut: true })).toBe(false);
    const leaving = confirmWorkspaceDrafts();
    expect(useExitConfirm.getState().request?.message).toContain('a new shot in the Data table');
    act(() => useExitConfirm.getState().request!.answer(true));
    expect(await leaving).toBe(true);
    expect(drafts()).toEqual([]);
  });

  it('closing the project drops it', () => {
    open();
    click('data-cell-sh-1-2-length');
    keys('Insert', '5.5', 'Tab');
    act(() => store().resetForProject());
    expect(drafts()).toEqual([]);
  });
});
