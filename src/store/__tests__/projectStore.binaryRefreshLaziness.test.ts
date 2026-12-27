/**
 * Binary refresh and lazy object preservation regression suite:
 * - `refreshProjectState` uses `get_project_state_binary` (never legacy
 *   `get_project_state` or a separate `get_project_warnings` round-trip)
 * - `project.lines` keep lazy `shots` getters and `stations` stays a lazy proxy
 *   across refresh, edit, undo, and redo (`shotMaterialization.count === 0`)
 * - warnings bundled in the binary refresh update the store atomically
 * - `loadAdjustedGeometry` uses `get_adjusted_stations_binary` when `surveyData`
 *   is present, shares shot arrays verbatim, preserves GPS-fix flags, keeps
 *   `stationsAdjusted` lazy, and never materializes `line.shots`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeIpcMock = vi.hoisted(() => vi.fn());

vi.mock('../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
  getErrorMessage: (e: unknown) => String(e),
}));

import { useProjectStore } from '../projectStore';
import {
  shotMaterialization,
  STATION_FLAG_IS_GPS_FIX,
} from '../../types/survey-data';
import { encodeAdjustedCoords, encodeBinaryProjectState } from '../../test/encodeBinaryState';

const GPS = { latitude: 20.1, longitude: -87.4, depth_reference: 0 };

function makeStateBytes(opts?: {
  comment?: string | null;
  warnings?: unknown[];
  withGpsFix?: boolean;
}) {
  const comment = opts?.comment ?? null;
  const zeroDatums = opts?.withGpsFix
    ? [
        { station_ref: { line_id: 1, station_index: 0 }, gps: GPS, role: 'Placement' },
        { station_ref: { line_id: 1, station_index: 1 }, gps: GPS, role: 'GpsFix' },
      ]
    : [];
  return encodeBinaryProjectState({
    project: {
      name: 'Large Synthetic',
      created_at: '2026-01-01T00:00:00Z',
      modified_at: '2026-01-01T00:00:01Z',
      lines: [
        {
          id: 1,
          name: 'Main',
          color: '#ff0000',
          shots: [
            { id: 100001, length: 10, azimuth_in: 90, azimuth_out: 90, depth_in: 5, depth_out: 6 },
            { id: 100002, length: 12, azimuth_in: 90, azimuth_out: 90, depth_in: 6, depth_out: 8 },
          ],
        },
        {
          id: 2,
          name: 'Side',
          color: '#00ff00',
          shots: [
            { id: 200001, length: 8, azimuth_in: 180, azimuth_out: 180, depth_in: 6, depth_out: 7 },
          ],
        },
      ],
      zero_datums: zeroDatums,
      loop_closures: [],
    },
    stations: [
      { station_ref: { line_id: 1, station_index: 0 }, coordinates: { x: 0, y: 0, z: 5 }, is_zero_datum: Boolean(opts?.withGpsFix), gps_coordinates: opts?.withGpsFix ? GPS : null, id: 1, name: '0' },
      { station_ref: { line_id: 1, station_index: 1 }, coordinates: { x: 10, y: 0, z: 6 }, is_zero_datum: Boolean(opts?.withGpsFix), gps_coordinates: opts?.withGpsFix ? GPS : null, comment, id: 2, name: '1' },
      { station_ref: { line_id: 1, station_index: 2 }, coordinates: { x: 22, y: 0, z: 8 }, id: 3, name: '2' },
      { station_ref: { line_id: 2, station_index: 0 }, coordinates: { x: 10, y: 0, z: 6 }, id: 2, name: '1' },
      { station_ref: { line_id: 2, station_index: 1 }, coordinates: { x: 10, y: -8, z: 7 }, id: 4, name: '1' },
    ],
    stats: {
      line_count: 2,
      shot_count: 3,
      total_length: 30,
      min_depth: 5,
      max_depth: 8,
      station_count: 4,
      junction_count: 1,
      loop_count: 0,
      penetration_distance: 22,
      first_survey_date: null,
      last_survey_date: null,
    },
    frozen_shots: [],
    warnings: opts?.warnings ?? [],
  });
}

function assertAllLinesLazy(): void {
  const lines = useProjectStore.getState().project?.lines ?? [];
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    const desc = Object.getOwnPropertyDescriptor(line, 'shots');
    expect(typeof desc?.get).toBe('function');
  }
}

function assertStationsLazyProxy(stations: readonly unknown[] | null): void {
  expect(stations).not.toBeNull();
  expect(stations!.length).toBeGreaterThan(0);
  // lazyStationArray materializes a fresh object per indexed read and forbids writes.
  expect(stations![0]).not.toBe(stations![0]);
  expect(() => {
    (stations as unknown[])[0] = null;
  }).toThrow(TypeError);
}

describe('P1 binary refresh and lazy object preservation (#844)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shotMaterialization.count = 0;
    useProjectStore.setState({
      project: null,
      stations: [],
      surveyData: null,
      stationsAdjusted: null,
      surveyDataAdjusted: null,
      stats: null,
      warnings: [],
      frozenShots: [],
      adjustedLoading: false,
      refreshUndoState: vi.fn().mockResolvedValue(undefined),
    } as never);
  });

  it('refreshProjectState uses get_project_state_binary, bundles warnings, and keeps lines & stations lazy', async () => {
    const warning = {
      lineId: 1,
      shotId: 100001,
      code: 'SHORT_SHOT',
      severity: 'warning',
      message: 'Shot is short',
      isResolved: false,
    };
    invokeIpcMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_project_state_binary') return makeStateBytes({ comment: 'hello', warnings: [warning] });
      return null;
    });

    await useProjectStore.getState().refreshProjectState();

    const calledCmds = invokeIpcMock.mock.calls.map((c) => c[0]);
    expect(calledCmds).toContain('get_project_state_binary');
    expect(calledCmds).not.toContain('get_project_state');
    expect(calledCmds).not.toContain('get_project_warnings');

    const st = useProjectStore.getState();
    expect(st.warnings).toEqual([warning]);
    expect(st.surveyData?.shotCount).toBe(3);
    expect(st.stations[1]?.comment).toBe('hello');
    expect(shotMaterialization.count).toBe(0);
    assertAllLinesLazy();
    assertStationsLazyProxy(st.stations);
  });

  it('edit, undo, and redo preserve zero shot materializations and lazy stations end-to-end', async () => {
    let currentComment: string | null = null;
    invokeIpcMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_project_state_binary') {
        return makeStateBytes({ comment: currentComment });
      }
      if (cmd === 'set_station_comment') {
        currentComment = (args?.comment as string | null) ?? null;
        return { success: true, warnings: [], error: null, line_ids: [] };
      }
      if (cmd === 'undo') {
        currentComment = null;
        return { success: true, warnings: [], error: null, line_ids: [] };
      }
      if (cmd === 'redo') {
        currentComment = 'edited note';
        return { success: true, warnings: [], error: null, line_ids: [] };
      }
      if (cmd === 'can_undo' || cmd === 'can_redo') return true;
      return null;
    });

    // Seed initial lazy state via refresh.
    await useProjectStore.getState().refreshProjectState();
    expect(shotMaterialization.count).toBe(0);
    assertAllLinesLazy();

    // Edit comment -> undo -> redo.
    const editRes = await useProjectStore.getState().updateStationComment(
      { line_id: 1, station_index: 1 },
      'edited note',
    );
    expect(editRes.success).toBe(true);
    expect(useProjectStore.getState().stations[1]?.comment).toBe('edited note');
    expect(shotMaterialization.count).toBe(0);
    assertAllLinesLazy();
    assertStationsLazyProxy(useProjectStore.getState().stations);

    const undoRes = await useProjectStore.getState().undo();
    expect(undoRes.success).toBe(true);
    expect(useProjectStore.getState().stations[1]?.comment).toBeUndefined();
    expect(shotMaterialization.count).toBe(0);
    assertAllLinesLazy();

    const redoRes = await useProjectStore.getState().redo();
    expect(redoRes.success).toBe(true);
    expect(useProjectStore.getState().stations[1]?.comment).toBe('edited note');
    expect(shotMaterialization.count).toBe(0);
    assertAllLinesLazy();
    assertStationsLazyProxy(useProjectStore.getState().stations);

    const calledCmds = invokeIpcMock.mock.calls.map((c) => c[0]);
    expect(calledCmds).not.toContain('get_project_state');
    expect(calledCmds).not.toContain('get_project_warnings');
  });

  it('handles an empty (0-byte) get_project_state_binary reply and clears stale warnings', async () => {
    useProjectStore.setState({
      warnings: [
        {
          lineId: 1,
          shotId: 100001,
          code: 'SHORT_SHOT',
          severity: 'warning',
          message: 'Stale warning',
          isResolved: false,
        },
      ],
    } as never);
    invokeIpcMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_project_state_binary') return new Uint8Array(0);
      return null;
    });

    await useProjectStore.getState().refreshProjectState();
    expect(useProjectStore.getState().project).toBeNull();
    expect(useProjectStore.getState().warnings).toEqual([]);
    expect(shotMaterialization.count).toBe(0);
  });

  it('loadAdjustedGeometry uses get_adjusted_stations_binary, shares shot buffers, and keeps stationsAdjusted lazy', async () => {
    const adjustedCoords = encodeAdjustedCoords([
      [0, 0, 5],
      [10.25, 0.5, 6.1],
      [22.5, 1.0, 8.2],
      [10.25, 0.5, 6.1],
      [10.25, -7.5, 7.1],
    ]);
    invokeIpcMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_project_state_binary') return makeStateBytes({ withGpsFix: true });
      if (cmd === 'get_adjusted_stations_binary') return adjustedCoords;
      if (cmd === 'get_adjustment_report') {
        return { skipped_closures: [], failures: [], far_gps_fixes: [] };
      }
      return null;
    });

    await useProjectStore.getState().refreshProjectState();
    const measured = useProjectStore.getState().surveyData!;
    const ok = await useProjectStore.getState().loadAdjustedGeometry();
    expect(ok).toBe(true);

    const calledCmds = invokeIpcMock.mock.calls.map((c) => c[0]);
    expect(calledCmds).toContain('get_adjusted_stations_binary');
    expect(calledCmds).not.toContain('get_adjusted_stations');

    const st = useProjectStore.getState();
    expect(shotMaterialization.count).toBe(0);
    assertAllLinesLazy();
    assertStationsLazyProxy(st.stationsAdjusted);

    // Shot buffers are shared verbatim (zero copy).
    expect(st.surveyDataAdjusted?.shotIds).toBe(measured.shotIds);
    expect(st.surveyDataAdjusted?.shotLength).toBe(measured.shotLength);

    // Coordinates reflect the binary adjusted buffer and GPS-fix flags survive.
    expect(st.stationsAdjusted?.[1]?.coordinates).toEqual({ x: 10.25, y: 0.5, z: 6.1 });
    expect((st.surveyDataAdjusted!.stationFlags[1]! & STATION_FLAG_IS_GPS_FIX) !== 0).toBe(true);
    expect((st.surveyDataAdjusted!.stationFlags[0]! & STATION_FLAG_IS_GPS_FIX) !== 0).toBe(false);
  });

  it('loadAdjustedGeometry accepts an ArrayBuffer payload directly and reports mismatch without caching measured coords', async () => {
    const adjustedCoords = encodeAdjustedCoords([
      [0, 0, 5],
      [10.5, 0.25, 6.25],
      [22.5, 1.0, 8.2],
      [10.5, 0.25, 6.25],
      [10.5, -7.5, 7.1],
    ]);
    const rawBuffer = adjustedCoords.buffer.slice(
      adjustedCoords.byteOffset,
      adjustedCoords.byteOffset + adjustedCoords.byteLength,
    );
    invokeIpcMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_project_state_binary') return makeStateBytes({ withGpsFix: true });
      if (cmd === 'get_adjusted_stations_binary') return rawBuffer;
      if (cmd === 'get_adjustment_report') {
        return { skipped_closures: [], failures: [], far_gps_fixes: [] };
      }
      return null;
    });

    await useProjectStore.getState().refreshProjectState();
    const okBuf = await useProjectStore.getState().loadAdjustedGeometry();
    expect(okBuf).toBe(true);
    expect(useProjectStore.getState().stationsAdjusted?.[1]?.coordinates).toEqual({
      x: 10.5,
      y: 0.25,
      z: 6.25,
    });
    expect(shotMaterialization.count).toBe(0);

    // Now simulate a slot-count mismatch: must return false and leave
    // surveyDataAdjusted null rather than caching measured coordinates.
    useProjectStore.setState({ stationsAdjusted: null, surveyDataAdjusted: null });
    invokeIpcMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_adjusted_stations_binary') return encodeAdjustedCoords([[0, 0, 0]]);
      return null;
    });
    const okMismatch = await useProjectStore.getState().loadAdjustedGeometry();
    expect(okMismatch).toBe(false);
    expect(useProjectStore.getState().surveyDataAdjusted).toBeNull();
    expect(useProjectStore.getState().stationsAdjusted).toBeNull();
    expect(useProjectStore.getState().adjustedLoading).toBe(false);
    expect(shotMaterialization.count).toBe(0);
  });
});
