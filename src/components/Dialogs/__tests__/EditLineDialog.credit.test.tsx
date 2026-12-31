/**
 * Edit Line's survey credit: the union of the shots' people (partial pills
 * for someone on only some shots), the date or its per-shot range, a pending
 * edit that Save sends as ONE editShotCredit on the line - never per
 * keystroke - and dirty tracking that counts a name still being typed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
    measureElement: vi.fn(),
  }),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }));

import '../../../i18n';
import EditLineDialog from '../EditLineDialog';
import { useUIStore } from '../../../store/uiStore';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import type { CommandResult, CreditEdit, CreditTargets, SurveyCredit } from '../../../types/ipc.generated';
import type { Project, Line, Shot, LineUpdates } from '../../../types/project';

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const ok = { success: true, warnings: [], error: null, line_ids: [1] } as CommandResult;
const editShotCredit = vi.fn(async (_t: CreditTargets, _e: CreditEdit) => ok);
const updateLine = vi.fn(async (_id: number, _u: LineUpdates) => ok);

function shot(id: number, credit: SurveyCredit): Shot {
  return {
    id,
    azimuth_in: 90,
    azimuth_out: 90,
    length: 5,
    depth_in: 1,
    depth_out: 2,
    pitch_in: null,
    pitch_out: null,
    left: null,
    right: null,
    up: null,
    down: null,
    comment: null,
    kind: 'Normal',
    marker_index: null,
    temperature: null,
    credit,
  } as Shot;
}

const ann = { name: 'Ann Diver' };
const bo = { name: 'Bo Lead' };

function seed(dates: Array<string | null>) {
  const line = {
    id: 1,
    name: 'Main',
    color: '#336699',
    direction: 'in',
    quality: 1,
    next_shot_id: 104,
    shots: [
      shot(101, { surveyors: [ann, bo], explorers: [], date: dates[0] ?? null }),
      shot(102, { surveyors: [ann], explorers: [bo], date: dates[1] ?? null }),
      shot(103, { surveyors: [ann], explorers: [], date: dates[2] ?? null }),
    ],
  } as unknown as Line;
  useProjectStore.setState({
    project: { lines: [line], station_merges: [], zero_datums: [], loop_closures: [] } as unknown as Project,
    config: null,
    editShotCredit,
    updateLine,
    isShotFrozen: () => false,
  });
}

const tid = (id: string) => screen.getByTestId(id);
const qid = (id: string) => screen.queryByTestId(id);

function typePerson(field: 'surveyors' | 'explorers', name: string, enter = true) {
  const input = tid(`line-${field}-input`) as HTMLInputElement;
  fireEvent.change(input, { target: { value: name } });
  if (enter) fireEvent.keyDown(input, { key: 'Enter' });
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', NoopResizeObserver);
  editShotCredit.mockClear();
  updateLine.mockClear();
  useUIStore.setState({ dialogData: { lineId: 1 }, appMode: 'survey', geometryMode: 'measured', closeDialog: vi.fn() });
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
});

describe('Edit Line survey credit', () => {
  // Credit lives on shots, and Save sends it to the line's shots: with
  // none, typed people and a date would be dropped silently. The fields are
  // disabled instead, with a hint.
  it('disables the credit fields of a line with no shots, with a hint', () => {
    seed([]);
    const project = useProjectStore.getState().project!;
    useProjectStore.setState({
      project: { ...project, lines: [{ ...project.lines[0]!, shots: [] }] },
    });
    render(<EditLineDialog />);
    expect(tid('line-credit-no-shots')).toHaveTextContent('Add a shot to record who surveyed it.');
    expect(qid('line-surveyors-input')).toBeNull();
    expect(qid('line-explorers-input')).toBeNull();
    // The rest of the line stays editable.
    expect((tid('line-name-input') as HTMLInputElement).disabled).toBe(false);
  });

  it('shows no hint when the line has shots', () => {
    seed([null, null, null]);
    render(<EditLineDialog />);
    expect(qid('line-credit-no-shots')).toBeNull();
    expect(qid('line-surveyors-input')).not.toBeNull();
  });

  it('shows the union of the shots, with partial pills', () => {
    seed(['2026-03-02', '2026-03-02', '2026-03-02']);
    render(<EditLineDialog />);
    expect(tid('line-surveyors-pill-0-label')).toHaveTextContent('Ann Diver');
    expect(tid('line-surveyors-pill-0').dataset.partial).toBeUndefined();
    expect(tid('line-surveyors-pill-1').dataset.partial).toBe('true');
    expect(tid('line-surveyors-pill-1-count')).toHaveTextContent('1/3');
    expect(tid('line-explorers-pill-0-count')).toHaveTextContent('1/3');
    expect((tid('line-date-input') as HTMLInputElement).value).toBe('2026-03-02');
  });

  it('promotes one long stored person across two shots without adding a shortened pill', async () => {
    seed([]);
    const stored = { name: 'x'.repeat(300), email: 'y'.repeat(300) };
    const project = useProjectStore.getState().project!;
    const shots = [
      shot(101, { surveyors: [], explorers: [], date: null }),
      shot(102, { surveyors: [stored], explorers: [], date: null }),
    ];
    useProjectStore.setState({ project: { ...project, lines: [{ ...project.lines[0]!, shots }] } });
    render(<EditLineDialog />);
    fireEvent.click(tid('line-surveyors-pill-0-promote'));
    expect(tid('line-surveyors-pill-0').dataset.partial).toBeUndefined();
    expect(qid('line-surveyors-pill-1')).toBeNull();
    await act(async () => { fireEvent.click(tid('edit-line-save')); });
    expect(editShotCredit).toHaveBeenCalledWith({ type: 'line', line_id: 1 }, { add_surveyors: [stored] });
  });

  it('applies adds, removes and promotes as ONE editShotCredit on Save', async () => {
    seed([null, null, null]);
    render(<EditLineDialog />);
    typePerson('surveyors', 'Cy Cave');
    fireEvent.click(tid('line-surveyors-pill-0-remove')); // Ann off every shot
    fireEvent.click(tid('line-explorers-pill-0-promote')); // Bo on every shot
    expect(editShotCredit).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(tid('edit-line-save'));
    });
    // Nothing else changed, so no line update: Save is this one credit edit.
    expect(updateLine).not.toHaveBeenCalled();
    expect(editShotCredit).toHaveBeenCalledTimes(1);
    expect(editShotCredit).toHaveBeenCalledWith(
      { type: 'line', line_id: 1 },
      { add_surveyors: [{ name: 'Cy Cave' }], remove_surveyors: [ann], add_explorers: [bo] },
    );
  });

  it('shows a person just added at the end, beside the input', () => {
    seed([null, null, null]);
    // Bo first appears on the SECOND shot, so a person added to every shot
    // would sort before Bo by first appearance.
    const project = useProjectStore.getState().project!;
    const line = project.lines[0]!;
    useProjectStore.setState({
      project: {
        ...project,
        lines: [
          {
            ...line,
            shots: line.shots.map((s, i) => ({
              ...s,
              credit: { surveyors: i === 1 ? [ann, bo] : [ann], explorers: [], date: null },
            })),
          },
        ],
      },
    });
    render(<EditLineDialog />);
    typePerson('surveyors', 'Cy Cave');
    const labels = screen.getAllByTestId(/^line-surveyors-pill-\d+-label$/).map((el) => el.textContent);
    // On every shot now, which by first appearance would put Cy before Bo.
    expect(labels).toEqual(['Ann Diver', 'Bo Lead', 'Cy Cave']);
  });

  it('sends no credit edit when only the name changed', async () => {
    seed([null, null, null]);
    render(<EditLineDialog />);
    fireEvent.change(tid('line-name-input'), { target: { value: 'Renamed' } });
    await act(async () => {
      fireEvent.click(tid('edit-line-save'));
    });
    expect(updateLine).toHaveBeenCalled();
    expect(editShotCredit).not.toHaveBeenCalled();
  });

  it('blocks metadata and date changes when a typed explorer exceeds the shot limit', async () => {
    seed([]);
    const project = useProjectStore.getState().project!;
    const surveyors = Array.from({ length: 512 }, (_, i) => ({ name: `Diver ${i}` }));
    const full = shot(101, { surveyors, explorers: [], date: '2026-03-01' });
    const executeBatch = vi.fn(async () => ok);
    useProjectStore.setState({
      project: { ...project, lines: [{ ...project.lines[0]!, shots: [full] }] },
      executeBatch,
    });
    render(<EditLineDialog />);
    fireEvent.change(tid('line-name-input'), { target: { value: 'Renamed' } });
    fireEvent.change(tid('line-date-input'), { target: { value: '2026-03-02' } });
    fireEvent.keyDown(tid('line-date-input'), { key: 'Enter' });
    tid('line-explorers-input').focus();
    typePerson('explorers', 'Explorer', false);
    await act(async () => {
      fireEvent.click(tid('edit-line-save'));
    });
    expect(screen.getByRole('alert')).toHaveTextContent('512 surveyors and explorers combined');
    expect(tid('edit-line-save')).toBeDisabled();
    expect(executeBatch).not.toHaveBeenCalled();
    expect(updateLine).not.toHaveBeenCalled();
    expect(editShotCredit).not.toHaveBeenCalled();
    expect(useUIStore.getState().closeDialog).not.toHaveBeenCalled();

    fireEvent.click(tid('line-surveyors-pill-0-remove'));
    expect(tid('edit-line-save')).toBeEnabled();
    expect(tid('line-date-input')).toHaveValue('2026-03-02');
    expect(tid('line-explorers-pill-0-label')).toHaveTextContent('Explorer');

    typePerson('explorers', 'Another explorer');
    fireEvent.click(tid('edit-line-reset-credit'));
    expect(tid('edit-line-save')).toBeEnabled();
    expect(tid('line-date-input')).toHaveValue('2026-03-01');
    expect(tid('line-name-input')).toHaveValue('Renamed');
    expect(qid('line-explorers-pill-0-label')).toBeNull();
  });

  it('commits a name still being typed when Save is pressed', async () => {
    seed([null, null, null]);
    render(<EditLineDialog />);
    const input = tid('line-explorers-input') as HTMLInputElement;
    input.focus();
    typePerson('explorers', 'Dee Deep', false);
    await act(async () => {
      fireEvent.click(tid('edit-line-save'));
    });
    expect(editShotCredit).toHaveBeenCalledWith({ type: 'line', line_id: 1 }, { add_explorers: [{ name: 'Dee Deep' }] });
  });

  it('asks before discarding a credit change or a name still being typed', () => {
    seed([null, null, null]);
    const { unmount } = render(<EditLineDialog />);
    typePerson('surveyors', 'Half typ', false);
    fireEvent.click(tid('edit-line-dialog-close'));
    expect(qid('dirty-dialog-discard')).not.toBeNull();
    unmount();

    render(<EditLineDialog />);
    fireEvent.click(tid('edit-line-dialog-close'));
    expect(qid('dirty-dialog-discard')).toBeNull();
  });

  it('shows a per-shot date range read-only until "Set for all shots"', async () => {
    seed(['2026-03-02', '2026-04-11', null]);
    render(<EditLineDialog />);
    expect(tid('line-date-input-mixed')).toHaveTextContent('2026-03-02 - 2026-04-11, 1 shot undated');
    expect(qid('line-date-input')).toBeNull();
    fireEvent.click(tid('line-date-input-set-all'));
    fireEvent.change(tid('line-date-input'), { target: { value: '2026-05-01' } });
    fireEvent.keyDown(tid('line-date-input'), { key: 'Enter' });
    // Back to per-shot dates is offered while the new date is pending.
    expect(tid('line-date-input-reset')).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(tid('edit-line-save'));
    });
    expect(editShotCredit).toHaveBeenCalledWith({ type: 'line', line_id: 1 }, { set_date: '2026-05-01' });
  });

  it('takes a date still being typed when Save is pressed', async () => {
    seed(['2026-03-02', '2026-03-02', '2026-03-02']);
    render(<EditLineDialog />);
    const date = tid('line-date-input') as HTMLInputElement;
    date.focus();
    fireEvent.change(date, { target: { value: '2026-04-01' } });
    fireEvent.change(date, { target: { value: '2026-04-11' } });
    await act(async () => {
      fireEvent.click(tid('edit-line-save'));
    });
    expect(editShotCredit).toHaveBeenCalledTimes(1);
    expect(editShotCredit).toHaveBeenCalledWith({ type: 'line', line_id: 1 }, { set_date: '2026-04-11' });
  });
});
