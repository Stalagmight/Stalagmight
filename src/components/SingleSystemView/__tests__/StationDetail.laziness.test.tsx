/**
 * Regression suite: selecting a junction station in `DetailPanel` (including
 * hovering and clicking prev/next/other-line shots) and viewing/refreshing a
 * station on `DataTable`'s Stations tab must NOT materialize lazy `line.shots`.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { decode as msgpackDecode } from '@msgpack/msgpack';
import { buildResult, type BinaryEnvelope } from '../../../utils/loadProjectBinary';
import { encodeBinaryProjectState } from '../../../test/encodeBinaryState';
import { shotMaterialization } from '../../../types/survey-data';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import DetailPanel from '../DetailPanel';
import DataTable from '../DataTable';

vi.mock('../../../utils/ipc', () => ({
  invokeIpc: vi.fn().mockResolvedValue(null),
  getErrorMessage: (e: unknown) => String(e),
}));

function decodeJunctionFixture(comment: string | null = null) {
  const bytes = encodeBinaryProjectState({
    project: {
      name: 'Junction Survey',
      created_at: '2026-01-01T00:00:00Z',
      modified_at: '2026-01-01T00:00:00Z',
      lines: [
        {
          id: 1,
          name: 'Main',
          color: '#ff0000',
          shots: [
            { id: 100001, length: 10, azimuth_in: 0, azimuth_out: 0, depth_in: 5, depth_out: 6 },
            { id: 100002, length: 10, azimuth_in: 0, azimuth_out: 0, depth_in: 6, depth_out: 7 },
          ],
        },
        {
          id: 2,
          name: 'Side',
          color: '#00ff00',
          shots: [
            { id: 200001, length: 8, azimuth_in: 90, azimuth_out: 90, depth_in: 6, depth_out: 8 },
          ],
        },
      ],
    },
    stations: [
      { station_ref: { line_id: 1, station_index: 0 }, coordinates: { x: 0, y: 0, z: 5 }, id: 1, name: '0' },
      {
        station_ref: { line_id: 1, station_index: 1 },
        coordinates: { x: 0, y: 10, z: 6 },
        merged_with: [{ line_id: 2, station_index: 0 }],
        comment,
        id: 2,
        name: '1',
      },
      { station_ref: { line_id: 1, station_index: 2 }, coordinates: { x: 0, y: 20, z: 7 }, id: 3, name: '2' },
      {
        station_ref: { line_id: 2, station_index: 0 },
        coordinates: { x: 0, y: 10, z: 6 },
        merged_with: [{ line_id: 1, station_index: 1 }],
        comment,
        id: 2,
        name: '1',
      },
      { station_ref: { line_id: 2, station_index: 1 }, coordinates: { x: 8, y: 10, z: 8 }, id: 4, name: '1' },
    ],
    stats: {
      line_count: 2,
      shot_count: 3,
      total_length: 28,
      min_depth: 5,
      max_depth: 8,
      station_count: 4,
      junction_count: 1,
      loop_count: 0,
      penetration_distance: 20,
      first_survey_date: null,
      last_survey_date: null,
    },
    warnings: [],
  });
  return buildResult(msgpackDecode(bytes) as BinaryEnvelope, bytes.byteLength);
}

describe('StationDetail and DataTable laziness', () => {
  beforeEach(() => {
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    shotMaterialization.count = 0;
    const decoded = decodeJunctionFixture();
    useProjectStore.setState({
      project: decoded.project,
      stations: decoded.stations,
      surveyData: decoded.surveyData,
      stationsAdjusted: null,
      surveyDataAdjusted: null,
      stats: decoded.stats,
      warnings: [],
      frozenShots: [],
    } as never);
    useUIStore.setState({
      selection: { type: 'station', stationRef: { line_id: 1, station_index: 1 } },
      multiSelection: [],
      detailPanelTab: 'details',
      geometryMode: 'measured',
      hoveredShot: null,
    } as never);
  });

  it('renders a junction station and hovers/clicks prev, next, and other-line shots with zero shot materializations', () => {
    const { getByTestId } = render(<DetailPanel />);

    // Rendering StationDetail + StationOtherLineShots touched zero lazy getters.
    expect(shotMaterialization.count).toBe(0);
    for (const line of useProjectStore.getState().project!.lines) {
      expect(typeof Object.getOwnPropertyDescriptor(line, 'shots')!.get).toBe('function');
    }

    // Hover and click previous shot link (shot 100001) without materializing line.shots.
    const prevLink = getByTestId('shot-1-1-link');
    fireEvent.mouseEnter(prevLink);
    expect(useUIStore.getState().hoveredShot).toEqual({ lineId: 1, shotId: 100001 });
    expect(shotMaterialization.count).toBe(0);

    // Hover next shot link (shot 100002) without materializing line.shots.
    const nextLink = getByTestId('shot-1-2-link');
    fireEvent.mouseEnter(nextLink);
    expect(useUIStore.getState().hoveredShot).toEqual({ lineId: 1, shotId: 100002 });
    expect(shotMaterialization.count).toBe(0);

    // Hover and click the other-line shot link (shot 200001) reading shotId from surveyData.
    const otherShotRow = getByTestId('station-detail-other-shot-2-0');
    const otherLink = otherShotRow.querySelector('button');
    expect(otherLink).not.toBeNull();
    fireEvent.mouseEnter(otherLink!);
    expect(useUIStore.getState().hoveredShot).toEqual({ lineId: 2, shotId: 200001 });
    expect(shotMaterialization.count).toBe(0);

    fireEvent.click(prevLink);
    expect(useUIStore.getState().selection).toEqual({ type: 'shot', lineId: 1, shotId: 100001 });
    // Selecting shot 100001 transitions DetailPanel into ShotDetail for line 1;
    // line 2 (Side) must remain completely unmaterialized.
    expect(shotMaterialization.count).toBe(1);
    expect(
      typeof Object.getOwnPropertyDescriptor(useProjectStore.getState().project!.lines[1]!, 'shots')!.get,
    ).toBe('function');
  });

  it('DataTable stays at zero shot materializations on the Stations tab across station refreshes and materializes only on switching to Shots', () => {
    const initial = useProjectStore.getState().project!.lines;
    const { rerender, getByTestId } = render(<DataTable lines={initial} />);

    // Station selection switches DataTable to Stations tab -> zero shot materializations.
    expect(shotMaterialization.count).toBe(0);
    for (const line of initial) {
      expect(typeof Object.getOwnPropertyDescriptor(line, 'shots')!.get).toBe('function');
    }

    // Simulate a post-edit binary refresh with updated comment while staying on Stations tab.
    const refreshed = decodeJunctionFixture('updated note');
    useProjectStore.setState({
      project: refreshed.project,
      stations: refreshed.stations,
      surveyData: refreshed.surveyData,
    } as never);
    rerender(<DataTable lines={refreshed.project.lines} />);
    expect(shotMaterialization.count).toBe(0);
    for (const line of refreshed.project.lines) {
      expect(typeof Object.getOwnPropertyDescriptor(line, 'shots')!.get).toBe('function');
    }

    // Switching to the Shots tab materializes only the selected line (line 1), leaving line 2 lazy.
    fireEvent.click(getByTestId('data-table-view-shots'));
    expect(shotMaterialization.count).toBe(1);
    expect(typeof Object.getOwnPropertyDescriptor(refreshed.project.lines[1]!, 'shots')!.get).toBe('function');
  });
});
