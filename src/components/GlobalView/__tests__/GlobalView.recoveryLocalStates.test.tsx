import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMetadata } from '../../../types/project';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }));

const fetchSpeleoLocalStates = vi.fn();
vi.mock('../../../utils/speleoLocalState', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/speleoLocalState')>()),
  fetchSpeleoLocalStates: (...args: unknown[]) => fetchSpeleoLocalStates(...args),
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
  fetchSpeleoLocalStates.mockResolvedValue({
    [SPELEO_ID]: { has_local_edits: false, state_unknown: false },
  });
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
  it('re-fetches SpeleoDB local states for unchanged project IDs when invalidateGeometry runs', async () => {
    render(<GlobalView />);

    // Initial mount fetches once for the linked project ID.
    await waitFor(() => expect(fetchSpeleoLocalStates).toHaveBeenCalledTimes(1));
    expect(fetchSpeleoLocalStates).toHaveBeenLastCalledWith([SPELEO_ID]);

    // After repair/restore sets unpushed_edits on disk, invalidateGeometry bumps
    // invalidationVersion -> GlobalView reloads local states even though the ID set did not change.
    fetchSpeleoLocalStates.mockResolvedValueOnce({
      [SPELEO_ID]: { has_local_edits: true, state_unknown: false },
    });
    act(() => {
      useGlobalViewStore.getState().invalidateGeometry(LINKED_PATH);
    });

    await waitFor(() => expect(fetchSpeleoLocalStates).toHaveBeenCalledTimes(2));
    expect(fetchSpeleoLocalStates).toHaveBeenLastCalledWith([SPELEO_ID]);
  });
});
