import { describe, expect, it } from 'vitest';
import {
  buildFocusHalo,
  buildHaloGroups,
  haloAccent,
  haloSelectionKey,
  isLightCanvas,
  sameHaloInputs,
  type FocusHaloInputs,
} from '../focusHaloTargets';
import { SurveyGeometryIndex } from '../geometryIndex';
import { surveyDataFromLegacy } from '../../../../types/survey-data';
import { FEATURE_ID_STRIDE } from '../../../../utils/ids';
import { getMapThemeColors, type MapThemeColors } from '../../../../utils/themeColors';
import { themeTokens } from '../../../../theme/tokens';
import type { Line } from '../../../../types/ipc/Line';
import type { ShotKind } from '../../../../types/ipc/ShotKind';
import type { Station } from '../../../../types/ipc/Station';

const shot = (id: number, kind: ShotKind = 'Normal') => ({
  id, kind, azimuth_in: 0, azimuth_out: 0, length: 10, depth_in: 0, depth_out: 0, pitch_in: null, pitch_out: null,
  left: null, right: null, up: null, down: null, comment: null, marker_index: null, temperature: null,
});
const line = (id: number, shots: ReturnType<typeof shot>[]): Line => ({
  id, name: `L${id}`, color: '#ff0000', direction: 'in', quality: 1, next_shot_id: 10, reverse_parity: false,
  gauge_shot_uuid: null, gauge_neighbour_uuid: null, shots,
});
const station = (line_id: number, station_index: number, x: number, y: number, zero = false): Station => ({
  station_ref: { line_id, station_index }, coordinates: { x, y, z: 0 }, is_zero_datum: zero, gps_coordinates: null,
  merged_with: [], id: 0, name: '', closures_with: [],
});

/** Line 1: two shots, then a reference and a jump. Line 2: one shot from the datum. */
const geoIndex = new SurveyGeometryIndex(
  surveyDataFromLegacy(
    [line(1, [shot(101), shot(102), shot(103, 'Reference'), shot(104, 'Jump')]), line(2, [shot(201)])],
    [
      station(1, 0, 0, 0), station(1, 1, 10, 0), station(1, 2, 20, 0), station(1, 3, 30, 0), station(1, 4, 40, 0),
      station(2, 0, 0, 50, true), station(2, 1, 10, 50),
    ],
  ),
  null,
);

const themeColors = getMapThemeColors();
const base: FocusHaloInputs = {
  geoIndex, hiddenLines: new Set(), themeColors, dpr: 1,
  selectedLineId: null, selectedShotId: null, selectedStationId: null, previewLineIds: [],
  hoveredLineId: null, hoveredSegmentLineIds: [], hoveredShotId: null, hoveredStationId: null, snappedStationId: null, highlightedStationIds: [],
  shotsVisible: true, stationsVisible: true, jumpsVisible: true, referencesVisible: true,
  anchoredLineIds: new Set(), immovableStationIds: new Set(), immovableShotIds: new Set(),
  dragId: null, dragMovingShots: new Map(), dragMovingStations: new Set(),
  sizes: { shotWidth: 2, shotHover: 4, shotSelected: 3, stationRadius: 4, stationStroke: 1, stationHover: 6, stationSelected: 5 },
};
/** Per group: is it the selection, how many shots / stations it outlines. */
const groups = (over: Partial<FocusHaloInputs>) =>
  buildHaloGroups({ ...base, ...over }).map((g) => [
    g.style.pulses ? 'selected' : 'hover', g.segments.length, g.points.length,
  ]);

describe('halo targets', () => {
  it('nothing focused, no geometry or an unknown id draws nothing', () => {
    expect(buildFocusHalo(base)).toBeNull();
    expect(groups({ selectedLineId: '1', geoIndex: null })).toEqual([]);
    expect(groups({ selectedShotId: '1:999', hoveredStationId: '9:0', selectedLineId: '77' })).toEqual([]);
    expect(groups({ selectedShotId: 'nonsense', hoveredStationId: 'x:1' })).toEqual([]);
  });

  it('outlines a station, a shot and a whole line', () => {
    expect(groups({ selectedStationId: '1:2' })).toEqual([['selected', 0, 1]]);
    expect(groups({ selectedShotId: '1:102' })).toEqual([['selected', 1, 0]]);
    expect(groups({ selectedLineId: '1' })).toEqual([['selected', 4, 0]]);
  });

  it('a dialog preview is outlined with the selection, each line once', () => {
    expect(groups({ selectedLineId: '1', previewLineIds: [1, 2] })).toEqual([['selected', 5, 0]]);
  });

  it('hovers are separate, and a selected feature keeps its own halo', () => {
    expect(groups({ hoveredShotId: '1:101' })).toEqual([['hover', 1, 0]]);
    expect(groups({ hoveredLineId: '2', selectedStationId: '1:0' })).toEqual([['hover', 1, 0], ['selected', 0, 1]]);
    expect(groups({ hoveredStationId: '1:0', selectedStationId: '1:0' })).toEqual([['selected', 0, 1]]);
    expect(groups({ hoveredLineId: '1', selectedLineId: '1' })).toEqual([['selected', 4, 0]]);
  });

  it('a hidden kind, shots or stations toggle leaves no halo over nothing', () => {
    // The jump's far station is drawn only with jumps; the reference's end still touches the jump.
    expect(groups({ selectedLineId: '1', jumpsVisible: false })).toEqual([['selected', 3, 0]]);
    expect(groups({ selectedLineId: '1', jumpsVisible: false, referencesVisible: false })).toEqual([['selected', 2, 0]]);
    expect(groups({ selectedShotId: '1:103', referencesVisible: false })).toEqual([]);
    expect(groups({ selectedStationId: '1:4', jumpsVisible: false })).toEqual([]);
    expect(groups({ selectedShotId: '1:101', shotsVisible: false })).toEqual([]);
    expect(groups({ selectedStationId: '1:1', stationsVisible: false })).toEqual([]);
    // Shots off, stations on: the line is its station markers.
    expect(groups({ selectedLineId: '1', shotsVisible: false })).toEqual([['selected', 0, 5]]);
    expect(groups({ selectedLineId: '1', shotsVisible: false, stationsVisible: false })).toEqual([]);
  });

  it('a line in a hidden section is not outlined', () => {
    const hidden = new SurveyGeometryIndex(
      surveyDataFromLegacy([line(1, [shot(101)])], [station(1, 0, 0, 0), station(1, 1, 10, 0)]), null, new Set([1]),
    );
    expect(groups({ geoIndex: hidden, selectedLineId: '1', hoveredStationId: '1:0', selectedShotId: '1:101' })).toEqual([]);
  });

  it('snap and dialog markers are outlined even while stations are hidden', () => {
    const markers = { highlightedStationIds: ['1:0', '2:1'], snappedStationId: '1:0' };
    expect(groups({ ...markers, stationsVisible: false })).toEqual([['hover', 0, 2]]);
  });

  it('a feature a move tool locked gives no hover halo', () => {
    const fid = (lineId: number, index: number) => lineId * FEATURE_ID_STRIDE + index;
    expect(groups({ hoveredShotId: '1:101', anchoredLineIds: new Set([1]) })).toEqual([]);
    expect(groups({ hoveredLineId: '1', anchoredLineIds: new Set([1]) })).toEqual([]);
    expect(groups({ hoveredShotId: '1:101', immovableShotIds: new Set([fid(1, 101)]) })).toEqual([]);
    expect(groups({ hoveredStationId: '1:1', immovableStationIds: new Set([fid(1, 1)]) })).toEqual([]);
    expect(groups({ hoveredStationId: '1:1', immovableShotIds: new Set([fid(1, 1)]) })).toHaveLength(1);
  });

  it('flags only the vertices a drag moves', () => {
    const drag = {
      selectedLineId: '1', dragId: 3, dragMovingStations: new Set(['1:1']),
      dragMovingShots: new Map([['1:101', 'to'], ['1:102', 'from']] as const),
    };
    const [group] = buildHaloGroups({ ...base, ...drag });
    expect(group!.segments.map((s) => [s.moveA, s.moveB])).toEqual([
      [false, true], [true, false], [false, false], [false, false],
    ]);
    const [grabbed] = buildHaloGroups({ ...base, ...drag, selectedLineId: null, selectedStationId: '1:1' });
    expect(grabbed!.points[0]!.move).toBe(true);
    const [after] = buildHaloGroups({ ...base, ...drag, dragId: null });
    expect(after!.segments.some((s) => s.moveA || s.moveB)).toBe(false);
  });

  it('the gap clears the marker it surrounds', () => {
    const inner = (over: Partial<FocusHaloInputs>) => buildHaloGroups({ ...base, ...over })[0]!.style.innerPx;
    expect(inner({ selectedShotId: '1:101' })).toBeGreaterThan(5); // its end stations, radius 4 + stroke 1
    expect(inner({ selectedShotId: '1:101', stationsVisible: false })).toBe(3);
    expect(inner({ selectedStationId: '1:1' })).toBeGreaterThan(7.5); // 5 + the 2.5 px ring
    expect(inner({ selectedStationId: '1:1', hoveredStationId: '1:1' })).toBeGreaterThan(10); // 6 + 4
    expect(inner({ selectedStationId: '2:0' })).toBeGreaterThan(10); // zero datum: drawn at twice the size
  });
});

describe('the gap with custom sizes', () => {
  const inner = (over: Partial<FocusHaloInputs>, sizes: Partial<FocusHaloInputs['sizes']> = {}) =>
    buildHaloGroups({ ...base, ...over, sizes: { ...base.sizes, ...sizes } }).map((g) => g.style.innerPx);
  const GAP = 1.5;

  it('clears a base marker larger than the focused one drawn over it', () => {
    const big = { stationRadius: 25 }; // the survey layer still draws radius 25 + stroke 1
    expect(inner({ selectedStationId: '1:1' }, big)).toEqual([26 + GAP]);
    expect(inner({ hoveredStationId: '1:1' }, big)).toEqual([26 + GAP]);
    expect(inner({ selectedShotId: '1:101' }, big)).toEqual([26 + GAP]);
    expect(inner({ selectedStationId: '2:0' }, big)).toEqual([52 + GAP]); // zero datum
    const thick = { shotWidth: 30, stationRadius: 1 };
    expect(inner({ selectedShotId: '1:101' }, thick)).toEqual([15 + GAP]);
    expect(inner({ hoveredShotId: '1:101' }, thick)).toEqual([15 + GAP]);
  });

  it('takes the hover size of a selected line that is hovered too', () => {
    const wide = { stationHover: 20 }; // markers (4 + 1) * 20 / 4
    expect(inner({ selectedLineId: '1' }, wide)).toEqual([6.25 + GAP]);
    expect(inner({ selectedLineId: '1', hoveredLineId: '1' }, wide)).toEqual([25 + GAP]);
    expect(inner({ selectedLineId: '1', hoveredSegmentLineIds: ['1', '2'] }, wide)).toEqual([25 + GAP]);
    // Hover replaces the selection size, also when it is the smaller one.
    expect(inner({ selectedLineId: '1', hoveredLineId: '1' }, { stationHover: 4 })).toEqual([5 + GAP]);
    // A dialog preview outlines both lines together, around the larger.
    expect(inner({ previewLineIds: [1, 2], hoveredLineId: '2' }, wide)).toEqual([25 + GAP]);
    // The selected station's own marker grows with its hovered line.
    expect(inner({ selectedStationId: '1:1', hoveredLineId: '1' }, wide)).toEqual([25 + GAP, 25 + GAP]);
  });

  it('does not grow a selected feature a move tool locked when it is hovered', () => {
    const fid = (index: number) => FEATURE_ID_STRIDE + index;
    const station = { selectedStationId: '1:1', hoveredStationId: '1:1' };
    const free = inner(station)[0]!;
    const plain = inner({ selectedStationId: '1:1' })[0]!;
    expect(free).toBeGreaterThan(plain);
    expect(inner({ ...station, immovableStationIds: new Set([fid(1)]) })).toEqual([plain]);
    expect(inner({ ...station, anchoredLineIds: new Set([1]) })).toEqual([plain]);

    const shotFocus = { selectedShotId: '1:101', hoveredShotId: '1:101', stationsVisible: false };
    expect(inner(shotFocus)).toEqual([2 + GAP]);
    expect(inner({ ...shotFocus, immovableShotIds: new Set([fid(101)]) })).toEqual([1.5 + GAP]);
    expect(inner({ ...shotFocus, anchoredLineIds: new Set([1]) })).toEqual([1.5 + GAP]);
  });
});

describe('halo change detection', () => {
  it('ignores a rebuilt but equal input, and sees every field', () => {
    expect(sameHaloInputs(null, base)).toBe(false);
    expect(sameHaloInputs(base, { ...base, sizes: { ...base.sizes } })).toBe(true);
    expect(sameHaloInputs(base, { ...base, hoveredShotId: '1:101' })).toBe(false);
    expect(sameHaloInputs(base, { ...base, hiddenLines: new Set() })).toBe(false);
    expect(sameHaloInputs(base, { ...base, sizes: { ...base.sizes, stationRadius: 9 } })).toBe(false);
  });

  it('the pulse key follows the selection and the preview, not the hover', () => {
    expect(haloSelectionKey({ ...base, hoveredShotId: '1:101', highlightedStationIds: ['1:0'] })).toBe('');
    const keys = [
      { selectedLineId: '1' }, { selectedStationId: '1:1' }, { selectedShotId: '1:1' }, { previewLineIds: [1, 2] },
    ].map((over) => haloSelectionKey({ ...base, ...over }));
    expect(new Set([...keys, '']).size).toBe(5);
  });
});

describe('halo colors', () => {
  const luminance = ([r, g, b]: readonly [number, number, number]): number => {
    const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const contrast = (a: readonly [number, number, number], b: readonly [number, number, number]): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };
  const colorsOf = (theme: string): MapThemeColors => {
    const own = (themeTokens as Record<string, Record<string, string>>)[theme]!;
    const token = (name: string) => own[name] ?? (themeTokens.dark as Record<string, string>)[name]!;
    return {
      ...themeColors,
      background: token('--cc-map-background'), strokeColor: token('--cc-stroke-color'),
      hoverHighlight: token('--cc-hover-highlight'), selectHighlight: token('--cc-select-highlight'),
      snapColor: token('--cc-snap-color'),
    };
  };

  it.each(Object.keys(themeTokens))('%s: casing and glow stand out from the canvas', (theme) => {
    const colors = colorsOf(theme);
    const [hover, selected] = buildHaloGroups({ ...base, themeColors: colors, selectedShotId: '1:101', hoveredLineId: '2' });
    expect(contrast(selected!.style.casing, selected!.style.gap)).toBeGreaterThan(4.5);
    expect(contrast(selected!.style.glow, selected!.style.gap)).toBeGreaterThan(3);
    expect(contrast(hover!.style.casing, hover!.style.gap)).toBeGreaterThan(3);
  });

  it('knows a light canvas from a dark one', () => {
    const light = Object.keys(themeTokens).filter((theme) => isLightCanvas(colorsOf(theme).background));
    expect(light.sort()).toEqual(['kaleido_eink', 'light']);
  });

  it('brightens a muted accent on a dark canvas and keeps a gray gray', () => {
    const cave = haloAccent('#a89060', false);
    expect(luminance(cave)).toBeGreaterThan(luminance([0xa8 / 255, 0x90 / 255, 0x60 / 255]));
    const [r, g, b] = haloAccent('#808080', false);
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(0.02);
  });
});
