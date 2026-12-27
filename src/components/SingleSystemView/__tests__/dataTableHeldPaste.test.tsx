/**
 * What happens to a held paste (#917) in Survey's data table between Paste and
 * the backend's answer: another line on screen, a refusal, the question whose
 * station a cell is. The paste closes only once all of it is written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: () => {},
  }),
}));
const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/ipc', () => ({ invokeIpc: invokeIpcMock, getErrorMessage: String }));

import '../../../i18n';
import DataTable from '../DataTable';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { usePastePreviewStore } from '../../../store/pastePreviewStore';
import { useUIStore } from '../../../store/uiStore';
import { proseToPlain } from '../../../utils/prose';
import { defaultConfig } from '../../../types/config';
import type { Line, Shot, Station } from '../../../types/project';

const shot = (id: number): Shot =>
  ({
    id, azimuth_in: 10, azimuth_out: 10, length: 5, depth_in: 1, depth_out: 2, pitch_in: null, pitch_out: null,
    left: null, right: null, up: null, down: null, comment: null, kind: 'Normal', marker_index: null, temperature: null,
  }) as Shot;
const line = (id: number, name: string, shotIds: number[]): Line =>
  ({ id, name, color: '#e53935', shots: shotIds.map(shot) }) as unknown as Line;
const LINES = [line(1, 'Main', [1, 2]), line(3, 'Side', [31])];
/** Main's stations; the last one is a junction shown as Side's. */
const STATIONS = [0, 1, 2].map((i) => ({
  id: 10 + i, name: String(i), station_ref: { line_id: 1, station_index: i }, coordinates: { x: 0, y: 0, z: i },
  is_zero_datum: false, gps_coordinates: null, merged_with: [], comment: null,
  ...(i === 2 ? { shown: { id: 30, home_line: 3, foreign: true, loop_end: false } } : {}),
})) as unknown as Station[];

let answer: (success: boolean) => void;
const executeBatch = vi.fn((_commands: unknown[]) => new Promise((resolve) => { answer = (success) => resolve({ success }); }));

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  executeBatch.mockClear();
  invokeIpcMock.mockReset();
  invokeIpcMock.mockImplementation((command: string) => Promise.resolve(command === 'get_config' ? structuredClone(defaultConfig) : undefined));
  usePastePreviewStore.setState({ held: {}, shown: null });
  useProjectStore.setState({
    config: structuredClone(defaultConfig), project: { lines: LINES, frozen_shots: [], zero_datums: [] } as never, projectOpenGeneration: 1,
    stations: STATIONS, surveyData: null, executeBatch: executeBatch as never,
    updateStationComment: (async () => ({ success: true })) as never,
  });
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
  useUIStore.setState({ ...useUIStore.getInitialState(), appMode: 'survey', geometryMode: 'measured' });
});
afterEach(() => vi.unstubAllGlobals());

const cell = (r: number, k: string) => screen.getByTestId(`grid-cell-${r}-${k}`);
const pasteOn = (target: HTMLElement, text: string) => {
  fireEvent.mouseDown(target);
  fireEvent.mouseUp(window);
  fireEvent.paste(document.querySelector('[role="grid"]')!, { clipboardData: { getData: () => text } });
};
const correct = (value: string) => {
  fireEvent.change(screen.getByTestId('grid-cell-editor'), { target: { value } });
  fireEvent.keyDown(screen.getByTestId('grid-cell-editor'), { key: 'Enter' });
};
const toasts = () => useUIStore.getState().toasts.map((t) => proseToPlain(t.message));
const strip = () => screen.queryByTestId('grid-paste-strip');
const paste = () => fireEvent.click(screen.getByTestId('grid-paste-apply'));
const show = (lineId: number, shotId: number) => act(() => useUIStore.setState({ selection: { type: 'shot', lineId, shotId } }));

describe('a held paste over shots', () => {
  it('keeps the new shots it could not add because another line came on screen', async () => {
    render(<DataTable lines={LINES} />);
    pasteOn(cell(1, 'length'), '0\n9.5');
    correct('4');
    paste();
    expect(executeBatch).toHaveBeenCalledTimes(1);
    show(3, 31);
    await act(async () => undefined);
    expect(toasts()).toEqual([]); // it may well be written in a moment
    await act(async () => answer(true));
    expect(usePastePreviewStore.getState().held['shots:1']).toBeDefined();
    expect(toasts()).toEqual(['Your paste is still open in the data table of Main. It is not saved yet.']);
    show(1, 1);
    expect(strip()).not.toBeNull();
    expect(cell(2, 'length')).toHaveTextContent('9.5');
  });

  it('says nothing about a paste that is written after the table left the screen', async () => {
    render(<DataTable lines={LINES} />);
    pasteOn(cell(0, 'length'), '0');
    correct('4');
    paste();
    show(3, 31);
    await act(async () => answer(true));
    expect(usePastePreviewStore.getState().held).toEqual({});
    expect(toasts()).toEqual([]);
  });

  it('says so when the inserted row it fills went with the line', () => {
    render(<DataTable lines={LINES} />);
    fireEvent.contextMenu(cell(0, 'length'));
    fireEvent.click(screen.getByText('Insert shot after'));
    pasteOn(cell(1, 'length'), '0');
    fireEvent.keyDown(screen.getByTestId('grid-cell-editor'), { key: 'Escape' });
    expect(cell(1, 'length')).toHaveTextContent('0');
    // No row is added while it is held.
    fireEvent.contextMenu(cell(0, 'length'));
    expect(screen.queryByText('Insert shot after')).toBeNull();
    show(3, 31);
    show(1, 1);
    expect(screen.getByTestId('grid-paste-summary')).toHaveTextContent('1 value left out: its row is gone.');
  });

  it('closes once written, with its new shots as rows', async () => {
    render(<DataTable lines={LINES} />);
    pasteOn(cell(1, 'length'), '0\n9.5');
    correct('4');
    paste();
    expect(screen.getByTestId('grid-paste-apply')).toBeDisabled();
    await act(async () => answer(true));
    expect(strip()).toBeNull();
    expect(cell(2, 'length')).toHaveTextContent('9.5');
  });
});

describe('a held paste over stations', () => {
  const comment = (i: number) => screen.getByTestId(`station-cell-1-${i}-comment`);
  const hold = () => {
    render(<DataTable lines={LINES} />);
    fireEvent.click(screen.getByTestId('data-table-view-stations'));
    // A depth (calculated) with a comment beside it, on the junction.
    act(() => useUIStore.setState({ selection: null }));
    const depth = screen.getByTestId('station-cell-1-2-_depth');
    const columns = [...document.querySelectorAll('[data-testid^="station-cell-1-2-"]')].map((c) => c.getAttribute('data-testid')!.split('-').pop());
    const gap = columns.indexOf('comment') - columns.indexOf('_depth');
    expect(gap).toBeGreaterThan(0);
    pasteOn(depth, `77${'\t'.repeat(gap)}Wet`);
    expect(strip()).not.toBeNull();
    fireEvent.click(screen.getByTestId('grid-cell-problem-keep'));
    fireEvent.keyDown(document.querySelector('[role="grid"]')!, { key: 'F9' }); // the locked cells between them too
  };

  it('stays when the question whose station it is gets a Cancel, and closes once written', async () => {
    hold();
    paste();
    expect(useUIStore.getState().activeDialog).toBe('shown-identity-edit');
    await act(async () => useUIStore.getState().closeDialog());
    expect(strip()).not.toBeNull();
    expect(comment(2)).toHaveTextContent('Wet');

    paste();
    const { onProceed } = useUIStore.getState().dialogData as { onProceed: () => void };
    await act(async () => {
      useUIStore.getState().closeDialog();
      onProceed();
    });
    expect(strip()).toBeNull();
  });

  it('follows its station when a shot goes in before it', () => {
    hold();
    act(() =>
      useProjectStore.setState({
        stations: [
          { ...STATIONS[0]!, id: 99 },
          ...STATIONS.map((s) => ({ ...s, station_ref: { line_id: 1, station_index: s.station_ref.station_index + 1 } })),
        ] as never,
      }),
    );
    expect(comment(2)).not.toHaveTextContent('Wet');
    expect(comment(3)).toHaveTextContent('Wet');
  });
});
