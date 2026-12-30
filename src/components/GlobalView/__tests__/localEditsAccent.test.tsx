/**
 * Component test (#270): the recents list accenting projects whose work exists
 * only on this computer.
 *
 * The list is otherwise purely server-derived (the lock scan), so it cannot tell a
 * project that is fully pushed from one holding hours of un-pushed survey. The
 * local states arrive from ONE `speleodb_local_project_states` call for the whole
 * list; the accent is deliberately just an accent - no "!" badge in a chooser - and
 * a failed call must simply leave the list unaccented, never break it.
 */
import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor, renderHook } from '@testing-library/react';

const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
  getErrorMessage: (_e: unknown, f?: string) => f ?? 'error',
}));

import SystemTable from '../SystemTable';
import SystemCard from '../SystemCard';
import { resolveSpeleoLock } from '../SpeleoLockBadge';
import type { RecentListItem } from '../recentListItems';
import type { ProjectMetadata } from '../../../types/project';
import type { SpeleoProjectSummary } from '../../../types/ipc.generated';
import { useSpeleoLocalStates } from '../../../hooks/useSpeleoLocalStates';
import { useSpeleoStore } from '../../../store/speleoStore';
import { UNPUSHED_ACCENT, type SpeleoLocalStateMap } from '../../../utils/speleoLocalState';
import { testIdPart } from '../../../utils/testId';

const DIRTY = 'aaaaaaaa-1111-1111-1111-111111111111';
const CLEAN = 'bbbbbbbb-2222-2222-2222-222222222222';

const project = (id: string, name: string): ProjectMetadata => ({
  name,
  location: null,
  file_path: `/p/${name}.stalx`,
  modified_at: '2026-07-26T00:00:00Z',
  line_count: 1,
  total_length: 10,
  station_count: 2,
  gps_center: null,
  gps_bounds: null,
  is_remote: true,
  speleodb_project_id: id,
});

const DIRTY_PROJECT = project(DIRTY, 'Dirty');
const CLEAN_PROJECT = project(CLEAN, 'Clean');

const STATES: SpeleoLocalStateMap = {
  [DIRTY]: {
    has_local_copy: true,
    has_unpushed_edits: true,
    last_edit_at: '2026-07-26T00:00:00Z',
    is_open: false,
    state_unknown: false,
    lock_claimed_here: false, edits_on_other_server: false,
  },
  [CLEAN]: {
    has_local_copy: true,
    has_unpushed_edits: false,
    last_edit_at: null,
    is_open: false,
    state_unknown: false,
    lock_claimed_here: false, edits_on_other_server: false,
  },
};

const ITEMS: RecentListItem[] = [
  { kind: 'available', filePath: DIRTY_PROJECT.file_path, project: DIRTY_PROJECT },
  { kind: 'available', filePath: CLEAN_PROJECT.file_path, project: CLEAN_PROJECT },
];

function renderTable(
  localStates: SpeleoLocalStateMap,
  items = ITEMS,
) {
  render(
    <SystemTable
      items={items}
      selectedProjectId={null}
      multiSelectedIds={new Set()}
      sortField="name"
      sortDirection="asc"
      remoteLocks={{ [DIRTY]: null, [CLEAN]: null }}
      remoteProjects={{ [DIRTY]: 'Dirty', [CLEAN]: 'Clean' }}
      myEmail="me@x"
      localStates={localStates}
      onSort={vi.fn()}
      onSelect={vi.fn()}
      onOpen={vi.fn()}
      onContextMenu={vi.fn()}
      onRemoveMissing={vi.fn()}
      onOpenRemote={vi.fn()}
    />,
  );
}

describe('recents local-edit accent (#270)', () => {
  it('accents only the table rows the IPC reports as having local edits', () => {
    renderTable(STATES);
    const dirtyRow = screen.getByTestId(`system-row-${testIdPart(DIRTY_PROJECT.file_path)}`);
    const cleanRow = screen.getByTestId(`system-row-${testIdPart(CLEAN_PROJECT.file_path)}`);
    expect(dirtyRow).toHaveAttribute('data-local-edits', 'true');
    expect(cleanRow).toHaveAttribute('data-local-edits', 'false');

    // The accent must sit on the row's first CELL, not the row. The table is
    // border-collapse, under which a <tr> generates no box, so a border or a
    // box-shadow set on it never paints - the accent was invisible in the table
    // view while passing a test that only checked the <tr>'s style attribute.
    const accentOf = (row: HTMLElement) =>
      row.querySelector('td')?.getAttribute('style') ?? '';
    expect(UNPUSHED_ACCENT).toBe('var(--cc-warning-text)');
    expect(accentOf(dirtyRow)).toContain('var(--cc-warning-text)');
    expect(accentOf(cleanRow)).not.toContain('var(--cc-warning-text)');
    expect(dirtyRow.getAttribute('style') ?? '').not.toContain('var(--cc-warning-text)');
  });

  it('leaves every row unaccented when the local state is unavailable', () => {
    // The graceful-degradation contract: an empty map (what a failed fetch yields)
    // must read as "no accent", never as an accent-everything or a crash.
    renderTable({});
    for (const p of [DIRTY_PROJECT, CLEAN_PROJECT]) {
      expect(screen.getByTestId(`system-row-${testIdPart(p.file_path)}`)).toHaveAttribute(
        'data-local-edits',
        'false',
      );
    }
  });

  it('accents the card grid on the same signal, with no "!" badge', () => {
    render(
      <SystemCard
        name={DIRTY_PROJECT.name}
        location={null}
        filePath={DIRTY_PROJECT.file_path}
        modifiedAt={DIRTY_PROJECT.modified_at}
        lineCount={1}
        totalLength={10}
        speleoLock={resolveSpeleoLock(DIRTY_PROJECT, {}, null, {}, STATES)}
      />,
    );
    const cardTestId = `system-card-${testIdPart(DIRTY_PROJECT.file_path)}`;
    const card = screen.getByTestId(cardTestId);
    expect(card).toHaveAttribute('data-local-edits', 'true');
    expect(card.getAttribute('style')).toContain(UNPUSHED_ACCENT);
    // No "!" badge on the card: the SpeleoDB tab is where there is an action to take.
    expect(screen.queryByTestId('speleodb-status-unpushed-badge')).not.toBeInTheDocument();
    // The mark itself carries the shared un-uploaded accent.
    expect(screen.getByTestId(`${cardTestId}-speleo-logo`)).toHaveAttribute(
      'data-tint',
      UNPUSHED_ACCENT,
    );
  });

  it('resolveSpeleoLock reports no local edits for an unlisted or unknown project', () => {
    expect(resolveSpeleoLock(CLEAN_PROJECT, {}, null, {}, STATES).hasLocalEdits).toBe(false);
    expect(resolveSpeleoLock(DIRTY_PROJECT, {}, null, {}, {}).hasLocalEdits).toBe(false);
    expect(
      resolveSpeleoLock({ is_remote: false }, {}, null, {}, STATES).hasLocalEdits,
    ).toBe(false);
  });
});

describe('useSpeleoLocalStates (#270)', () => {
  it('fetches the whole id set in ONE call, not one per project', async () => {
    invokeIpcMock.mockReset();
    invokeIpcMock.mockResolvedValue(STATES);
    const { result } = renderHook(() => useSpeleoLocalStates([DIRTY, CLEAN, DIRTY]));

    await waitFor(() => expect(result.current.loaded).toBe(true));
    const calls = invokeIpcMock.mock.calls.filter(
      (c) => c[0] === 'speleodb_local_project_states',
    );
    expect(calls).toHaveLength(1);
    expect((calls[0]?.[1] as { projectIds: string[] }).projectIds.sort()).toEqual(
      [DIRTY, CLEAN].sort(),
    );
    expect(result.current.states).toEqual(STATES);
    expect(result.current.failed).toBe(false);
  });

  it('degrades to "no states, and we know it" when the call fails', async () => {
    invokeIpcMock.mockReset();
    invokeIpcMock.mockRejectedValue(new Error('backend down'));
    const { result } = renderHook(() => useSpeleoLocalStates([DIRTY]));

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.states).toEqual({});
    // `failed` is what stops a caller reading the empty map as "everything is clean".
    expect(result.current.failed).toBe(true);
  });

  it('goes back to "checking" when the id set GROWS while mounted', async () => {
    // Only the initial state used to carry loaded:false, so the flag guarded the
    // FIRST fetch and nothing after it. An id added while mounted (a second lock
    // scan landing while the held-lock prompt is up) left `loaded` true over the OLD
    // map: the new id read as absent, i.e. clean, and HeldLockResumeDialog offered
    // an irreversible "Release write lock" for work it had never actually checked.
    invokeIpcMock.mockReset();
    // One resolver per in-flight call, so each fetch can be settled on demand.
    const pending: Array<(states: SpeleoLocalStateMap) => void> = [];
    invokeIpcMock.mockImplementation(
      () => new Promise<SpeleoLocalStateMap>((resolve) => pending.push(resolve)),
    );

    const { result, rerender } = renderHook(({ ids }: { ids: string[] }) => useSpeleoLocalStates(ids), {
      initialProps: { ids: [CLEAN] },
    });
    expect(result.current.loaded).toBe(false);
    await act(async () => pending[0]?.({ [CLEAN]: STATES[CLEAN]! }));
    expect(result.current.loaded).toBe(true);

    // The set grows: until the answer covering DIRTY arrives, callers must be told
    // we do not know yet.
    rerender({ ids: [CLEAN, DIRTY] });
    expect(result.current.loaded).toBe(false);

    await act(async () => pending[1]?.(STATES));
    expect(result.current.loaded).toBe(true);
    expect(result.current.states).toEqual(STATES);
  });

  it('re-issues the call on reload(), even for an unchanged id set', async () => {
    // The GlobalView refresh button re-scans the LOCKS; the un-pushed accent is
    // LOCAL state, which the effect keys on the id SET - so over an unchanged
    // recents list nothing re-issued it and the accent stayed at mount-time state.
    invokeIpcMock.mockReset();
    invokeIpcMock.mockResolvedValue({});
    const { result } = renderHook(() => useSpeleoLocalStates([DIRTY]));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    const callsOf = () =>
      invokeIpcMock.mock.calls.filter((c) => c[0] === 'speleodb_local_project_states').length;
    expect(callsOf()).toBe(1);

    invokeIpcMock.mockResolvedValue(STATES);
    await act(async () => {
      result.current.reload();
    });
    await waitFor(() => expect(result.current.states).toEqual(STATES));
    expect(callsOf()).toBe(2);
  });
});

describe('edits of a copy linked to another server', () => {
  const states: SpeleoLocalStateMap = { [DIRTY]: { ...STATES[DIRTY]!, edits_on_other_server: true } };
  const summaries = { [DIRTY]: { id: DIRTY } as SpeleoProjectSummary };
  const edits = (map: SpeleoLocalStateMap, listed: Record<string, SpeleoProjectSummary>) =>
    resolveSpeleoLock({ is_remote: true, speleodb_project_id: DIRTY }, {}, null, {}, map, listed).hasLocalEdits;

  it("do not mark this server's project of the same id", () => {
    expect(edits(states, summaries)).toBe(false);
    expect(edits(STATES, summaries)).toBe(true);
  });

  it('still mark a recent file of a project this server does not list', () => {
    expect(edits(states, {})).toBe(true);
  });

  it.each([['listed', summaries, 'none'], ['not listed', {}, 'unpushed']] as const)(
    'reads the same in the table: %s by this server',
    (_name, listed, marked) => {
      const summary: SpeleoProjectSummary = {
        id: DIRTY, name: 'Dirty', permission: null,
        lock_holder: null, type_tag: 'STALAGMIGHT', latest_commit_sha: null,
      };
      useSpeleoStore.setState({ remoteSummaries: listed });
      renderTable(states, [{ kind: 'remote', projectId: DIRTY, summary }]);
      expect(screen.getByTestId(`system-row-remote-${DIRTY}`)).toHaveAttribute('data-recent-accent', marked);
      act(() => useSpeleoStore.setState({ remoteSummaries: {} }));
    },
  );
});

describe('useSpeleoLocalStates and the signed-in server', () => {
  it('asks again on another server, not for another spelling of the same one', async () => {
    invokeIpcMock.mockReset();
    invokeIpcMock.mockResolvedValue({});
    const signIn = (endpoint: string) => act(() => useSpeleoStore.setState({
      session: { loggedIn: true, userEmail: 'me@caves.example', endpoint },
    }));
    signIn('https://survey.example');
    const ids = [DIRTY];
    const { result } = renderHook(() => useSpeleoLocalStates(ids));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(invokeIpcMock).toHaveBeenCalledTimes(1);
    signIn('https://SURVEY.example:443/');
    expect(result.current.loaded).toBe(true);
    expect(invokeIpcMock).toHaveBeenCalledTimes(1);
    signIn('https://other.example');
    await waitFor(() => expect(invokeIpcMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => useSpeleoStore.setState({ session: null }));
  });
});
