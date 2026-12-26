/**
 * Edit Line opened over the Data table: it starts at the shot it was opened
 * from, and Data goes on from the last shot that was added in it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
  }),
}));
vi.mock('../../../utils/ipc', async (original) => ({ ...(await original<object>()), invokeIpc: vi.fn(() => Promise.resolve(undefined)) }));

import '../../../i18n';
import EditLineDialog from '../EditLineDialog';
import { useDataWorkspaceStore } from '../../DataWorkspace/store';
import { makeProject } from '../../DataWorkspace/__tests__/dataFixtures';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useUIStore } from '../../../store/uiStore';

const createShot = vi.fn((_line: number, _shot: unknown, _after?: number, _before?: number) =>
  Promise.resolve({ success: true, error: null, warnings: [], line_ids: [], shot_id: 900 + createShot.mock.calls.length }));

beforeEach(() => {
  createShot.mockClear();
  useProjectStore.setState({ project: makeProject(), warnings: [], frozenShots: [], createShot, isShotFrozen: () => false } as never);
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' } as never);
  useUIStore.setState({ geometryMode: 'measured' });
  useDataWorkspaceStore.setState(useDataWorkspaceStore.getInitialState());
});

const open = (appMode: 'data' | 'survey', data: Record<string, unknown>) => {
  useUIStore.setState({ appMode, activeDialog: 'edit-line', dialogData: data });
  render(<EditLineDialog />);
};
const active = () => document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid');
const type = (text: string, then: string) => {
  fireEvent.keyDown(document.querySelector('[role="grid"]')!, { key: text[0]! });
  const editor = screen.getByTestId('shot-editor-cell-editor');
  fireEvent.change(editor, { target: { value: text } });
  fireEvent.keyDown(editor, { key: then });
};

describe('Edit Line over Data', () => {
  it('starts at the shot it was opened from', () => {
    open('data', { lineId: 1, shotId: 103 });
    expect(active()).toMatch(/^shot-editor-cell-2-/);
  });

  it('types into the row that was inserted, and gives Data the shot to go on from', async () => {
    open('data', { lineId: 1, shotId: 102 });
    fireEvent.contextMenu(screen.getByTestId('shot-cell-1-length'));
    fireEvent.click(screen.getByTestId('shot-editor-context-insert-above'));
    expect(active()).toBe('shot-editor-cell-1-length');
    type('5', 'Tab');
    type('45', 'Tab');
    type('1', 'Tab');
    type('2', 'Enter');
    fireEvent.click(screen.getByTestId('edit-line-save'));
    await waitFor(() => expect(createShot).toHaveBeenCalledTimes(1));
    expect(createShot.mock.calls[0]![1]).toMatchObject({ length: 5, azimuth_in: 45, depth_in: 1, depth_out: 2 });
    expect(createShot.mock.calls[0]![3]).toBe(102);
    await waitFor(() => expect(useDataWorkspaceStore.getState().focusRequest).toMatchObject({ rowKey: 'sh:1:901', colKey: 'length', takeFocus: true }));
  });

  it('leaves Data alone from Survey', async () => {
    open('survey', { lineId: 1 });
    expect(active()).toMatch(/^shot-editor-cell-0-/);
    fireEvent.contextMenu(screen.getByTestId('shot-cell-3-length'));
    fireEvent.click(screen.getByTestId('shot-editor-context-insert-below'));
    type('5', 'Tab');
    type('45', 'Tab');
    type('1', 'Tab');
    type('2', 'Enter');
    fireEvent.click(screen.getByTestId('edit-line-save'));
    await waitFor(() => expect(useUIStore.getState().activeDialog).toBeNull());
    expect(createShot).toHaveBeenCalledTimes(1);
    expect(useDataWorkspaceStore.getState().focusRequest).toBeNull();
  });
});
