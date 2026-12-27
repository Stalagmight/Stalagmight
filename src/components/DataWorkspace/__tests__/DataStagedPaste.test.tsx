/**
 * The parts of a staged paste that need the grid's own clipboard, the shared
 * station question or a backend that says no. The modes, the keys and what is
 * stored are in e2e-playwright/data-paste-overflow.spec.ts, the placement rules
 * in model/__tests__/stagedPaste.test.ts.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
  }),
}));
vi.mock('../../../utils/ipc', () => ({ invokeIpc: vi.fn(() => Promise.resolve(undefined)) }));
vi.mock('../../../hooks/useEditingBlocked', () => ({ useEditingBlocked: () => false, useEditingBlockedNotice: () => null, notifyIfEditingBlocked: () => false, isEditingBlockedNow: () => false }));

import '../../../i18n';
import { DataWorkspace } from '../DataWorkspace';
import { takeBackStagedPaste } from '../takeBackStagedPaste';
import { useDataWorkspaceStore } from '../store';
import { resetDataWorkspaceViewPersistenceForTests } from '../useDataWorkspaceViewPersistence';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { defaultConfig, type Config } from '../../../types/config';
import { makeData, makeProject } from './dataFixtures';

type Result = { success: boolean; shot_id?: number };
const executeBatch = vi.fn((_commands: unknown[]): Promise<Result> => Promise.resolve({ success: true }));

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  // The OS clipboard is out of reach, as in WebKitGTK: copies live in the grid.
  vi.stubGlobal('navigator', {
    ...navigator,
    clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')), readText: vi.fn().mockRejectedValue(new Error('denied')) },
  });
  resetDataWorkspaceViewPersistenceForTests();
  executeBatch.mockReset();
  executeBatch.mockResolvedValue({ success: true });
  useProjectStore.setState({
    config: structuredClone(defaultConfig) as Config,
    project: makeProject(), surveyData: makeData(), surveyDataAdjusted: null, warnings: [], frozenShots: [], executeBatch,
  } as never);
  useUIStore.setState({ toasts: [], geometryMode: 'measured', selection: null, multiSelection: [], appMode: 'data', activeDialog: null });
  useDataWorkspaceStore.setState({ ...useDataWorkspaceStore.getInitialState(), showLineHeaders: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const grid = () => document.querySelector('[role="grid"]')!;
const bar = () => screen.queryByTestId('data-paste-bar');
const commands = () => executeBatch.mock.calls[0]![0];
const key = (k: string, opts = {}) => act(async () => void fireEvent.keyDown(grid(), { key: k, ...opts }));
const pick = (from: string, to = from) => {
  fireEvent.mouseDown(screen.getByTestId(`data-cell-${from}`));
  fireEvent.mouseUp(window);
  if (to === from) return;
  fireEvent.mouseDown(screen.getByTestId(`data-cell-${to}`), { shiftKey: true });
  fireEvent.mouseUp(window);
};
const pasteAt = (cell: string, text: string) => {
  pick(cell);
  fireEvent.paste(grid(), { clipboardData: { getData: () => text } });
};
const toasts = () => useUIStore.getState().toasts.map((t) => t.message);

it('a cancelled staged cut can be pasted again; written, it empties the cells it came from in the same step', async () => {
  render(<DataWorkspace />);
  // Main's shot 1 and station 2 have a comment each: rows shot 1, st 1, shot 2, st 2.
  pick('sh-1-1-comment', 'st-1-2-comment');
  await key('x', { ctrlKey: true });
  const text = 'Entrance squeeze\n\n\nJunction';
  pasteAt('sh-1-4-comment', text);
  expect(bar()).not.toBeNull();
  // Appending adds rows to the table and takes them away again.
  await key('2');
  await key('Escape');
  expect(bar()).toBeNull();
  expect(executeBatch).not.toHaveBeenCalled();
  expect(screen.getByTestId('data-grid-cut-marquee')).toBeInTheDocument();

  pasteAt('sh-1-4-comment', text);
  await key('Enter');
  // Only what fits: shot 4 takes the first comment, station 4 a blank.
  expect(commands()).toEqual([
    { type: 'update_shot', line_id: 1, shot_id: 104, updates: { comment: 'Entrance squeeze' } },
    { type: 'update_shot', line_id: 1, shot_id: 101, updates: { comment: null } },
  ]);
  expect(executeBatch).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('data-grid-cut-marquee')).toBeNull();
});

it('a cut reading a shot cannot be without is copied, and the user hears it', async () => {
  render(<DataWorkspace />);
  pick('sh-1-1-length', 'sh-1-2-length');
  await key('x', { ctrlKey: true });
  pasteAt('sh-1-4-length', '8.3\n\n6.5');
  await key('Enter');
  // The raw value of the grid's own copy.
  expect(commands()).toEqual([{ type: 'update_shot', line_id: 1, shot_id: 104, updates: { length: 8.25 } }]);
  expect(toasts()).toEqual([expect.stringContaining('1 cut cell kept its value')]);
});

it('a write the backend refuses leaves the stage as it was, and Enter twice writes once', async () => {
  let answer: (r: Result) => void = () => undefined;
  executeBatch.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  render(<DataWorkspace />);
  pasteAt('sh-1-4-length', '1\n2');
  await key('Enter');
  await key('Enter');
  await key('Escape'); // too late to cancel
  expect(executeBatch).toHaveBeenCalledTimes(1);
  expect(takeBackStagedPaste()).toBe(false);
  expect(screen.getByTestId('data-paste-apply')).toBeDisabled();
  await act(async () => answer({ success: false }));
  expect(bar()).not.toBeNull();
  expect(screen.getByTestId('data-paste-apply')).toBeEnabled();
  await key('Enter');
  await act(async () => answer({ success: true }));
  expect(bar()).toBeNull();
});

it("a comment on another line's station asks whose it is: No keeps the stage, Yes writes the whole paste once", async () => {
  render(<DataWorkspace />);
  // Comments run on from Main's last station to Branch B's first, Main's own station 2.
  pasteAt('st-1-4-comment', 'end\nshared');
  await key('3');
  await key('Enter');
  expect(useUIStore.getState().activeDialog).toBe('shown-identity-edit');
  await act(async () => useUIStore.getState().closeDialog());
  expect(executeBatch).not.toHaveBeenCalled();
  expect(bar()).not.toBeNull();

  await key('Enter');
  const { dialogData, closeDialog } = useUIStore.getState();
  await act(async () => {
    closeDialog();
    (dialogData.onProceed as () => void)();
  });
  expect(executeBatch).toHaveBeenCalledTimes(1);
  expect(commands()).toEqual([
    { type: 'set_station_comment', station_ref: { line_id: 1, station_index: 4 }, comment: 'end' },
    { type: 'set_station_comment', station_ref: { line_id: 2, station_index: 0 }, comment: 'shared' },
  ]);
  expect(bar()).toBeNull();
});

it('digits choose with an unshifted French number row too; on a new shot they are readings', async () => {
  render(<DataWorkspace />);
  pasteAt('sh-1-4-length', '1\n2');
  await key('é', { code: 'Digit2' });
  expect(screen.getByTestId('data-paste-append')).toHaveAttribute('aria-pressed', 'true');
  pick('sh-1-4-length');
  fireEvent.mouseDown(screen.getByTestId('data-draft-cell-shot-1-azimuth'));
  fireEvent.mouseUp(window);
  await key('3');
  expect(screen.getByTestId('data-grid-cell-editor')).toHaveValue('3');
  expect(screen.getByTestId('data-paste-append')).toHaveAttribute('aria-pressed', 'true');
});

it('a filled selection that spans two lines is staged too', async () => {
  render(<DataWorkspace />);
  pick('sh-1-4-length', 'sh-2-1-length');
  fireEvent.paste(grid(), { clipboardData: { getData: () => '5' } });
  expect(executeBatch).not.toHaveBeenCalled();
  expect(screen.getByTestId('data-paste-append')).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByTestId('data-paste-announce')).toHaveTextContent('1 row falls on a line other than Main and is left out.');
  await key('3');
  await key('Enter');
  expect(commands()).toHaveLength(2);
});

it('double-clicking the fill handle stops at the end of the line', async () => {
  render(<DataWorkspace />);
  pick('sh-1-2-length');
  await act(async () => void fireEvent.doubleClick(screen.getByTestId('data-grid-fill-handle')));
  expect(commands()).toEqual([
    { type: 'update_shot', line_id: 1, shot_id: 103, updates: { length: 6.5 } },
    { type: 'update_shot', line_id: 1, shot_id: 104, updates: { length: 6.5 } },
  ]);
});

it('a value the cell already holds is not drawn as a change', async () => {
  render(<DataWorkspace />);
  pasteAt('sh-1-4-length', '7.25\t181\n1\t2');
  expect(document.querySelectorAll('.sg-cell-staged')).toHaveLength(0);
  pasteAt('sh-1-4-length', '7.25\t190\n1\t2');
  const staged = [...document.querySelectorAll('.sg-cell-staged')];
  expect(staged.map((c) => [c.querySelector('del')?.textContent, c.querySelector('ins')?.textContent])).toEqual([['181.0', '190.0']]);
});

it('a staged J or surveyor can be copied into another new shot, and after a cancel into any cell', async () => {
  useDataWorkspaceStore.setState({ hiddenColumns: useDataWorkspaceStore.getState().hiddenColumns.filter((k) => k !== 'surveyors') });
  render(<DataWorkspace />);
  const row = (kind: string, who: string) => ['1', '2', '3', '4', '', '', '', '', kind, who].join('\t');
  const copyFrom = async (cell: string) => {
    fireEvent.mouseDown(screen.getByTestId(cell));
    fireEvent.mouseUp(window);
    await key('c', { ctrlKey: true });
    return (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mock.lastCall![0] as string;
  };
  const pasteInto = (cell: string, text: string) => {
    fireEvent.mouseDown(screen.getByTestId(cell));
    fireEvent.mouseUp(window);
    fireEvent.paste(grid(), { clipboardData: { getData: () => text } });
  };
  pasteAt('sh-1-4-length', [row('', ''), row('J', 'Ana'), row('', '')].join('\n'));
  await key('2');
  pasteInto('data-draft-cell-shot-2-surveyors', await copyFrom('data-draft-cell-shot-1-surveyors'));
  const kind = await copyFrom('data-draft-cell-shot-1-kind');
  pasteInto('data-draft-cell-shot-2-kind', kind);
  expect(screen.getByTestId('data-draft-cell-shot-2-kind')).toHaveTextContent('J');
  expect(screen.getByTestId('data-draft-cell-shot-2-surveyors')).toHaveTextContent('Ana');

  await copyFrom('data-draft-cell-shot-1-kind');
  await key('Escape');
  pasteAt('sh-1-1-kind', kind);
  expect(commands()).toEqual([{ type: 'update_shot', line_id: 1, shot_id: 101, updates: { kind: 'Jump' } }]);
});

it('a cut station name is copied: a station keeps one', async () => {
  useDataWorkspaceStore.setState({ hiddenColumns: useDataWorkspaceStore.getState().hiddenColumns.filter((k) => k !== 'name') });
  render(<DataWorkspace />);
  pick('st-1-1-name', 'st-1-2-name');
  await key('x', { ctrlKey: true });
  // On another line: its own already has an A1.
  pasteAt('st-2-2-name', 'A1\n\n2');
  await key('Enter');
  expect(commands()).toEqual([{ type: 'set_station_name', station_ref: { line_id: 2, station_index: 2 }, name: 'A1' }]);
  expect(toasts()).toEqual([expect.stringContaining('1 cut cell kept its value')]);
});

it('a blank line at the end of the clipboard is a cell to empty, not a shorter paste', () => {
  render(<DataWorkspace />);
  pick('sh-1-1-left', 'sh-1-2-left');
  fireEvent.paste(grid(), { clipboardData: { getData: () => '1.5\n\n' } });
  expect(bar()).toBeNull();
  expect(commands()).toEqual([
    { type: 'update_shot', line_id: 1, shot_id: 101, updates: { left: 1.5 } },
    { type: 'update_shot', line_id: 1, shot_id: 102, updates: { left: null } },
  ]);
});
