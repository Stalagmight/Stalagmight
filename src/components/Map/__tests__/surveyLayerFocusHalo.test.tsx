/**
 * What SurveyLayer hands the focus halo, and when: every interaction setter has
 * to reach it, and a refresh that changes nothing must not rebuild its buffers.
 * `Object.create` skips the heavy constructor, as in surveyLayerRaise.test.tsx.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('maplibre-gl', () => ({ default: {} }));

import SurveyLayer from '../SurveyLayer';
import { SurveyGeometryIndex } from '../surveyLayer/geometryIndex';
import type { FocusHaloRenderData } from '../surveyLayer/customRender/focusHaloLayer';
import { surveyDataFromLegacy } from '../../../types/survey-data';
import { getMapThemeColors } from '../../../utils/themeColors';
import type { Line } from '../../../types/ipc/Line';
import type { Station } from '../../../types/ipc/Station';

const shot = (id: number) => ({
  id, kind: 'Normal' as const, azimuth_in: 0, azimuth_out: 0, length: 10, depth_in: 0, depth_out: 0, pitch_in: null,
  pitch_out: null, left: null, right: null, up: null, down: null, comment: null, marker_index: null, temperature: null,
});
const lines: Line[] = [{
  id: 1, name: 'A', color: '#ff0000', direction: 'in', quality: 1, next_shot_id: 9, reverse_parity: false,
  gauge_shot_uuid: null, gauge_neighbour_uuid: null, shots: [shot(1), shot(2)],
}];
const stations: Station[] = [0, 1, 2].map((i) => ({
  station_ref: { line_id: 1, station_index: i }, coordinates: { x: i * 10, y: 0, z: 0 }, is_zero_datum: false,
  gps_coordinates: null, merged_with: [], id: 0, name: '', closures_with: [],
}));

type Layer = Pick<
  SurveyLayer,
  | 'setSelectedStation' | 'setSelectedShot' | 'setSelectedLine' | 'setPreviewLines' | 'setHoveredLine'
  | 'setImageryVisible' | 'setHoveredShot' | 'setHoveredStation' | 'setHighlightedStations' | 'applyThemeColors' | 'setShowJumps'
>;

function makeLayer() {
  const setHalo = vi.fn((_data: FocusHaloRenderData | null, _key: string) => {});
  const setOffset = vi.fn();
  const layer = Object.create(SurveyLayer.prototype) as Layer;
  Object.assign(layer, {
    map: { style: {}, getSource: () => undefined, getLayer: () => undefined },
    config: null,
    focusHalo: { setHalo, setOffset },
    focusHaloInputs: null,
    customRender: { setRaisedLine: vi.fn(), setLineSelect: vi.fn(), setLineHover: vi.fn(), setJumpShotsVisible: vi.fn() },
    dragGhost: { move: vi.fn(), isCustom: () => true },
    geoIndex: new SurveyGeometryIndex(surveyDataFromLegacy(lines, stations), null),
    hiddenLines: new Set(),
    themeColors: getMapThemeColors(),
    selectedStationId: null, selectedShotId: null, selectedLineId: null, previewLineIds: [],
    hoveredStationId: null, hoveredShotId: null, hoveredLineId: null, hoveredSegmentLineIds: [], snappedStationId: null, highlightedStationIds: [],
    stationsVisible: true, shotsVisible: true, showJumpsCached: true, showReferenceShotsCached: true,
    anchoredLineIds: new Set(), immovableStationFeatureIds: new Set(), immovableShotFeatureIds: new Set(),
    imageryVisible: false, dragOverlayOffset: null, dragGeneration: 0, dragMovingShots: new Map(), dragMovingStationKeys: new Set(),
    cachedLines: [], cachedStations: [], dragUpdateRaf: 1,
  });
  /** `[shots, stations, selection key]` of the last halo, null when empty. */
  const last = () => {
    const [data, key] = setHalo.mock.calls[setHalo.mock.calls.length - 1] ?? [null, ''];
    return data && [data.buffers.line.segmentCount, data.buffers.circle.pointCount, key !== ''];
  };
  return { layer, setHalo, setOffset, last };
}

describe('SurveyLayer feeds the focus halo', () => {
  it('from every selection, hover, preview and highlight setter', () => {
    const { layer, last } = makeLayer();
    const cases: [() => void, () => void, unknown][] = [
      [() => layer.setSelectedStation({ line_id: 1, station_index: 0 }), () => layer.setSelectedStation(null), [0, 1, true]],
      [() => layer.setSelectedShot(1, 2), () => layer.setSelectedShot(null, null), [1, 0, true]],
      [() => layer.setSelectedLine(1), () => layer.setSelectedLine(null), [2, 0, true]],
      [() => layer.setPreviewLines([1]), () => layer.setPreviewLines([]), [2, 0, true]],
      [() => layer.setHoveredLine(1), () => layer.setHoveredLine(null), [2, 0, false]],
      [() => layer.setHoveredShot(1, 1), () => layer.setHoveredShot(null, null), [1, 0, false]],
      [() => layer.setHoveredStation({ line_id: 1, station_index: 2 }), () => layer.setHoveredStation(null), [0, 1, false]],
      [() => layer.setHighlightedStations(['1:0', '1:1']), () => layer.setHighlightedStations([]), [0, 2, false]],
    ];
    for (const [set, clear, expected] of cases) {
      set();
      expect(last()).toEqual(expected);
      clear();
      expect(last()).toBeNull();
    }
  });

  it('rebuilds only when something it draws changed', () => {
    const { layer, setHalo } = makeLayer();
    layer.setSelectedLine(1);
    const built = setHalo.mock.calls.length;
    const refresh = () => (layer as unknown as { refreshInteractOverlay: () => void }).refreshInteractOverlay();
    refresh();
    refresh();
    expect(setHalo).toHaveBeenCalledTimes(built);
    layer.applyThemeColors(getMapThemeColors());
    expect(setHalo).toHaveBeenCalledTimes(built + 1);
  });

  it('waits for a style: a call while there is none neither throws nor counts as sent', () => {
    const { layer, setHalo, last } = makeLayer();
    const internal = layer as unknown as {
      map: { style: object | null };
      handleDprChange: () => void;
      resyncCustomRenderFromStore: () => void;
      syncCustomMeasurePath: () => void;
      refreshInteractOverlay: () => void;
    };
    internal.resyncCustomRenderFromStore = vi.fn();
    internal.syncCustomMeasurePath = vi.fn();
    internal.map.style = null;
    expect(() => {
      layer.setPreviewLines([1]);
      internal.handleDprChange();
    }).not.toThrow();
    expect(setHalo).not.toHaveBeenCalled();
    internal.map.style = {};
    internal.refreshInteractOverlay();
    expect(last()).toEqual([2, 0, true]);
  });

  it('the end of a drag clears the offset before the moved geometry is outlined', () => {
    const { layer, setHalo, setOffset } = makeLayer();
    layer.setSelectedLine(1);
    Object.assign(layer, { dragOverlayOffset: { dx: 5, dy: 6 }, dragGeneration: 1 });
    (layer as unknown as { clearDragOverlayFollow: () => void }).clearDragOverlayFollow();
    expect(setOffset).toHaveBeenLastCalledWith(0, 0);
    expect(setHalo).toHaveBeenCalledTimes(1);
  });

  it('restyles when satellite imagery goes on or off', () => {
    const { layer, setHalo } = makeLayer();
    const canvas = () => setHalo.mock.calls[setHalo.mock.calls.length - 1]![0]!.canvas;
    layer.setSelectedLine(1);
    expect(canvas()).toBe('dark');
    layer.setImageryVisible(true);
    expect(canvas()).toBe('imagery');
    layer.setImageryVisible(false);
    expect(canvas()).toBe('dark');
  });

  it('moves with a drag through the offset alone', () => {
    const { layer, setHalo, setOffset } = makeLayer();
    layer.setSelectedLine(1);
    const built = setHalo.mock.calls.length;
    const drag = layer as unknown as { updateDragPreview: (dx: number, dy: number) => void };
    drag.updateDragPreview(5, 6);
    drag.updateDragPreview(7, 8);
    expect(setOffset.mock.calls).toEqual([[5, 6], [7, 8]]);
    expect(setHalo).toHaveBeenCalledTimes(built);
  });
});
