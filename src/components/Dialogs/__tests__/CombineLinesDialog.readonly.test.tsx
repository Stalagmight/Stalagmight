/**
 * End-to-end store reactivity for CombineLinesDialog's read-only check without
 * mocking `useEditingBlocked` or the Zustand stores. Switching to Closures
 * Computed View, Plan mode, a read-only file, or a SpeleoDB read-only link
 * while Combine is open must disable the Combine button immediately.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '../../../i18n';
import { useUIStore } from '../../../store/uiStore';
import { useSpeleoStore, type SpeleoLinkState } from '../../../store/speleoStore';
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

function makeSpeleoLink(editState: SpeleoLinkState['editState']): SpeleoLinkState {
  return {
    permission: 'READ_AND_WRITE',
    editState,
    lockHolder: editState === 'editing' ? 'diver@example.com' : null,
    lockedByOther: false,
    hasUnpushedEdits: false,
    unwound: false,
    undoMode: 'full',
    remoteState: 'up_to_date',
    noAccess: false,
    serverError: null,
  };
}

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

describe('CombineLinesDialog live read-only reactivity', () => {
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

  it('disables Combine when appMode switches to plan while open', () => {
    render(<CombineLinesDialog />);
    const confirm = screen.getByTestId('combine-confirm');
    expect(confirm).toBeEnabled();

    act(() => {
      useUIStore.setState({ appMode: 'plan' });
    });

    expect(confirm).toBeDisabled();
    expect(screen.getByTestId('combine-readonly-notice')).toHaveTextContent('Editing is disabled in the current view.');
    fireEvent.click(confirm);
    expect(combineLines).not.toHaveBeenCalled();
  });

  it('disables Combine with project notice when SpeleoDB transitions from editing to read-only while open', () => {
    useSpeleoStore.setState({
      projectLinkKind: 'remote',
      link: makeSpeleoLink('editing'),
    });

    render(<CombineLinesDialog />);
    const confirm = screen.getByTestId('combine-confirm');
    expect(confirm).toBeEnabled();
    expect(screen.queryByTestId('combine-readonly-notice')).toBeNull();

    act(() => {
      useSpeleoStore.setState({
        projectLinkKind: 'remote',
        link: makeSpeleoLink('read-only'),
      });
    });

    expect(confirm).toBeDisabled();
    expect(screen.getByTestId('combine-readonly-notice')).toHaveTextContent(
      'This project is open read-only, so lines cannot be combined.',
    );
    fireEvent.click(confirm);
    expect(combineLines).not.toHaveBeenCalled();
  });

  it('disables Combine with project notice when fileReadOnlyReason is set while open', () => {
    render(<CombineLinesDialog />);
    const confirm = screen.getByTestId('combine-confirm');
    expect(confirm).toBeEnabled();

    act(() => {
      useProjectStore.setState({ fileReadOnlyReason: 'Unsupported newer schema feature' });
    });

    expect(confirm).toBeDisabled();
    expect(screen.getByTestId('combine-readonly-notice')).toHaveTextContent(
      'This project is open read-only, so lines cannot be combined.',
    );
    fireEvent.click(confirm);
    expect(combineLines).not.toHaveBeenCalled();
  });
});
