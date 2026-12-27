/**
 * Regression tests for #844 P6 narrowed store selectors:
 * Components that display frozen-shot state must subscribe to `frozenShots`
 * (or evaluate `s.isShotFrozen(...)` inside the selector) rather than only
 * selecting the stable `s.isShotFrozen` function reference.
 */
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
import EditShotDialog from '../../Dialogs/EditShotDialog';
import EditLineDialog from '../../Dialogs/EditLineDialog';
import DataTable from '../DataTable';
import { WarningResolution } from '../WarningResolution';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import type { Project } from '../../../types/project';
import type { ProjectWarning } from '../../../types/commands';

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const project: Project = {
  name: 'Frozen Reactivity Cave',
  file_path: '/tmp/frozen.stalx',
  lines: [
    {
      id: 1,
      name: 'Main',
      color: '#4a90e2',
      direction: 'in',
      quality: 1,
      next_shot_id: 2,
      reverse_parity: false,
      gauge_shot_uuid: null,
      gauge_neighbour_uuid: null,
      shots: [
        {
          id: 101,
          azimuth_in: 90,
          azimuth_out: 270,
          length: 10,
          depth_in: 5,
          depth_out: 5,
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
        },
      ],
    },
  ],
  station_merges: [],
  zero_datums: [],
  loop_closures: [],
} as unknown as Project;

beforeEach(() => {
  globalThis.ResizeObserver = NoopResizeObserver as unknown as typeof ResizeObserver;
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
  useProjectStore.setState({
    project,
    stations: [],
    surveyData: null,
    stationsAdjusted: null,
    surveyDataAdjusted: null,
    frozenShots: [],
    warnings: [],
    config: null,
  });
  useUIStore.setState({
    appMode: 'survey',
    geometryMode: 'measured',
    activeDialog: 'edit-shot',
    dialogData: { lineId: 1, shotId: 101 },
    selection: { type: 'line', lineId: 1 },
  });
});

describe('frozenShots selector reactivity (#844 P6)', () => {
  it('re-renders EditShotDialog when frozenShots updates in projectStore', () => {
    render(<EditShotDialog />);
    const lengthInput = screen.getByTestId('edit-shot-length-input') as HTMLInputElement;
    expect(lengthInput.disabled).toBe(false);

    act(() => {
      useProjectStore.setState({ frozenShots: [{ line_id: 1, shot_index: 0 }] });
    });
    expect(lengthInput.disabled).toBe(true);

    act(() => {
      useProjectStore.setState({ frozenShots: [] });
    });
    expect(lengthInput.disabled).toBe(false);
  });

  it('re-renders EditLineDialog frozen row state when frozenShots updates in projectStore', () => {
    useUIStore.setState({
      activeDialog: 'edit-line',
      dialogData: { lineId: 1 },
    });
    render(<EditLineDialog />);
    expect(document.querySelector('.sg-row-frozen')).toBeNull();

    act(() => {
      useProjectStore.setState({ frozenShots: [{ line_id: 1, shot_index: 0 }] });
    });
    expect(document.querySelector('.sg-row-frozen')).not.toBeNull();

    act(() => {
      useProjectStore.setState({ frozenShots: [] });
    });
    expect(document.querySelector('.sg-row-frozen')).toBeNull();
  });

  it('re-renders DataTable frozen row class when frozenShots updates in projectStore', () => {
    render(<DataTable lines={project.lines} />);
    expect(document.querySelector('.sg-row-frozen')).toBeNull();

    act(() => {
      useProjectStore.setState({ frozenShots: [{ line_id: 1, shot_index: 0 }] });
    });
    expect(document.querySelector('.sg-row-frozen')).not.toBeNull();

    act(() => {
      useProjectStore.setState({ frozenShots: [] });
    });
    expect(document.querySelector('.sg-row-frozen')).toBeNull();
  });

  it('re-renders WarningResolution frozen options when frozenShots updates in projectStore', () => {
    const line = project.lines[0]!;
    const shot = line.shots[0]!;
    const warning: ProjectWarning = {
      code: 'AZIMUTH_DEVIATION',
      severity: 'warning',
      message: 'Azimuth deviation',
      lineId: 1,
      shotId: 101,
      shotIndex: 0,
      isResolved: false,
    };
    render(
      <WarningResolution
        warning={warning}
        line={line}
        shot={shot}
        onExit={vi.fn()}
        onResolved={vi.fn()}
        onSkip={vi.fn()}
      />,
    );
    const radio = () => screen.getByTestId('warning-resolution-option-use-in') as HTMLInputElement;
    expect(radio().disabled).toBe(false);

    act(() => {
      useProjectStore.setState({ frozenShots: [{ line_id: 1, shot_index: 0 }] });
    });
    expect(radio().disabled).toBe(true);

    act(() => {
      useProjectStore.setState({ frozenShots: [] });
    });
    expect(radio().disabled).toBe(false);
  });
});
