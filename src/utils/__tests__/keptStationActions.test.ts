/**
 * RS 7, U-P2-7: the one-click actions (the "Also on" detach button, the
 * context menu's single Remove Closure, the Closures section's remove, the
 * warning resolution's remove) open their dialog whenever the preview says
 * something comes back or a name would repeat; otherwise they act at once.
 * Injection: acting without the preview fails every "opens" case.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeIpc = vi.fn();
vi.mock('../ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ipc')>()),
  invokeIpc: (...args: unknown[]) => invokeIpc(...args),
}));

import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import { useSpeleoStore } from '../../store/speleoStore';
import { detachLineAsking, detachNeedsDialog, removalNeedsDialog, removeClosureAsking } from '../keptStationActions';
import type { DetachLinePreview } from '../../types/ipc/DetachLinePreview';

const MAIN = { line_id: 1, station_index: 3 };
const SIDE = { line_id: 2, station_index: 0 };
const unmergeStationPair = vi.fn();
const removeLoopClosure = vi.fn();
const openDialog = vi.fn();

const preview = (extra: Partial<DetachLinePreview> = {}): DetachLinePreview => ({
  name: '3',
  station_id: 60,
  restored: false,
  kept: false,
  lines: [],
  together: [],
  rest_choices: [],
  collisions: [],
  shown_elsewhere: [],
  comments_hidden: [],
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  // A local project in Survey mode: editing is not blocked (the actions
  // re-check the gate after their preview, ui-5).
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
  unmergeStationPair.mockResolvedValue({ success: true });
  removeLoopClosure.mockResolvedValue({ success: true });
  useProjectStore.setState({
    unmergeStationPair,
    removeLoopClosure,
    stations: [],
    project: { lines: [], loop_closures: [{ id: 5n, station_a: MAIN, station_b: SIDE }] },
  } as never);
  useUIStore.setState({ openDialog } as never);
});

describe('detachNeedsDialog', () => {
  it('asks when something comes back, comes off together, changes name or comment, or collides', () => {
    expect(detachNeedsDialog(preview())).toBe(false);
    expect(detachNeedsDialog(preview({ restored: true }))).toBe(true);
    expect(detachNeedsDialog(preview({ kept: true }))).toBe(true);
    expect(detachNeedsDialog(preview({ together: [4] }))).toBe(true);
    expect(detachNeedsDialog(preview({ shown_before: { id: 8, name: '8' } }))).toBe(true);
    expect(
      detachNeedsDialog(
        preview({
          shown_elsewhere: [
            {
              station: { line_id: 1, station_index: 3 },
              before: { id: 13, name: '3', home_line: 1 },
              after: { id: 21, name: '1', home_line: 2 },
            },
          ],
        }),
      ),
    ).toBe(true);
    expect(
      detachNeedsDialog(
        preview({
          comments_hidden: [{ id: 13, name: '3', home_line: 1, comment: 'White line' }],
        }),
      ),
    ).toBe(true);
    expect(
      detachNeedsDialog(
        preview({
          lines: [
            { line_id: 1, name: '3', station_id: 3, comes_off: false, joined_with: [] },
            { line_id: 2, name: '3', station_id: 60, comes_off: true, joined_with: [] },
          ],
        }),
        { id: 3, name: '3' },
      ),
    ).toBe(false);
    expect(
      detachNeedsDialog(
        preview({
          lines: [
            { line_id: 1, name: '3', station_id: 3, comes_off: false, joined_with: [] },
            { line_id: 2, name: 'E1', station_id: 60, comes_off: true, joined_with: [] },
          ],
        }),
        { id: 17, name: 'E1' },
      ),
    ).toBe(true);
    expect(
      detachNeedsDialog(
        preview({
          lines: [
            { line_id: 1, name: '3', station_id: 3, comes_off: false, joined_with: [] },
            { line_id: 2, name: '3', station_id: 99, comes_off: true, joined_with: [] },
          ],
        }),
        { id: 3, name: '3' },
      ),
    ).toBe(true);
    expect(
      detachNeedsDialog(
        preview({
          lines: [
            { line_id: 1, name: '3', station_id: 3, comes_off: false, joined_with: [] },
            { line_id: 2, name: '3', station_id: 60, comes_off: true, joined_with: [3] },
          ],
        }),
        { id: 3, name: '3' },
      ),
    ).toBe(true);
    expect(
      detachNeedsDialog(
        preview({
          lines: [
            { line_id: 1, name: '3', station_id: 3, comes_off: false, joined_with: [] },
            { line_id: 2, name: '99', station_id: 60, comes_off: true, joined_with: [] },
          ],
        }),
        { id: 3, name: '3' },
      ),
    ).toBe(true);
    expect(
      detachNeedsDialog(
        preview({
          lines: [
            { line_id: 1, name: '3', station_id: 3, comes_off: false, joined_with: [3] },
            { line_id: 2, name: '3', station_id: 60, comes_off: true, joined_with: [] },
          ],
        }),
        { id: 3, name: '3' },
      ),
    ).toBe(true);
    expect(
      detachNeedsDialog(
        preview({
          collisions: [
            {
              line_id: 2,
              name: '3',
              letter: { station: { id: 60, name: '3' }, to: '3a' },
              alternative: { station: { id: 61, name: '3' }, to: '3a' },
            },
          ],
        }),
      ),
    ).toBe(true);
  });
});

describe('detachLineAsking', () => {
  it('detaches at once when nothing comes back and no names or comments change', async () => {
    invokeIpc.mockResolvedValue(preview());
    await expect(detachLineAsking(MAIN, SIDE, [SIDE])).resolves.toBe('done');
    expect(invokeIpc).toHaveBeenCalledWith('preview_detach_line', { stationRef: MAIN, lineId: SIDE.line_id }, expect.anything());
    expect(unmergeStationPair).toHaveBeenCalledWith(MAIN, SIDE);
    expect(openDialog).not.toHaveBeenCalled();
  });

  it('opens Detach Line from Station when a native detach carries a loop closure off and changes the staying line at the junction', async () => {
    useProjectStore.setState({
      stations: [
        {
          station_ref: MAIN,
          id: 3,
          name: 'E1',
          shown: { id: 17, home_line: 3, foreign: true, loop_end: true },
          merged_with: [SIDE],
        },
      ],
    } as never);
    invokeIpc.mockResolvedValue(
      preview({
        lines: [
          { line_id: MAIN.line_id, name: '3', station_id: 3, comes_off: false, joined_with: [] },
          { line_id: SIDE.line_id, name: 'E1', station_id: 60, comes_off: true, joined_with: [] },
        ],
      }),
    );
    await expect(detachLineAsking(MAIN, SIDE, [SIDE])).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('unmerge-stations', {
      stationRef: MAIN,
      mergedStations: [SIDE],
      chosenLine: SIDE.line_id,
    });
    expect(unmergeStationPair).not.toHaveBeenCalled();
  });

  it('opens Detach Line from Station when a loop closure leaving with a native line had the same name as the staying station', async () => {
    useProjectStore.setState({
      stations: [
        {
          station_ref: MAIN,
          id: 3,
          name: '3',
          shown: { id: 17, home_line: 3, foreign: true, loop_end: true },
          merged_with: [SIDE],
        },
      ],
    } as never);
    invokeIpc.mockResolvedValue(
      preview({
        lines: [
          { line_id: MAIN.line_id, name: '3', station_id: 3, comes_off: false, joined_with: [] },
          { line_id: SIDE.line_id, name: '3', station_id: 60, comes_off: true, joined_with: [] },
        ],
      }),
    );
    await expect(detachLineAsking(MAIN, SIDE, [SIDE])).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('unmerge-stations', {
      stationRef: MAIN,
      mergedStations: [SIDE],
      chosenLine: SIDE.line_id,
    });
    expect(unmergeStationPair).not.toHaveBeenCalled();
  });

  it('opens Detach Line from Station when a native detach promotes a closure that merges the detached line elsewhere', async () => {
    useProjectStore.setState({
      stations: [{ station_ref: MAIN, id: 3, name: '3', merged_with: [SIDE] }],
    } as never);
    invokeIpc.mockResolvedValue(
      preview({
        lines: [
          { line_id: MAIN.line_id, name: '3', station_id: 3, comes_off: false, joined_with: [] },
          { line_id: SIDE.line_id, name: '99', station_id: 99, comes_off: true, joined_with: [3] },
        ],
      }),
    );
    await expect(detachLineAsking(MAIN, SIDE, [SIDE])).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('unmerge-stations', {
      stationRef: MAIN,
      mergedStations: [SIDE],
      chosenLine: SIDE.line_id,
    });
    expect(unmergeStationPair).not.toHaveBeenCalled();
  });

  it('opens Detach Line from Station on that line when its own station comes back', async () => {
    invokeIpc.mockResolvedValue(preview({ restored: true }));
    await expect(detachLineAsking(MAIN, SIDE, [SIDE])).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('unmerge-stations', {
      stationRef: MAIN,
      mergedStations: [SIDE],
      chosenLine: SIDE.line_id,
    });
    expect(unmergeStationPair).not.toHaveBeenCalled();
  });

  it('opens Detach Line from Station when another station changes identity elsewhere', async () => {
    invokeIpc.mockResolvedValue(
      preview({
        shown_elsewhere: [
          {
            station: { line_id: 1, station_index: 3 },
            before: { id: 13, name: '3', home_line: 1 },
            after: { id: 21, name: '1', home_line: 2 },
          },
        ],
      }),
    );
    await expect(detachLineAsking(MAIN, SIDE, [SIDE])).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('unmerge-stations', {
      stationRef: MAIN,
      mergedStations: [SIDE],
      chosenLine: SIDE.line_id,
    });
    expect(unmergeStationPair).not.toHaveBeenCalled();
  });

  it('opens Detach Line from Station when a comment would be hidden', async () => {
    invokeIpc.mockResolvedValue(
      preview({
        comments_hidden: [{ id: 13, name: '3', home_line: 1, comment: 'White line' }],
      }),
    );
    await expect(detachLineAsking(MAIN, SIDE, [SIDE])).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('unmerge-stations', {
      stationRef: MAIN,
      mergedStations: [SIDE],
      chosenLine: SIDE.line_id,
    });
    expect(unmergeStationPair).not.toHaveBeenCalled();
  });

  it('detaches at once when the preview fails (the command reports its refusal)', async () => {
    invokeIpc.mockRejectedValue(new Error('refused'));
    await expect(detachLineAsking(MAIN, SIDE, [SIDE])).resolves.toBe('done');
    expect(unmergeStationPair).toHaveBeenCalled();
  });
});

describe('removeClosureAsking', () => {
  it('removes at once when the closure hides nothing and nothing collides', async () => {
    invokeIpc.mockResolvedValue({ closure_id: 5n, renamed_lines: [], collisions: [] });
    await expect(removeClosureAsking(5n, MAIN)).resolves.toBe('done');
    expect(removeLoopClosure).toHaveBeenCalledWith(5n);
    expect(openDialog).not.toHaveBeenCalled();
  });

  it('opens Remove Closure on that closure, named by its other end, when a station comes back', async () => {
    const naming = { closure_id: 5n, comes_back: { id: 17, name: '17' }, renamed_lines: [2], collisions: [] };
    expect(removalNeedsDialog(naming)).toBe(true);
    invokeIpc.mockResolvedValue(naming);
    await expect(removeClosureAsking(5n, MAIN)).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('remove-closure', {
      anchorStation: MAIN,
      closures: [{ closureId: 5n, stationRef: SIDE }],
    });
    expect(removeLoopClosure).not.toHaveBeenCalled();
  });

  it('anchors on the first end without a station (the warning resolution)', async () => {
    invokeIpc.mockResolvedValue({ closure_id: 5n, comes_back: { id: 17, name: '17' }, renamed_lines: [], collisions: [] });
    await removeClosureAsking(5n);
    expect(openDialog).toHaveBeenCalledWith('remove-closure', {
      anchorStation: MAIN,
      closures: [{ closureId: 5n, stationRef: SIDE }],
    });
  });

  it('reports a refused removal as failed', async () => {
    invokeIpc.mockResolvedValue({ closure_id: 5n, renamed_lines: [], collisions: [] });
    removeLoopClosure.mockResolvedValue({ success: false, error: 'no' });
    await expect(removeClosureAsking(5n)).resolves.toBe('failed');
  });

  // loop_closures from JSON IPC carry JS `number` ids while callers such as
  // ShownIdentityPrompt and WarningResolution pass `bigint`. Both directions
  // and mixed id types must resolve the opposite endpoint and never describe
  // the anchor as its own partner.
  it.each([
    { label: 'store number 5, action bigint 5n, from archived SIDE', storeId: 5 as unknown as bigint, actionId: 5n, anchor: SIDE, expectedPartner: MAIN },
    { label: 'store number 5, action bigint 5n, from kept MAIN', storeId: 5 as unknown as bigint, actionId: 5n, anchor: MAIN, expectedPartner: SIDE },
    { label: 'store bigint 5n, action number 5, from archived SIDE', storeId: 5n, actionId: 5 as unknown as bigint, anchor: SIDE, expectedPartner: MAIN },
    { label: 'store bigint 5n, action number 5, from kept MAIN', storeId: 5n, actionId: 5 as unknown as bigint, anchor: MAIN, expectedPartner: SIDE },
    { label: 'store number 5, action number 5, from archived SIDE', storeId: 5 as unknown as bigint, actionId: 5 as unknown as bigint, anchor: SIDE, expectedPartner: MAIN },
  ])('resolves opposite partner with mixed ID types ($label)', async ({ storeId, actionId, anchor, expectedPartner }) => {
    useProjectStore.setState({
      unmergeStationPair,
      removeLoopClosure,
      stations: [],
      project: { lines: [], loop_closures: [{ id: storeId, station_a: MAIN, station_b: SIDE }] },
    } as never);
    invokeIpc.mockResolvedValue({
      closure_id: 5,
      archived_slot: SIDE,
      comes_back: { id: 17, name: 'StartRoom', home_line: 2 },
      shown_as: { id: 0, name: '0', home_line: 1 },
      renamed_lines: [2],
      collisions: [],
    });

    await expect(removeClosureAsking(actionId, anchor)).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('remove-closure', {
      anchorStation: anchor,
      closures: [{ closureId: actionId, stationRef: expectedPartner }],
    });
    expect(removeLoopClosure).not.toHaveBeenCalled();
  });

  it('anchors on station_a with partner station_b when anchor is omitted and IDs are mixed', async () => {
    useProjectStore.setState({
      unmergeStationPair,
      removeLoopClosure,
      stations: [],
      project: { lines: [], loop_closures: [{ id: 5, station_a: MAIN, station_b: SIDE }] },
    } as never);
    invokeIpc.mockResolvedValue({
      closure_id: 5,
      archived_slot: SIDE,
      comes_back: { id: 17, name: 'StartRoom', home_line: 2 },
      renamed_lines: [2],
      collisions: [],
    });

    await expect(removeClosureAsking(5n)).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('remove-closure', {
      anchorStation: MAIN,
      closures: [{ closureId: 5n, stationRef: SIDE }],
    });
  });

  it('resolves the opposite end when anchor is merged with either closure endpoint', async () => {
    const MERGED_AT_MAIN = { line_id: 3, station_index: 0 };
    const MERGED_AT_SIDE = { line_id: 4, station_index: 0 };
    useProjectStore.setState({
      unmergeStationPair,
      removeLoopClosure,
      stations: [
        { station_ref: MERGED_AT_MAIN, merged_with: [MAIN], closures_with: [] },
        { station_ref: MERGED_AT_SIDE, merged_with: [SIDE], closures_with: [] },
      ],
      project: { lines: [], loop_closures: [{ id: 5, station_a: MAIN, station_b: SIDE }] },
    } as never);
    invokeIpc.mockResolvedValue({
      closure_id: 5,
      archived_slot: SIDE,
      comes_back: { id: 17, name: 'StartRoom', home_line: 2 },
      renamed_lines: [2],
      collisions: [],
    });

    await expect(removeClosureAsking(5n, MERGED_AT_MAIN)).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('remove-closure', {
      anchorStation: MERGED_AT_MAIN,
      closures: [{ closureId: 5n, stationRef: SIDE }],
    });

    openDialog.mockClear();
    await expect(removeClosureAsking(5n, MERGED_AT_SIDE)).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('remove-closure', {
      anchorStation: MERGED_AT_SIDE,
      closures: [{ closureId: 5n, stationRef: MAIN }],
    });
  });

  it('falls back to stations closures_with if project.loop_closures misses the closure, and never uses anchor as partner', async () => {
    useProjectStore.setState({
      unmergeStationPair,
      removeLoopClosure,
      stations: [
        {
          station_ref: SIDE,
          merged_with: [],
          closures_with: [{ closure_id: 5, station_ref: MAIN, via_station: null, is_transitive: false }],
        },
      ],
      project: { lines: [], loop_closures: [] },
    } as never);
    invokeIpc.mockResolvedValue({
      closure_id: 5,
      archived_slot: SIDE,
      comes_back: { id: 17, name: 'StartRoom', home_line: 2 },
      renamed_lines: [2],
      collisions: [],
    });

    await expect(removeClosureAsking(5n, SIDE)).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('remove-closure', {
      anchorStation: SIDE,
      closures: [{ closureId: 5n, stationRef: MAIN }],
    });

    // If neither loop_closures nor stations has a distinct partner, never pass
    // anchor as its own partner and never bypass confirmation to delete silently.
    openDialog.mockClear();
    useProjectStore.setState({
      unmergeStationPair,
      removeLoopClosure,
      stations: [],
      project: { lines: [], loop_closures: [] },
    } as never);
    await expect(removeClosureAsking(5n, SIDE)).resolves.toBe('asked');
    expect(openDialog).toHaveBeenCalledWith('remove-closure', {
      anchorStation: SIDE,
      closures: [],
    });
    expect(removeLoopClosure).not.toHaveBeenCalled();
  });

  it('fails safe without deleting when confirmation is required but no anchor can be resolved', async () => {
    useProjectStore.setState({
      unmergeStationPair,
      removeLoopClosure,
      stations: [],
      project: { lines: [], loop_closures: [] },
    } as never);
    invokeIpc.mockResolvedValue({
      closure_id: 5,
      comes_back: { id: 17, name: 'StartRoom', home_line: 2 },
      renamed_lines: [2],
      collisions: [],
    });

    await expect(removeClosureAsking(5n)).resolves.toBe('failed');
    expect(openDialog).not.toHaveBeenCalled();
    expect(removeLoopClosure).not.toHaveBeenCalled();
  });

  it('drops a stale preview reply if the open project changed while the preview was in flight', async () => {
    useProjectStore.setState({
      unmergeStationPair,
      removeLoopClosure,
      stations: [],
      project: {
        created_at: '2026-01-01T00:00:00Z',
        modified_at: '2026-01-01T00:00:00Z',
        file_path: '/synthetic/a.stalx',
        lines: [],
        loop_closures: [{ id: 5, station_a: MAIN, station_b: SIDE }],
      },
    } as never);
    invokeIpc.mockImplementation(async () => {
      useProjectStore.setState({
        project: {
          created_at: '2026-01-02T00:00:00Z',
          modified_at: '2026-01-02T00:00:00Z',
          file_path: '/synthetic/b.stalx',
          lines: [],
          loop_closures: [{ id: 5, station_a: MAIN, station_b: SIDE }],
        },
      } as never);
      return { closure_id: 5, renamed_lines: [], collisions: [] };
    });

    await expect(removeClosureAsking(5n, MAIN)).resolves.toBe('failed');
    expect(openDialog).not.toHaveBeenCalled();
    expect(removeLoopClosure).not.toHaveBeenCalled();
  });
});
