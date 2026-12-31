/**
 * Regression tests for #844 P6:
 *   1. Narrow store selectors prevent `DetailPanel` from re-rendering on
 *      unrelated `projectStore` updates (render count measured independently
 *      of lookup work).
 *   2. Selecting stations, lines, closures, or project stats over a large
 *      `lazyStationArray` never scans or materializes unrelated stations.
 *   3. First, last, and missing references, closure-adjusted views, and
 *      switched projects all resolve accurately with zero stale-cache drift.
 *   4. Hot components stay free of broad no-selector `useProjectStore()` /
 *      `useUIStore()` subscriptions.
 */
import { Profiler } from 'react';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }));

import '../../../i18n';
import DetailPanel from '../DetailPanel';
import ReverseLineDialog from '../../Dialogs/ReverseLineDialog';
import { noteLazyLineCredits } from '../../../utils/projectPeople';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import {
  emptySurveyData,
  noteLazyLineShotCount,
  noteShotMaterialization,
  shotMaterialization,
  lazyStationArray,
  surveyDataWithAdjustedCoords,
  type SurveyData,
} from '../../../types/survey-data';
import type { Line, Project, ProjectStats, Station } from '../../../types/project';

function buildFixture(lineCount: number, shotsPerLine: number, namePrefix = 'P1') {
  const shotCount = lineCount * shotsPerLine;
  const stationsPerLine = shotsPerLine + 1;
  const stationCount = lineCount * stationsPerLine;

  const data: SurveyData = emptySurveyData();
  data.shotCount = shotCount;
  data.shotIds = new Uint32Array(shotCount);
  data.shotLineIds = new Uint32Array(shotCount);
  data.shotAzimuthIn = new Float32Array(shotCount);
  data.shotAzimuthOut = new Float32Array(shotCount);
  data.shotLength = new Float32Array(shotCount);
  data.shotDepthIn = new Float32Array(shotCount);
  data.shotDepthOut = new Float32Array(shotCount);
  data.shotPitchIn = new Float32Array(shotCount).fill(NaN);
  data.shotPitchOut = new Float32Array(shotCount).fill(NaN);
  data.shotLeft = new Float32Array(shotCount).fill(NaN);
  data.shotRight = new Float32Array(shotCount).fill(NaN);
  data.shotUp = new Float32Array(shotCount).fill(NaN);
  data.shotDown = new Float32Array(shotCount).fill(NaN);
  data.shotTemperature = new Float32Array(shotCount).fill(NaN);
  data.shotFlags = new Uint8Array(shotCount);
  data.shotMarkerIndex = new Int32Array(shotCount).fill(-1);

  data.stationCount = stationCount;
  data.stationLineIds = new Uint32Array(stationCount);
  data.stationIndices = new Uint32Array(stationCount);
  data.stationCoords = new Float64Array(stationCount * 3);
  data.stationFlags = new Uint8Array(stationCount);
  data.stationIds = new Uint32Array(stationCount);

  const lines: Line[] = [];
  let shotCursor = 0;
  let stationCursor = 0;
  for (let l = 1; l <= lineCount; l++) {
    const shots = [];
    data.lines.push({
      id: l,
      name: `${namePrefix} Line ${l}`,
      color: '#4a90e2',
      direction: 'in',
      quality: 1,
      next_shot_id: shotsPerLine + 1,
      shotOffset: shotCursor,
      shotCount: shotsPerLine,
    });
    for (let k = 0; k < shotsPerLine; k++) {
      const id = l * 100_000 + k + 1;
      data.shotIds[shotCursor] = id;
      data.shotLineIds[shotCursor] = l;
      data.shotLength[shotCursor] = 5;
      shots.push({
        id,
        azimuth_in: 90,
        azimuth_out: 270,
        length: 5,
        depth_in: 10,
        depth_out: 10,
        pitch_in: null,
        pitch_out: null,
        left: null,
        right: null,
        up: null,
        down: null,
        comment: null,
        kind: 'Normal' as const,
        marker_index: null,
        temperature: null,
      });
      shotCursor++;
    }
    lines.push({
      id: l,
      name: `${namePrefix} Line ${l}`,
      color: '#4a90e2',
      direction: 'in',
      quality: 1,
      next_shot_id: shotsPerLine + 1,
      reverse_parity: false,
      gauge_shot_uuid: null,
      gauge_neighbour_uuid: null,
      shots,
    });
    for (let s = 0; s < stationsPerLine; s++) {
      data.stationLineIds[stationCursor] = l;
      data.stationIndices[stationCursor] = s;
      data.stationCoords[stationCursor * 3] = s * 5;
      data.stationCoords[stationCursor * 3 + 1] = l * 10;
      data.stationCoords[stationCursor * 3 + 2] = 10 + l;
      data.stationIds[stationCursor] = stationCursor + 1;
      data.stationNames.set(stationCursor, `${namePrefix}-${l}-${s}`);
      stationCursor++;
    }
  }

  let materializations = 0;
  const origGet = data.stationGps.get.bind(data.stationGps);
  data.stationGps.get = ((key: number) => {
    materializations++;
    return origGet(key);
  }) as typeof data.stationGps.get;

  const stations = lazyStationArray(data);
  const project = {
    name: `${namePrefix} Cave`,
    file_path: `/tmp/${namePrefix}.stalx`,
    lines,
    station_merges: [],
    zero_datums: [],
    loop_closures: [],
  } as unknown as Project;

  const stats: ProjectStats = {
    line_count: lineCount,
    shot_count: shotCount,
    total_length: shotCount * 5,
    min_depth: 11,
    max_depth: 10 + lineCount,
    station_count: stationCount,
    junction_count: 0,
    loop_count: 0,
    penetration_distance: shotsPerLine * 5,
  };

  return {
    project,
    stations,
    surveyData: data,
    stats,
    getMaterializations: () => materializations,
    resetMaterializations: () => {
      materializations = 0;
    },
  };
}

beforeEach(() => {
  useUIStore.setState({
    detailPanelTab: 'details',
    appMode: 'survey',
    geometryMode: 'measured',
    selection: null,
    multiSelection: [],
    distanceGradientOrigin: null,
  });
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
});

describe('DetailPanel P6 performance and correctness invariants', () => {
  it('shows credited shots, lines, stations and ReverseLineDialog without expanding lazy lines', () => {
    const { project, stations, surveyData, stats } = buildFixture(2, 4);
    const before = shotMaterialization.count;
    const credit = { surveyors: [{ name: 'Ada' }], explorers: [], date: null };
    for (const line of project.lines) {
      const shots = line.shots;
      Object.defineProperty(line, 'shots', {
        configurable: true,
        get() {
          noteShotMaterialization();
          return shots;
        },
      });
      noteLazyLineShotCount(line, shots.length);
      noteLazyLineCredits(line, () => [credit], (i) => i === 1 ? credit : undefined);
    }
    useProjectStore.setState({ project, stations, surveyData, stats, warnings: [] });
    useUIStore.setState({ selection: { type: 'line', lineId: 2 } });
    render(<DetailPanel />);
    const assertCredit = (scope: string) => {
      const el = screen.getByTestId('detail-credit');
      expect(el.dataset.scope).toBe(scope);
      expect(el.textContent).toContain('Ada');
    };
    assertCredit('line');
    const shot = { type: 'shot' as const, lineId: 2, shotId: 200002 };
    act(() => useUIStore.setState({ selection: shot }));
    assertCredit('shot');
    act(() => useUIStore.setState({ multiSelection: [shot, { ...shot, lineId: 1, shotId: 100002 }] }));
    assertCredit('shots');
    act(() => useUIStore.setState({
      selection: { type: 'station', stationRef: { line_id: 2, station_index: 4 } },
      multiSelection: [],
      dialogData: { lineIds: [1, 2] },
    }));
    expect(screen.getByTestId('station-detail')).toBeTruthy();
    render(<ReverseLineDialog />);
    expect(screen.getByTestId('reverse-line-list').children).toHaveLength(2);
    expect(shotMaterialization.count).toBe(before);
  });

  it('does not re-render on unrelated projectStore updates (narrow selectors)', () => {
    const fx = buildFixture(10, 100); // 1,010 stations
    useProjectStore.setState({
      project: fx.project,
      stations: fx.stations,
      surveyData: fx.surveyData,
      stationsAdjusted: null,
      surveyDataAdjusted: null,
      warnings: [],
      stats: fx.stats,
      config: null,
      isDirty: false,
      isClosing: false,
      canUndo: false,
      canRedo: false,
      autosaveFailure: null,
    });
    useUIStore.setState({
      selection: { type: 'station', stationRef: { line_id: 10, station_index: 100 } },
    });

    let renders = 0;
    render(
      <Profiler id="detail-panel" onRender={() => { renders++; }}>
        <DetailPanel />
      </Profiler>,
    );

    expect(screen.getByTestId('station-detail')).toBeTruthy();
    const rendersAfterMount = renders;
    // Last station lookup should materialize only the selected station (measured + active),
    // never scanning the 1,010-station survey.
    expect(fx.getMaterializations()).toBeLessThanOrEqual(2);

    fx.resetMaterializations();
    act(() => {
      useProjectStore.setState({ isDirty: true });
      useProjectStore.setState({ isClosing: true });
      useProjectStore.setState({ canUndo: true, autosaveFailure: 'unrelated' });
      useProjectStore.setState({ canRedo: true });
      useProjectStore.setState({ isClosing: false, autosaveFailure: null });
      useProjectStore.setState({ projectOpenGeneration: 99 });
    });

    // Zero extra renders and zero lookups on unrelated store writes.
    expect(renders).toBe(rendersAfterMount);
    expect(fx.getMaterializations()).toBe(0);
  });

  it('renders ProjectStats, LineDetail, and StationDetail (with closures) without scanning all stations', () => {
    const fx = buildFixture(20, 50); // 1,020 stations
    // Attach a closure to the last station so ClosuresSection renders
    fx.surveyData.stationClosuresWith.set(fx.surveyData.stationCount - 1, [
      {
        closure_id: 1n,
        station_ref: { line_id: 1, station_index: 0 },
        via_station: null,
        is_transitive: false,
      },
    ]);
    fx.project.loop_closures = [
      {
        id: 1n,
        station_a: { line_id: 20, station_index: 50 },
        station_b: { line_id: 1, station_index: 0 },
        error_distance: 0.42,
      } as never,
    ];

    useProjectStore.setState({
      project: fx.project,
      stations: fx.stations,
      surveyData: fx.surveyData,
      stationsAdjusted: null,
      surveyDataAdjusted: null,
      warnings: [],
      stats: fx.stats,
      config: null,
    });

    // 1. ProjectStats transitioning from empty (stats: null) to loaded -> Rules of Hooks safe + 0 materializations
    useProjectStore.setState({ stats: null });
    fx.resetMaterializations();
    const { rerender } = render(<DetailPanel />);
    act(() => {
      useProjectStore.setState({ stats: fx.stats });
    });
    rerender(<DetailPanel />);
    expect(screen.getByTestId('project-stats-name').textContent).toBe('P1 Cave');
    expect(fx.getMaterializations()).toBe(0);

    // 2. LineDetail (last line) -> 0 station materializations
    fx.resetMaterializations();
    act(() => {
      useUIStore.setState({ selection: { type: 'line', lineId: 20 } });
    });
    rerender(<DetailPanel />);
    expect(screen.getByTestId('line-detail')).toBeTruthy();
    expect(fx.getMaterializations()).toBe(0);

    // 3. StationDetail on last station (including ClosuresSection) -> only the selected station
    fx.resetMaterializations();
    act(() => {
      useUIStore.setState({
        selection: { type: 'station', stationRef: { line_id: 20, station_index: 50 } },
      });
    });
    rerender(<DetailPanel />);
    expect(screen.getByTestId('station-detail')).toBeTruthy();
    expect(screen.getByTestId('closures-section')).toBeTruthy();
    expect(fx.getMaterializations()).toBeLessThanOrEqual(4);

    // 4. Missing station reference -> 0 materializations + "Selection not found"
    fx.resetMaterializations();
    act(() => {
      useUIStore.setState({
        selection: { type: 'station', stationRef: { line_id: 999, station_index: 0 } },
      });
    });
    rerender(<DetailPanel />);
    expect(screen.queryByTestId('station-detail')).toBeNull();
    expect(fx.getMaterializations()).toBe(0);
  });

  it('updates coordinates when switching to closureAdjusted view and clears stale data on project switch', () => {
    const fxA = buildFixture(5, 10, 'Alpha');
    const adjustedPlain: Station[] = Array.from({ length: fxA.surveyData.stationCount }, (_, g) => ({
      station_ref: {
        line_id: fxA.surveyData.stationLineIds[g]!,
        station_index: fxA.surveyData.stationIndices[g]!,
      },
      coordinates: {
        x: fxA.surveyData.stationCoords[g * 3]! + 7.25,
        y: fxA.surveyData.stationCoords[g * 3 + 1]!,
        z: fxA.surveyData.stationCoords[g * 3 + 2]!,
      },
      is_zero_datum: false,
      gps_coordinates: null,
      merged_with: [],
      id: fxA.surveyData.stationIds[g]!,
      name: fxA.surveyData.stationNames.get(g) ?? '',
    }));
    const surveyDataAdjusted = surveyDataWithAdjustedCoords(
      fxA.surveyData,
      Float64Array.from(adjustedPlain.flatMap((s) => [s.coordinates.x, s.coordinates.y, s.coordinates.z])),
    );

    useProjectStore.setState({
      project: fxA.project,
      stations: fxA.stations,
      surveyData: fxA.surveyData,
      stationsAdjusted: adjustedPlain,
      surveyDataAdjusted,
      warnings: [],
      stats: fxA.stats,
      config: null,
    });
    useUIStore.setState({
      selection: { type: 'station', stationRef: { line_id: 5, station_index: 10 } },
    });

    const { rerender } = render(<DetailPanel />);
    // Measured X for station 10 = 10 * 5 = 50.00 m
    expect(screen.getByTestId('station-detail').textContent).toContain('50.00');

    // Switch to closureAdjusted view -> X becomes 57.25 m
    act(() => {
      useUIStore.setState({ geometryMode: 'closureAdjusted' });
    });
    rerender(<DetailPanel />);
    expect(screen.getByTestId('station-detail').textContent).toContain('57.25');

    // Switch to a different project with only 2 lines -> station (5, 10) is now missing
    const fxB = buildFixture(2, 5, 'Beta');
    act(() => {
      useUIStore.setState({ geometryMode: 'measured' });
      useProjectStore.setState({
        project: fxB.project,
        stations: fxB.stations,
        surveyData: fxB.surveyData,
        stationsAdjusted: null,
        surveyDataAdjusted: null,
        stats: fxB.stats,
      });
    });
    rerender(<DetailPanel />);
    expect(screen.queryByTestId('station-detail')).toBeNull();

    // Selecting a valid station in Project B resolves Beta's data
    act(() => {
      useUIStore.setState({
        selection: { type: 'station', stationRef: { line_id: 2, station_index: 5 } },
      });
    });
    rerender(<DetailPanel />);
    expect(screen.getByTestId('station-detail').textContent).toContain('Beta Line 2');
  });

  it('prevents broad no-selector store subscriptions from creeping back across components and hooks', () => {
    const roots = ['src/components', 'src/hooks'];
    const broadCall = /\buse(?:Project|UI|GlobalView)Store\(\s*\)/;
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (entry === '__tests__') continue;
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full);
        } else if ((entry.endsWith('.ts') || entry.endsWith('.tsx')) && !entry.endsWith('.test.ts') && !entry.endsWith('.test.tsx')) {
          const code = stripComments(readFileSync(full, 'utf8'));
          if (broadCall.test(code)) offenders.push(full);
        }
      }
    };
    for (const r of roots) walk(resolve(process.cwd(), r));
    expect(offenders).toEqual([]);
  });
});
