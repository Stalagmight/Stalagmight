/**
 * Issue #842 (U9): end-to-end store reactivity for CombineLinesDialog's
 * read-only check without mocking `useEditingBlocked` or the Zustand stores.
 * Switching to Closures Computed View, Plan mode, or a read-only file while
 * Combine is open must disable the Combine button immediately.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '../../../i18n';
import { useUIStore } from '../../../store/uiStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useProjectStore } from '../../../store/projectStore';
import CombineLinesDialog from '../CombineLinesDialog';

vi.mock('../DialogWrapper', () => ({
  DialogWrapper: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const combineLines = vi.fn();

const candidate = {
  line_a: 2,
  line_b: 5,
  end_a: 'end',
  end_b: 'start',
  station_a: { line_id: 2, station_index: 2 },
  station_b: { line_id: 5, station_index: 0 },
  merged: true,
  reverses: false,
  blocked_reason: null,
  blocked_keeping_a: null,
  blocked_keeping_b: null,
  shot_count_a: 2,
  shot_count_b: 2,
  comment_a: null,
  comment_b: null,
  station_name_a: null,
  station_name_b: null,
  depth_difference_m: null,
  branches: [],
  loose_ends: [],
  join_kind: 'merged',
  passing_through: [],
  repeated_shot_ids: 0,
  plan_keeping_a: {
    kept: 2,
    moving_line: null,
    kept_moves_because: null,
    moved_lines: [],
    shift_m: 0,
    torn_ties: [],
    azimuth_rotation_deg: null,
    join_offset_change_m: null,
  },
  plan_keeping_b: {
    kept: 5,
    moving_line: null,
    kept_moves_because: null,
    moved_lines: [],
    shift_m: 0,
    torn_ties: [],
    azimuth_rotation_deg: null,
    join_offset_change_m: null,
  },
};

const initialUI = useUIStore.getState();
const initialSpeleo = useSpeleoStore.getState();
const initialProject = useProjectStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  combineLines.mockResolvedValue({ success: true });
  useUIStore.setState({
    appMode: 'survey',
    geometryMode: 'measured',
    dialogData: { candidate },
  } as never);
  useSpeleoStore.setState({
    projectLinkKind: 'local',
    link: null,
  } as never);
  useProjectStore.setState({
    combineLines,
    fileReadOnlyReason: null,
    stations: [],
    surveyData: null,
    project: {
      lines: [
        { id: 2, name: 'Main-A', color: '#111111', direction: 'in', shots: [{ id: 1, length: 5 }, { id: 2, length: 5 }] },
        { id: 5, name: 'Main-B', color: '#222222', direction: 'in', shots: [{ id: 3, length: 5 }, { id: 4, length: 5 }] },
      ],
    },
  } as never);
});

afterEach(() => {
  useUIStore.setState(initialUI, true);
  useSpeleoStore.setState(initialSpeleo, true);
  useProjectStore.setState(initialProject, true);
});

describe('CombineLinesDialog live read-only reactivity (#842 U9)', () => {
  it('disables Combine when geometryMode switches to closureAdjusted while open, and re-enables on measured', () => {
    render(<CombineLinesDialog />);
    const confirm = screen.getByTestId('combine-confirm');
    expect(confirm).toBeEnabled();
    expect(screen.queryByTestId('combine-readonly-notice')).toBeNull();

    act(() => {
      useUIStore.setState({ geometryMode: 'closureAdjusted' });
    });

    expect(confirm).toBeDisabled();
    expect(screen.getByTestId('combine-readonly-notice')).toHaveTextContent('Editing is disabled in the current view.');
    fireEvent.click(confirm);
    expect(combineLines).not.toHaveBeenCalled();

    act(() => {
      useUIStore.setState({ geometryMode: 'measured' });
    });

    expect(confirm).toBeEnabled();
    expect(screen.queryByTestId('combine-readonly-notice')).toBeNull();
  });

  it('disables Combine with project notice when SpeleoDB loses write access while open', () => {
    render(<CombineLinesDialog />);
    const confirm = screen.getByTestId('combine-confirm');
    expect(confirm).toBeEnabled();

    act(() => {
      useSpeleoStore.setState({
        projectLinkKind: 'remote',
        link: {
          permission: 'READ_ONLY',
          writeLockHeld: false,
        },
      } as never);
    });

    expect(confirm).toBeDisabled();
    expect(screen.getByTestId('combine-readonly-notice')).toHaveTextContent(
      'This project is open read-only, so lines cannot be combined.',
    );
    fireEvent.click(confirm);
    expect(combineLines).not.toHaveBeenCalled();
  });
});
