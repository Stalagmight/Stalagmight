/**
 * Right-clicking a displayed twin (archived loop end) or foreign junction slot
 * of a station on the Plan route must offer "Set as stage drop" just like
 * right-clicking the route's own slot. Keep-both closures and off-route
 * stations must not offer it, and binary-loaded SoA surveys must resolve
 * without materializing the lazy `stations` array.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import '../../../i18n';
import ContextMenu from '../ContextMenu';
import { useGasPlanStore } from '../../../store/gasPlanStore';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import type { GasReachField } from '../../../types/ipc.generated';
import type { SurveyData } from '../../../types/survey-data';

const MAIN = 1;
const SPUR = 2;
const slot = (line_id: number, station_index: number) => ({ line_id, station_index });

const field = (): GasReachField => ({
  station_refs: [slot(MAIN, 0), slot(MAIN, 1), slot(MAIN, 2), slot(SPUR, 0), slot(SPUR, 1), slot(SPUR, 2)],
  gas_to_reach: [0, 100, 200, 0, 120, 200],
  reachable: [true, true, true, true, true, true],
  turn_frontier: [],
  max_reachable_gas: 200,
  budget_litres: 1000,
  route: [
    { from: slot(MAIN, 0), to: slot(MAIN, 1), is_jump: false },
    { from: slot(MAIN, 1), to: slot(MAIN, 2), is_jump: false },
  ],
  stage_drop_refs: [slot(MAIN, 2)],
  final_turn_ref: slot(MAIN, 2),
  turn_toward_endpoint: true,
  backgas_turn_bar: 150,
  stage_drop_bars: [115],
  stage_drop_over_reserve: [false],
  stage_drop_distances_m: [100],
  cylinder_usable_bars: [50, 85],
  route_line_length_m: 100,
  route_max_depth_m: 0,
  route_avg_depth_m: 0,
  waypoint_gas_litres: [],
  route_profile: [],
  stage_drop_route_indices: [2],
  waypoint_route_indices: [],
  scooter_distance_m: 0,
  scooter_range_limit_m: null,
  scooter_drop_ref: null,
  route_runtime_min: 10,
  turn_on_scooter_range: false,
});

function seedStations(keepBothClosure: boolean) {
  useProjectStore.setState({
    surveyData: null,
    project: {
      lines: [
        { id: MAIN, name: 'Main', shots: [] },
        { id: SPUR, name: 'Spur', shots: [] },
      ],
      zero_datums: [],
      loop_closures: [],
    } as never,
    stations: [
      { station_ref: slot(MAIN, 0), id: 10, name: '0', merged_with: [slot(SPUR, 0)] },
      { station_ref: slot(MAIN, 1), id: 11, name: '1', merged_with: [] },
      { station_ref: slot(MAIN, 2), id: 12, name: '2', merged_with: [] },
      {
        station_ref: slot(SPUR, 0),
        id: 10,
        name: '0',
        merged_with: [slot(MAIN, 0)],
        shown: { id: 10, home_line: MAIN, foreign: true, loop_end: false },
      },
      { station_ref: slot(SPUR, 1), id: 21, name: '1', merged_with: [] },
      keepBothClosure
        ? { station_ref: slot(SPUR, 2), id: 22, name: '2', merged_with: [] }
        : {
            station_ref: slot(SPUR, 2),
            id: 22,
            name: '2',
            merged_with: [],
            shown: { id: 12, home_line: MAIN, foreign: true, loop_end: true, loop_closure: 1n },
          },
    ] as never,
  });
}

beforeEach(() => {
  seedStations(false);
  useGasPlanStore.setState({
    reachField: field(),
    lastReachField: field(),
    stageDropOverrides: [],
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function openPlanMenuAt(ref: { line_id: number; station_index: number }) {
  useUIStore.setState({
    appMode: 'plan',
    activeDialog: 'context-menu',
    dialogData: {
      position: { x: 100, y: 100 },
      target: { type: 'station', ref },
      survivesScroll: true,
    },
  } as never);
}

describe('Plan context menu stage-drop visibility on displayed twins', () => {
  it('offers "Set as stage drop" when right-clicking an archived loop-end twin on the route', () => {
    const spy = vi.spyOn(useGasPlanStore.getState(), 'setStageDropOverride');
    openPlanMenuAt(slot(SPUR, 2));
    render(<ContextMenu />);
    const btn = screen.getByRole('button', { name: /stage drop/i });
    fireEvent.click(btn);
    expect(spy).toHaveBeenCalledWith(0, slot(SPUR, 2));
  });

  it('offers "Set as stage drop" when right-clicking a merged junction foreign slot on the route', () => {
    openPlanMenuAt(slot(SPUR, 0));
    render(<ContextMenu />);
    expect(screen.getByRole('button', { name: /stage drop/i })).toBeInTheDocument();
  });

  it('hides stage drop on a keep-both closure end not traversed by the route', () => {
    seedStations(true);
    openPlanMenuAt(slot(SPUR, 2));
    render(<ContextMenu />);
    expect(screen.queryByRole('button', { name: /stage drop/i })).toBeNull();
  });

  it('hides stage drop on an unrelated off-route station', () => {
    openPlanMenuAt(slot(SPUR, 1));
    render(<ContextMenu />);
    expect(screen.queryByRole('button', { name: /stage drop/i })).toBeNull();
  });

  it('resolves displayed twins from SoA surveyData without iterating the lazy stations array', () => {
    const soa: Partial<SurveyData> = {
      stationCount: 6,
      stationLineIds: new Uint32Array([MAIN, MAIN, MAIN, SPUR, SPUR, SPUR]),
      stationIndices: new Uint32Array([0, 1, 2, 0, 1, 2]),
      stationIds: new Uint32Array([10, 11, 12, 10, 21, 22]),
      stationShown: new Map([
        [5, { id: 12, home_line: MAIN, foreign: true, loop_end: true, loop_closure: 1n }],
      ]),
    };
    const poisonStations = new Proxy([] as never[], {
      get(_target, prop) {
        if (prop === Symbol.iterator || prop === 'length') {
          throw new Error(`stations array should not be read when surveyData is present (accessed ${String(prop)})`);
        }
        return undefined;
      },
    });
    useProjectStore.setState({
      surveyData: soa as SurveyData,
      stations: poisonStations as never,
    });
    openPlanMenuAt(slot(SPUR, 2));
    render(<ContextMenu />);
    expect(screen.getByRole('button', { name: /stage drop/i })).toBeInTheDocument();
  });

  it('still matches an exact route slot when stations and surveyData are empty', () => {
    useProjectStore.setState({ surveyData: null, stations: [] as never });
    openPlanMenuAt(slot(MAIN, 2));
    render(<ContextMenu />);
    expect(screen.getByRole('button', { name: /stage drop/i })).toBeInTheDocument();
  });
});
