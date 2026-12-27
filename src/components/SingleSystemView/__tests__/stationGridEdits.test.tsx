/**
 * A paste, fill or range clear over the stations grid is one commit (review
 * finding ui-2). Its edits on foreign slots and loop ends share ONE
 * whose-station prompt, which lists each such station and the lines the edit
 * changes it on; the native edits of the same commit wait for the answer.
 * Going on sends every edit in one batch; Cancel drops them all. A lone edit
 * keeps the single-station prompt.
 *
 * Injection (333e24ac5): the grid had no onBatchEdit, so each cell opened its
 * own prompt (only the last survived, one dialog at a time) while the native
 * cells were sent at once; the Playwright case in stations-grid.spec.ts
 * shows it end to end. Here, dropping the hold (sending the native edits
 * before the prompt) fails "holds the native edits".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const invokeIpc = vi.fn();
vi.mock('../../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ipc')>()),
  invokeIpc: (...args: unknown[]) => invokeIpc(...args),
}));

import '../../../i18n';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import ShownIdentityEditDialog from '../../Dialogs/ShownIdentityEditDialog';
import { commitStationGridEdits, planStationGridEdits, type StationGridEdit } from '../stationGridEdits';
import type { Station } from '../../../types/project';
import { accessibleText } from '../../../test/accessibleText';

const MAIN = 1;
const SIDE = 2;
const slot = (line_id: number, station_index: number) => ({ line_id, station_index });
const station = (ref: ReturnType<typeof slot>, id: number, extra: Partial<Station> = {}): Station =>
  ({ station_ref: ref, id, name: String(ref.station_index), merged_with: [], ...extra }) as Station;

/** Side's rows: 0 is a foreign slot of Main's 3, 1 is native, 2 a loop end
 *  shown as Main / 1. */
const ROWS: Station[] = [
  station(slot(SIDE, 0), 13, { name: '3', shown: { id: 13, home_line: MAIN, foreign: true, loop_end: false } }),
  station(slot(SIDE, 1), 21),
  station(slot(SIDE, 2), 22, {
    name: '1',
    shown: { id: 11, home_line: MAIN, foreign: true, loop_end: true, loop_closure: 5n },
  }),
];

const setStationName = vi.fn();
const updateStationComment = vi.fn();
const closeDialog = vi.fn();
const executeBatch = vi.fn();
const actions = { setStationName, updateStationComment, executeBatch };

beforeEach(() => {
  vi.clearAllMocks();
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
  setStationName.mockResolvedValue({ success: true });
  updateStationComment.mockResolvedValue({ success: true });
  executeBatch.mockResolvedValue({ success: true });
  invokeIpc.mockImplementation(async (_cmd: string, args: { stationRef: { station_index: number } }) =>
    args.stationRef.station_index === 0
      ? { station: slot(SIDE, 0), node: 13, shown: { id: 13, name: '3', home_line: MAIN }, lines: [MAIN, SIDE], foreign: true }
      : {
          station: slot(SIDE, 2),
          node: 22,
          shown: { id: 11, name: '1', home_line: MAIN },
          lines: [MAIN, SIDE],
          foreign: true,
          loop_closure: 5n,
        },
  );
  useProjectStore.setState({
    project: { lines: [{ id: MAIN, name: 'Main', shots: [] }, { id: SIDE, name: 'Side', shots: [] }] },
    surveyData: null,
    stations: ROWS,
    setStationName,
    updateStationComment,
  } as never);
});

const paste = (col: string, values: Array<string | null>) =>
  values.map((value, row) => ({ row, colKey: col, value }));

describe('planning a grid commit', () => {
  it('keeps the order, marks the slots that ask, and drops the no-ops', () => {
    const planned = planStationGridEdits(
      [...paste('comment', ['Arch', 'Wet', 'Low']), { row: 1, colKey: 'name', value: ' 1 ' }, { row: 9, colKey: 'name', value: 'X' }],
      ROWS,
    );
    expect(planned).toEqual([
      { stationRef: slot(SIDE, 0), kind: 'comment', value: 'Arch', ask: true },
      { stationRef: slot(SIDE, 1), kind: 'comment', value: 'Wet', ask: false },
      { stationRef: slot(SIDE, 2), kind: 'comment', value: 'Low', ask: true },
      // " 1 " is the row's own name, trimmed: no rename.
    ]);
  });
});

describe('committing a grid commit', () => {
  const comments = () => planStationGridEdits(paste('comment', ['Arch', 'Wet', 'Low']), ROWS);
  const prompt = () => useUIStore.getState().dialogData as { edits?: StationGridEdit[]; onProceed: () => void };
  const commit = (edits: StationGridEdit[]) => commitStationGridEdits(edits, actions)!;
  beforeEach(() => {
    useUIStore.setState({ ...useUIStore.getInitialState(), appMode: 'survey', geometryMode: 'measured' });
  });

  it('holds the native edits behind ONE prompt listing every asking station', async () => {
    const { asked, written } = commit(comments());
    expect(asked).toBe(true);
    expect(useUIStore.getState().activeDialog).toBe('shown-identity-edit');
    expect(prompt().edits!.map((e) => e.stationRef.station_index)).toEqual([0, 1, 2]);
    expect(executeBatch).not.toHaveBeenCalled();
    const { onProceed } = prompt();
    useUIStore.getState().closeDialog();
    onProceed();
    // One batch: one undo step, written whole or not at all.
    expect(await written).toBe(true);
    expect(executeBatch.mock.calls).toEqual([[
      ['Arch', 'Wet', 'Low'].map((comment, i) => ({ type: 'set_station_comment', station_ref: slot(SIDE, i), comment })),
    ]]);
  });

  it('says it was not written after Cancel, and after a refusal', async () => {
    const { written } = commit(comments());
    useUIStore.getState().closeDialog();
    expect(await written).toBe(false);
    expect(executeBatch).not.toHaveBeenCalled();
    executeBatch.mockResolvedValue({ success: false });
    const native = planStationGridEdits([{ row: 1, colKey: 'comment', value: 'Wet' }, { row: 1, colKey: 'name', value: 'S1' }], ROWS);
    expect(await commit(native).written).toBe(false);
  });

  // RS-FX8, N6: it says whether it asked, so the grid keeps its cursor on
  // the edited cell while the prompt is open.
  it('a lone edit keeps the single-station prompt and its own command', async () => {
    const { asked, written } = commit(planStationGridEdits([{ row: 0, colKey: 'name', value: 'J' }], ROWS));
    expect(asked).toBe(true);
    expect(prompt()).toMatchObject({ stationRef: slot(SIDE, 0), kind: 'name', value: 'J' });
    prompt().onProceed();
    expect(await written).toBe(true);
    expect(setStationName).toHaveBeenCalledWith(slot(SIDE, 0), 'J');
    expect(executeBatch).not.toHaveBeenCalled();
  });

  it('native edits only: sent at once, in order; nothing to send is no commit', async () => {
    const { asked, written } = commit(planStationGridEdits([{ row: 1, colKey: 'comment', value: 'Wet' }, { row: 1, colKey: 'name', value: 'S1' }], ROWS));
    expect(asked).toBe(false);
    expect(useUIStore.getState().activeDialog).toBeNull();
    expect(await written).toBe(true);
    expect(executeBatch.mock.calls[0]![0]).toEqual([
      { type: 'set_station_comment', station_ref: slot(SIDE, 1), comment: 'Wet' },
      { type: 'set_station_name', station_ref: slot(SIDE, 1), name: 'S1' },
    ]);
    expect(commitStationGridEdits([], actions)).toBeNull();
  });
});

describe('the batch prompt', () => {
  const onProceed = vi.fn();
  function open(edits: StationGridEdit[]) {
    useUIStore.setState({
      activeDialog: 'shown-identity-edit',
      appMode: 'survey',
      geometryMode: 'measured',
      closeDialog,
      dialogData: { edits, onProceed },
    } as never);
    render(<ShownIdentityEditDialog />);
  }

  it('lists each station other lines show and the lines it changes on; going on sends everything', async () => {
    open(planStationGridEdits(paste('comment', ['Arch', 'Wet', 'Low']), ROWS));
    expect(screen.getByTestId('shown-identity-batch-lead')).toHaveTextContent(
      '2 stations this edit changes are shown on other lines too:',
    );
    // RS-PROSE: each row draws its slot, stations and lines as prose pills
    // and reads as plain text wrote it.
    await waitFor(() =>
      expect(accessibleText(screen.getByTestId('shown-identity-batch-row-0'))).toBe(
        'On Side, 3 belongs to Main. The edit changes it on Main and Side.',
      ),
    );
    expect(accessibleText(screen.getByTestId('shown-identity-batch-row-1'))).toBe(
      'On Side, 1 is shown as Main / 1 through a loop closure. The edit changes it on Main and Side.',
    );
    const pills = (el: Element) => [...el.querySelectorAll('.sh-ppill')].map((p) => p.getAttribute('data-prose-kind'));
    expect(pills(screen.getByTestId('shown-identity-batch-row-0'))).toEqual(['line', 'station', 'line', 'line', 'line']);
    expect(pills(screen.getByTestId('shown-identity-batch-row-1'))).toEqual(['line', 'station', 'station', 'line', 'line']);
    expect(screen.getByTestId('shown-identity-prompt-proceed')).toHaveTextContent('Apply all 3 edits');
    expect(onProceed).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('shown-identity-prompt-proceed'));
    });
    expect(onProceed).toHaveBeenCalledTimes(1);
    expect(closeDialog.mock.invocationCallOrder[0]).toBeLessThan(onProceed.mock.invocationCallOrder[0]!);
  });

  it('Cancel drops every edit of the commit', async () => {
    open(planStationGridEdits(paste('comment', ['Arch', 'Wet', 'Low']), ROWS));
    fireEvent.click(screen.getByTestId('shown-identity-prompt-cancel'));
    expect(closeDialog).toHaveBeenCalled();
    expect(onProceed).not.toHaveBeenCalled();
  });
});
