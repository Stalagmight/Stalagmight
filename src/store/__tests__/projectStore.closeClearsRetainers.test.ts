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
import { selectIsPlanDirty, useGasPlanStore } from '../gasPlanStore';
import { useUIStore } from '../uiStore';
import { mapHiddenLines } from '../sectionVisibility';
import { divePlanSnapshotOf } from '../../utils/divePlan';
import type { Line, Station } from '../../types/project';
import type { DistanceField, GasReachField } from '../../types/ipc.generated';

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

const fakeDistanceField = (): DistanceField => ({
  station_refs: [{ line_id: 1, station_index: 0 }],
  distances: [0],
  max_reachable: 0,
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('closeProject clears stale survey retainers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useProjectStore.setState({
      project: null,
      stations: [],
      surveyData: null,
      stationsAdjusted: null,
      surveyDataAdjusted: null,
      isClosing: false,
      warnings: [],
      adjustedLoading: false,
    } as never);
    useAdjustmentReportStore.getState().clear();
    useGasPlanStore.getState().reset();
    useUIStore.getState().exitGasPlan();
    useUIStore.getState().setDistanceGradientOrigin(null);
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
      hadFailures: true,
    });
    // Load a saved dive plan and dirty it so closeProject must preserve the
    // unsaved plan edits while clearing the heavy survey-linked reach field.
    const baseline = divePlanSnapshotOf(useGasPlanStore.getState());
    useGasPlanStore.getState().applyLoadedPlan(42, baseline);
    useGasPlanStore.getState().setOrigin({ line_id: 1, station_index: 0 });
    useGasPlanStore.getState().setReachField(field);
    expect(selectIsPlanDirty(useGasPlanStore.getState())).toBe(true);

    useUIStore.getState().setDistanceGradientOrigin({ line_id: 1, station_index: 0 });
    useUIStore.getState().setDistanceField(fakeDistanceField());

    // Prime sectionVisibility's memo with `lines`.
    const hiddenBefore = mapHiddenLines(lines, {
      hiddenSections: [7],
      selection: null,
      multiSelection: [],
    });
    expect(hiddenBefore.key).toBe('1');
    return { lines, hiddenBefore };
  }

  it('clears survey retainers on closeProject while preserving a dirty loaded dive plan', async () => {
    const { lines, hiddenBefore } = seedRetainers();
    invokeIpcMock.mockResolvedValueOnce({ success: true });

    const res = await useProjectStore.getState().closeProject();
    expect(res.success).toBe(true);

    expect(useProjectStore.getState().warnings).toEqual([]);
    expect(useProjectStore.getState().adjustedLoading).toBe(false);
    expect(useAdjustmentReportStore.getState().report).toBeNull();
    expect(useAdjustmentReportStore.getState().forStations).toBeNull();
    expect(useAdjustmentReportStore.getState().hadFailures).toBe(false);
    expect(useGasPlanStore.getState().reachField).toBeNull();
    expect(useGasPlanStore.getState().lastReachField).toBeNull();
    // Unsaved dive-plan edits stay intact for close-guard / recovery.
    expect(useGasPlanStore.getState().loadedPlanId).toBe(42);
    expect(useGasPlanStore.getState().loadedPlanBaseline).not.toBeNull();
    expect(useGasPlanStore.getState().origin).toEqual({ line_id: 1, station_index: 0 });
    expect(selectIsPlanDirty(useGasPlanStore.getState())).toBe(true);
    // Distance field retainer is cleared.
    expect(useUIStore.getState().distanceGradientOrigin).toBeNull();
    expect(useUIStore.getState().distanceField).toBeNull();

    // After cache clear, recomputing on the same `lines` returns a fresh object.
    const hiddenAfter = mapHiddenLines(lines, {
      hiddenSections: [7],
      selection: null,
      multiSelection: [],
    });
    expect(hiddenAfter).not.toBe(hiddenBefore);
    expect(hiddenAfter.key).toBe('1');
  });

  it('clears distanceField when closing from Plan mode after snapshotting a Survey distanceField', async () => {
    seedRetainers();
    // Entering Plan mode snapshots the Survey distanceField into prePlanDisplay
    // and clears the live distanceField; exitGasPlan restores it, so
    // clearOpenProjectState must clear it AFTER exitGasPlan().
    useUIStore.getState().setAppMode('plan');
    expect(useUIStore.getState().appMode).toBe('plan');
    expect(useUIStore.getState().distanceField).toBeNull();

    invokeIpcMock.mockResolvedValueOnce({ success: true });
    const res = await useProjectStore.getState().closeProject();
    expect(res.success).toBe(true);

    expect(useUIStore.getState().appMode).toBe('survey');
    expect(useUIStore.getState().distanceGradientOrigin).toBeNull();
    expect(useUIStore.getState().distanceField).toBeNull();
  });

  it('discards an in-flight gas reach response settling after clearReachField', async () => {
    seedRetainers();
    const inFlightSeq = useGasPlanStore.getState().beginReachRequest();
    invokeIpcMock.mockResolvedValueOnce({ success: true });

    const res = await useProjectStore.getState().closeProject();
    expect(res.success).toBe(true);
    expect(useGasPlanStore.getState().reachField).toBeNull();
    expect(useGasPlanStore.getState().lastReachField).toBeNull();

    // Stale compute_gas_reach_field settles after close.
    const applied = useGasPlanStore.getState().setReachField(fakeReachField(), inFlightSeq);
    expect(applied).toBe(false);
    expect(useGasPlanStore.getState().reachField).toBeNull();
    expect(useGasPlanStore.getState().lastReachField).toBeNull();
  });

  it('clears the same retainers on projectClosedByBackend', () => {
    seedRetainers();

    useProjectStore.getState().projectClosedByBackend();

    expect(useProjectStore.getState().warnings).toEqual([]);
    expect(useAdjustmentReportStore.getState().report).toBeNull();
    expect(useAdjustmentReportStore.getState().forStations).toBeNull();
    expect(useGasPlanStore.getState().reachField).toBeNull();
    expect(useGasPlanStore.getState().lastReachField).toBeNull();
    expect(useUIStore.getState().distanceField).toBeNull();
    expect(selectIsPlanDirty(useGasPlanStore.getState())).toBe(true);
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
    expect(useUIStore.getState().distanceField).not.toBeNull();
  });

  it('ignores stale Project A loadAdjustedGeometry rejection after close and Project B open', async () => {
    const gps = { latitude: 1, longitude: 2, depth_reference: 0 };
    const projectA = {
      name: 'Project A',
      file_path: '/synthetic/a.stalx',
      loop_closures: [],
      zero_datums: [
        { station_ref: { line_id: 1, station_index: 0 }, gps, role: 'Placement' },
        { station_ref: { line_id: 1, station_index: 1 }, gps, role: 'GpsFix' },
      ],
      lines: [],
    };
    const projectB = {
      name: 'Project B',
      file_path: '/synthetic/b.stalx',
      loop_closures: [],
      zero_datums: [
        { station_ref: { line_id: 2, station_index: 0 }, gps, role: 'Placement' },
        { station_ref: { line_id: 2, station_index: 1 }, gps, role: 'GpsFix' },
      ],
      lines: [],
    };
    const stationB = (station_index: number) => ({
      station_ref: { line_id: 2, station_index },
      coordinates: { x: 10, y: station_index, z: 0 },
      is_zero_datum: true,
      gps_coordinates: gps,
      merged_with: [],
    });

    const solveA = deferred<Station[]>();
    const solveB = deferred<Station[]>();
    invokeIpcMock.mockImplementation((cmd: string) => {
      if (cmd === 'get_adjusted_stations') {
        return invokeIpcMock.mock.calls.filter((c) => c[0] === 'get_adjusted_stations').length === 1
          ? solveA.promise
          : solveB.promise;
      }
      if (cmd === 'close_project') return Promise.resolve({ success: true });
      if (cmd === 'get_adjustment_report') {
        return Promise.resolve({ skipped_closures: [], failures: [], far_gps_fixes: [] });
      }
      return Promise.resolve([]);
    });

    // Project A starts an adjusted load.
    useProjectStore.setState({ project: projectA as never, stations: [], surveyData: null, adjustedLoading: false } as never);
    const loadA = useProjectStore.getState().loadAdjustedGeometry();
    expect(useProjectStore.getState().adjustedLoading).toBe(true);

    // Close Project A while its solve is still in flight.
    const closeRes = await useProjectStore.getState().closeProject();
    expect(closeRes.success).toBe(true);
    expect(useProjectStore.getState().adjustedLoading).toBe(false);

    // Open Project B and start its own adjusted load.
    useProjectStore.setState({ project: projectB as never, stations: [], surveyData: null, adjustedLoading: false } as never);
    const loadB = useProjectStore.getState().loadAdjustedGeometry();
    expect(useProjectStore.getState().adjustedLoading).toBe(true);

    // Stale Project A solve rejects (e.g. "No project open"): must return true
    // and must NOT clear Project B's adjustedLoading flag.
    solveA.reject(new Error('No project open'));
    await expect(loadA).resolves.toBe(true);
    expect(useProjectStore.getState().adjustedLoading).toBe(true);

    // Project B's solve finishes cleanly.
    solveB.resolve([stationB(0), stationB(1)] as unknown as Station[]);
    await expect(loadB).resolves.toBe(true);
    expect(useProjectStore.getState().adjustedLoading).toBe(false);
    expect(useProjectStore.getState().stationsAdjusted).toHaveLength(2);
  });
});
