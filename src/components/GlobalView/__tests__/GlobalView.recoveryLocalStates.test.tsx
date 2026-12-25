import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMetadata } from '../../../types/project';
import type { SpeleoLocalStateMap } from '../../../utils/speleoLocalState';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }));

const fetchSpeleoLocalStates = vi.fn<(projectIds: string[]) => Promise<SpeleoLocalStateMap>>();
vi.mock('../../../utils/speleoLocalState', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/speleoLocalState')>()),
  fetchSpeleoLocalStates: (ids: string[]) => fetchSpeleoLocalStates(ids),
}));

const invokeIpc = vi.fn();
vi.mock('../../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ipc')>()),
  invokeIpc: (...args: unknown[]) => invokeIpc(...args),
}));

import '../../../i18n';
import GlobalView from '../GlobalView';
import { useGlobalViewStore } from '../../../store/globalViewStore';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoCacheStore } from '../../../store/speleoCacheStore';
import { useSpeleoStore } from '../../../store/speleoStore';

const LINKED_PATH = '/caves/linked.stalx';
const SPELEO_ID = 'speleo-proj-1';

const linkedRecent: ProjectMetadata = {
  name: 'Linked Cave',
  location: 'Yucatan',
  file_path: LINKED_PATH,
  modified_at: '2026-11-21T12:00:00.000Z',
  line_count: 2,
  station_count: 4,
  total_length: 40,
  gps_center: null,
  gps_bounds: null,
  is_remote: false,
  speleodb_project_id: SPELEO_ID,
};

function makeLocalState(hasUnpushedEdits: boolean): SpeleoLocalStateMap {
  return {
    [SPELEO_ID]: {
      has_local_copy: true,
      has_unpushed_edits: hasUnpushedEdits,
      last_edit_at: hasUnpushedEdits ? '2026-11-21T12:05:00.000Z' : null,
      is_open: false,
      state_unknown: false,
      lock_claimed_here: false, edits_on_other_server: false,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  invokeIpc.mockImplementation(async (command: string) => {
    if (command === 'list_recent_projects') return [linkedRecent];
    if (command === 'speleodb_cached_projects') return [];
    return undefined;
  });
  fetchSpeleoLocalStates.mockResolvedValue(makeLocalState(false));
  useProjectStore.setState({
    recentProjects: [linkedRecent],
    loadRecentProjects: vi.fn(async () => {}),
    config: null,
  } as never);
  useSpeleoCacheStore.setState({
    copies: [],
    loaded: true,
    refresh: vi.fn(async () => []),
  });
  useSpeleoStore.setState({
    session: null,
    remoteLocks: {},
    remoteProjects: {},
    remoteSummaries: {},
    scanLocksOnOpen: vi.fn(async () => {}),
  } as never);
  useGlobalViewStore.setState({
    generation: 0,
    fileGenerations: new Map(),
    invalidationVersion: 0,
    geometryStates: new Map(),
    geometryData: new Map(),
    selectedSystemIds: new Set(),
  });
});

describe('GlobalView SpeleoDB local-state refresh after recovery invalidation', () => {
  it('re-fetches SpeleoDB local states and updates the card accent on invalidateGeometry, but not on clearGeometryCache', async () => {
    render(<GlobalView />);

    const cardTestId = `system-card-${encodeURIComponent(LINKED_PATH)}`;
    await waitFor(() => expect(fetchSpeleoLocalStates).toHaveBeenCalledTimes(1));
    expect(fetchSpeleoLocalStates).toHaveBeenLastCalledWith([SPELEO_ID]);
    await waitFor(() =>
      expect(screen.getByTestId(cardTestId)).toHaveAttribute('data-local-edits', 'false'),
    );

    // clearGeometryCache (entering single-system view) must NOT re-fetch local states.
    act(() => {
      useGlobalViewStore.getState().clearGeometryCache();
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchSpeleoLocalStates).toHaveBeenCalledTimes(1);

    // After repair/restore writes unpushed_edits on disk, invalidateGeometry bumps
    // invalidationVersion -> GlobalView reloads local states and updates the card accent.
    fetchSpeleoLocalStates.mockResolvedValueOnce(makeLocalState(true));
    act(() => {
      useGlobalViewStore.getState().invalidateGeometry(LINKED_PATH);
    });

    await waitFor(() => expect(fetchSpeleoLocalStates).toHaveBeenCalledTimes(2));
    expect(fetchSpeleoLocalStates).toHaveBeenLastCalledWith([SPELEO_ID]);
    await waitFor(() =>
      expect(screen.getByTestId(cardTestId)).toHaveAttribute('data-local-edits', 'true'),
    );
  });
});
