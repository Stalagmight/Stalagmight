/**
 * Closing a project drops every frontend retainer that could keep the closed
 * survey's typed arrays, lazy station/shot proxies, warnings, or gas reach
 * field alive until another project opens.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeIpcMock = vi.hoisted(() => vi.fn());

vi.mock('../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
  getErrorMessage: (e: unknown) => String(e),
}));

import { useProjectStore } from '../projectStore';
import { useAdjustmentReportStore } from '../adjustmentReportStore';
import { useGasPlanStore } from '../gasPlanStore';
import { mapHiddenLines } from '../sectionVisibility';
import type { Line, Station } from '../../types/project';
import type { GasReachField } from '../../types/ipc.generated';

const fakeReachField = (): GasReachField => ({
  station_refs: [{ line_id: 1, station_index: 0 }],
  gas_to_reach: [0],
  reachable: [true],
  turn_frontier: [],
  max_reachable_gas: 0,
  budget_litres: 100,
  route: [],
  stage_drop_refs: [],
  final_turn_ref: null,
  turn_toward_endpoint: false,
  backgas_turn_bar: null,
  stage_drop_bars: [],
  stage_drop_over_reserve: [],
  stage_drop_distances_m: [],
  cylinder_usable_bars: [],
  route_line_length_m: 0,
  route_max_depth_m: null,
  route_avg_depth_m: null,
  waypoint_gas_litres: [],
  route_profile: [],
  stage_drop_route_indices: [],
  waypoint_route_indices: [],
  scooter_distance_m: 0,
  scooter_range_limit_m: null,
  scooter_drop_ref: null,
  route_runtime_min: null,
  turn_on_scooter_range: false,
});

describe('closeProject clears stale survey retainers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useProjectStore.setState({
      isClosing: false,
      warnings: [],
      adjustedLoading: false,
    } as never);
    useAdjustmentReportStore.getState().clear();
    useGasPlanStore.getState().reset();
  });

  function seedRetainers() {
    const stationsAdjusted = [{ line_id: 1, station_index: 0 }] as unknown as Station[];
    const lines = [{ id: 1, cave_section_id: 7 }] as unknown as Line[];
    const warning = {
      code: 'LARGE_DEPTH_CHANGE',
      message: 'Synthetic warning',
      severity: 'warning',
    };
    const field = fakeReachField();

    useProjectStore.setState({
      project: { name: 'Synthetic', file_path: '/synthetic/a.stalx', lines } as never,
      stationsAdjusted,
      adjustedLoading: true,
      warnings: [warning as never],
    } as never);
    useAdjustmentReportStore.setState({
      report: { skipped_closures: [], failures: [], far_gps_fixes: [] },
      forStations: stationsAdjusted,
    });
    useGasPlanStore.getState().setOrigin({ line_id: 1, station_index: 0 });
    useGasPlanStore.getState().setReachField(field);
    // Prime sectionVisibility's memo with `lines`.
    const hiddenBefore = mapHiddenLines(lines, {
      hiddenSections: [7],
      selection: null,
      multiSelection: [],
    });
    expect(hiddenBefore.key).toBe('1');
    return { lines, hiddenBefore };
  }

  it('clears warnings, adjustment report, gas reach field, and section visibility cache on closeProject', async () => {
    const { lines, hiddenBefore } = seedRetainers();
    invokeIpcMock.mockResolvedValueOnce({ success: true });

    const res = await useProjectStore.getState().closeProject();
    expect(res.success).toBe(true);

    expect(useProjectStore.getState().warnings).toEqual([]);
    expect(useProjectStore.getState().adjustedLoading).toBe(false);
    expect(useAdjustmentReportStore.getState().report).toBeNull();
    expect(useAdjustmentReportStore.getState().forStations).toBeNull();
    expect(useGasPlanStore.getState().reachField).toBeNull();
    expect(useGasPlanStore.getState().lastReachField).toBeNull();
    expect(useGasPlanStore.getState().origin).toBeNull();

    // After cache clear, recomputing on the same `lines` returns a fresh object.
    const hiddenAfter = mapHiddenLines(lines, {
      hiddenSections: [7],
      selection: null,
      multiSelection: [],
    });
    expect(hiddenAfter).not.toBe(hiddenBefore);
    expect(hiddenAfter.key).toBe('1');
  });

  it('clears the same retainers on projectClosedByBackend', () => {
    seedRetainers();

    useProjectStore.getState().projectClosedByBackend();

    expect(useProjectStore.getState().warnings).toEqual([]);
    expect(useAdjustmentReportStore.getState().report).toBeNull();
    expect(useAdjustmentReportStore.getState().forStations).toBeNull();
    expect(useGasPlanStore.getState().reachField).toBeNull();
    expect(useGasPlanStore.getState().lastReachField).toBeNull();
  });

  it('preserves retainers when closeProject is refused', async () => {
    seedRetainers();
    invokeIpcMock.mockResolvedValueOnce({ success: false, error: 'Refused' });

    const res = await useProjectStore.getState().closeProject();
    expect(res.success).toBe(false);

    expect(useProjectStore.getState().warnings).toHaveLength(1);
    expect(useAdjustmentReportStore.getState().forStations).not.toBeNull();
    expect(useGasPlanStore.getState().reachField).not.toBeNull();
    expect(useGasPlanStore.getState().lastReachField).not.toBeNull();
  });
});
