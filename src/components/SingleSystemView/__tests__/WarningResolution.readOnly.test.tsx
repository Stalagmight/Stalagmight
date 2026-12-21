/**
 * Warning resolution and Warnings tab read-only gating component tests:
 * - WarningResolution disables Ignore alongside measurement fixes in every
 *   read-only state (Closures Computed View, Plan/Export mode, read-only file,
 *   linked SpeleoDB read-only), clears selection across mode switches, keeps
 *   pure navigation (Go to station) working, and never double-toasts on error.
 * - DetailPanel Warnings tab disables the resolved-warning Undo button in
 *   every read-only state, shows the inline read-only notice, re-checks on
 *   invocation, and re-enables cleanly when returning to editable Raw Data View.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const ipc = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/ipc', () => ({ invokeIpc: ipc }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 56, size: 56 })),
    getTotalSize: () => count * 56,
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}));

import '../../../i18n';
import DetailPanel from '../DetailPanel';
import { WarningResolution } from '../WarningResolution';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useUIStore } from '../../../store/uiStore';
import { FILE_STATUS_CLEARED } from '../../../store/projectFileStatusActions';
import { surveyDataFromLegacy } from '../../../types/survey-data';
import { EDIT_DISABLED, READ_ONLY_EDIT_NOTICE, READ_ONLY_FILE_NOTICE } from '../../../utils/editErrors';
import { TOAST_KEYS } from '../../../utils/toastKeys';
import { warningUndoResolveTestId } from '../../../utils/testId';
import type { ProjectWarning } from '../../../types/commands';
import type { Line, Project, Shot } from '../../../types/project';
import type { Station } from '../../../types/ipc/Station';

const LINE_ID = 1;
const SHOT_ID = 101;

const shot: Shot = {
  id: SHOT_ID,
  length: 10,
  azimuth_in: 90,
  azimuth_out: 112,
  depth_in: 5,
  depth_out: 6,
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
} as Shot;

const line: Line = {
  id: LINE_ID,
  name: 'Main Line',
  color: '#336699',
  direction: 'in',
  quality: 1,
  next_shot_id: 102,
  shots: [shot],
} as unknown as Line;

const stations: Station[] = [
  {
    station_ref: { line_id: LINE_ID, station_index: 0 },
    coordinates: { x: 0, y: 0, z: -5 },
    is_zero_datum: true,
    gps_coordinates: null,
    merged_with: [],
    id: 1,
    name: '0',
  },
  {
    station_ref: { line_id: LINE_ID, station_index: 1 },
    coordinates: { x: 10, y: 0, z: -6 },
    is_zero_datum: false,
    gps_coordinates: null,
    merged_with: [],
    id: 2,
    name: '1',
  },
];

const azimuthWarning: ProjectWarning = {
  code: 'AZIMUTH_DEVIATION',
  message: 'Shot Main Line: 0 -> 1 azimuth in/out differs by 22.0°.',
  severity: 'warning',
  lineId: LINE_ID,
  shotId: SHOT_ID,
  shotIndex: 0,
  isResolved: false,
};

const resolvedAzimuthWarning: ProjectWarning = {
  ...azimuthWarning,
  isResolved: true,
};

beforeEach(() => {
  ipc.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const project = {
    file_path: '/survey.stalx',
    created_at: '2026-01-01T00:00:00Z',
    lines: [line],
    station_merges: [],
    zero_datums: [],
    loop_closures: [],
  } as unknown as Project;
  useProjectStore.setState({
    ...FILE_STATUS_CLEARED,
    project,
    databaseOpen: true,
    isDirty: false,
    stations,
    surveyData: surveyDataFromLegacy([line], stations),
    warnings: [azimuthWarning],
    stats: null,
    config: null,
  });
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local', session: null } as never);
  useUIStore.setState({
    detailPanelTab: 'warnings',
    appMode: 'survey',
    geometryMode: 'measured',
    multiSelection: [],
    toasts: [],
    geometryPreview: null,
    syntacticLevel: 'full',
    resolvedTheme: 'dark',
  } as never);
});

describe('WarningResolution read-only gating', () => {
  it('disables all fixes, Ignore, and Apply in Closures Computed View with an inline notice', () => {
    useUIStore.setState({ appMode: 'survey', geometryMode: 'closureAdjusted' } as never);

    render(
      <WarningResolution
        warning={azimuthWarning}
        line={line}
        shot={shot}
        onExit={vi.fn()}
        onResolved={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    for (const id of ['use-in', 'use-out', 'average', 'manual', 'ignore']) {
      const radio = screen.getByTestId(`warning-resolution-option-${id}`);
      expect(radio).toBeDisabled();
      expect(radio).not.toBeChecked();
    }
    expect(screen.getByTestId('warning-resolution-apply')).toBeDisabled();
    expect(screen.getByTestId('warning-resolution-readonly-notice')).toHaveTextContent(
      'Closures Computed View is read-only - switch to Raw Data View to edit.',
    );
  });

  it('disables Ignore and Apply across a live mode switch while open, and re-enables on return', async () => {
    render(
      <WarningResolution
        warning={azimuthWarning}
        line={line}
        shot={shot}
        onExit={vi.fn()}
        onResolved={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    // Editable Raw Data View: select Ignore, Apply is enabled.
    const ignoreRadio = screen.getByTestId('warning-resolution-option-ignore');
    expect(ignoreRadio).toBeEnabled();
    fireEvent.click(ignoreRadio);
    expect(ignoreRadio).toBeChecked();
    expect(screen.getByTestId('warning-resolution-apply')).toBeEnabled();

    // Switch to Closures Computed View while resolution panel stays open.
    act(() => {
      useUIStore.setState({ geometryMode: 'closureAdjusted' } as never);
    });

    await waitFor(() => {
      expect(screen.getByTestId('warning-resolution-option-ignore')).toBeDisabled();
    });
    expect(screen.getByTestId('warning-resolution-option-ignore')).not.toBeChecked();
    expect(screen.getByTestId('warning-resolution-apply')).toBeDisabled();
    expect(screen.getByTestId('warning-resolution-readonly-notice')).toBeInTheDocument();

    // Switch back to Raw Data View: controls re-enable cleanly.
    act(() => {
      useUIStore.setState({ geometryMode: 'measured' } as never);
    });

    await waitFor(() => {
      expect(screen.getByTestId('warning-resolution-option-ignore')).toBeEnabled();
    });
    expect(screen.getByTestId('warning-resolution-apply')).toBeEnabled();
    expect(screen.queryByTestId('warning-resolution-readonly-notice')).toBeNull();
  });

  it('disables Ignore on a read-only newer-format file and on a read-only SpeleoDB session', () => {
    useProjectStore.setState({ fileReadOnlyReason: 'made with a newer Stalagmight' });
    const { rerender } = render(
      <WarningResolution
        warning={azimuthWarning}
        line={line}
        shot={shot}
        onExit={vi.fn()}
        onResolved={vi.fn()}
        onSkip={vi.fn()}
      />,
    );
    expect(screen.getByTestId('warning-resolution-option-ignore')).toBeDisabled();
    expect(screen.getByTestId('warning-resolution-apply')).toBeDisabled();
    expect(screen.getByTestId('warning-resolution-readonly-notice')).toHaveTextContent(READ_ONLY_FILE_NOTICE());

    act(() => {
      useProjectStore.setState({ fileReadOnlyReason: null });
      useSpeleoStore.setState({
        projectLinkKind: 'remote',
        link: {
          permission: 'READ_AND_WRITE',
          editState: 'read-only',
          lockHolder: null,
          lockedByOther: false,
          hasUnpushedEdits: false,
          unwound: false,
          undoMode: 'full',
          remoteState: 'up_to_date',
          noAccess: false,
          serverError: null,
        },
        session: { loggedIn: true } as never,
      } as never);
    });
    rerender(
      <WarningResolution
        warning={azimuthWarning}
        line={line}
        shot={shot}
        onExit={vi.fn()}
        onResolved={vi.fn()}
        onSkip={vi.fn()}
      />,
    );
    expect(screen.getByTestId('warning-resolution-option-ignore')).toBeDisabled();
    expect(screen.getByTestId('warning-resolution-readonly-notice')).toHaveTextContent(READ_ONLY_EDIT_NOTICE());
  });

  it('shows exactly one read-only notice (no duplicate resolveFailed toast) when backend rejects Ignore', async () => {
    ipc.mockRejectedValueOnce(`${EDIT_DISABLED}: Resolve warning is disabled`);
    const onResolved = vi.fn();

    render(
      <WarningResolution
        warning={azimuthWarning}
        line={line}
        shot={shot}
        onExit={vi.fn()}
        onResolved={onResolved}
        onSkip={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('warning-resolution-option-ignore'));
    fireEvent.click(screen.getByTestId('warning-resolution-apply'));

    await waitFor(() => expect(useUIStore.getState().toasts).toHaveLength(1));
    expect(onResolved).not.toHaveBeenCalled();
    expect(useProjectStore.getState().isDirty).toBe(false);
    expect(useUIStore.getState().toasts[0]?.key).toBe(TOAST_KEYS.EDIT_DISABLED);
    expect(useUIStore.getState().toasts[0]?.message).toBe(READ_ONLY_EDIT_NOTICE());
  });

  it('keeps pure Go-to-station navigation working while read-only and disables Ignore', async () => {
    useUIStore.setState({ appMode: 'survey', geometryMode: 'closureAdjusted' } as never);
    const onExit = vi.fn();
    const junctionWarning: ProjectWarning = {
      ...azimuthWarning,
      code: 'JUNCTION_DEPTH_SPREAD',
      message: 'Junction depth spread exceeds threshold.',
    };

    render(
      <WarningResolution
        warning={junctionWarning}
        line={line}
        shot={shot}
        onExit={onExit}
        onResolved={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    expect(screen.getByTestId('warning-resolution-option-go-to-station')).toBeEnabled();
    expect(screen.getByTestId('warning-resolution-option-go-to-station')).toBeChecked();
    expect(screen.getByTestId('warning-resolution-option-ignore')).toBeDisabled();
    expect(screen.getByTestId('warning-resolution-apply')).toBeEnabled();

    fireEvent.click(screen.getByTestId('warning-resolution-apply'));
    await waitFor(() => expect(onExit).toHaveBeenCalled());
    expect(ipc).not.toHaveBeenCalled();
    expect(useProjectStore.getState().isDirty).toBe(false);
  });
});

describe('DetailPanel Warnings tab Undo read-only gating', () => {
  it('disables Undo on resolved warnings in Closures Computed View, read-only file, and linked read-only', async () => {
    useProjectStore.setState({ warnings: [resolvedAzimuthWarning] });
    useUIStore.setState({ appMode: 'survey', geometryMode: 'closureAdjusted' } as never);

    render(<DetailPanel />);

    fireEvent.click(screen.getByTestId('warnings-show-resolved-toggle'));
    const undoBtn = screen.getByTestId(warningUndoResolveTestId(resolvedAzimuthWarning));
    expect(undoBtn).toBeDisabled();
    expect(screen.getByTestId('warnings-readonly-notice')).toHaveTextContent(
      'Closures Computed View is read-only - switch to Raw Data View to edit.',
    );

    // Read-only file.
    act(() => {
      useUIStore.setState({ geometryMode: 'measured' } as never);
      useProjectStore.setState({ fileReadOnlyReason: 'made with a newer Stalagmight' });
    });
    expect(screen.getByTestId(warningUndoResolveTestId(resolvedAzimuthWarning))).toBeDisabled();
    expect(screen.getByTestId('warnings-readonly-notice')).toHaveTextContent(READ_ONLY_FILE_NOTICE());

    // Linked SpeleoDB read-only.
    act(() => {
      useProjectStore.setState({ fileReadOnlyReason: null });
      useSpeleoStore.setState({
        projectLinkKind: 'remote',
        link: {
          permission: 'READ_AND_WRITE',
          editState: 'read-only',
          lockHolder: null,
          lockedByOther: false,
          hasUnpushedEdits: false,
          unwound: false,
          undoMode: 'full',
          remoteState: 'up_to_date',
          noAccess: false,
          serverError: null,
        },
        session: { loggedIn: true } as never,
      } as never);
    });
    expect(screen.getByTestId(warningUndoResolveTestId(resolvedAzimuthWarning))).toBeDisabled();
    expect(screen.getByTestId('warnings-readonly-notice')).toHaveTextContent(READ_ONLY_EDIT_NOTICE());

    // Return to editable local Raw Data View: Undo re-enables and works.
    ipc.mockImplementation(async (command: string) => {
      if (command === 'has_unsaved_changes') return true;
      if (command === 'get_project_warnings') return [azimuthWarning];
      return undefined;
    });
    act(() => {
      useSpeleoStore.setState({ link: null, projectLinkKind: 'local' } as never);
    });
    const enabledUndo = screen.getByTestId(warningUndoResolveTestId(resolvedAzimuthWarning));
    expect(enabledUndo).toBeEnabled();
    expect(screen.queryByTestId('warnings-readonly-notice')).toBeNull();

    fireEvent.click(enabledUndo);
    await waitFor(() => {
      expect(ipc).toHaveBeenCalledWith(
        'unresolve_warning',
        { lineId: LINE_ID, shotId: SHOT_ID, warningCode: 'AZIMUTH_DEVIATION' },
        expect.anything(),
      );
    });
  });
});
