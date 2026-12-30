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
  geoIndex, hiddenLines: new Set(), themeColors, dpr: 1, imagery: false,
  selectedLineId: null, selectedShotId: null, selectedStationId: null, previewLineIds: [],
  hoveredLineId: null, hoveredSegmentLineIds: [], hoveredShotId: null, hoveredStationId: null, snappedStationId: null, highlightedStationIds: [],
  shotsVisible: true, stationsVisible: true, jumpsVisible: true, referencesVisible: true,
  anchoredLineIds: new Set(), immovableStationIds: new Set(), immovableShotIds: new Set(),
  dragId: null, dragMovingShots: new Map(), dragMovingStations: new Set(),
  sizes: { shotWidth: 2, shotHover: 4, shotSelected: 5, stationRadius: 4, stationStroke: 1, stationHover: 6, stationSelected: 5 },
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
});

describe('the gap hugs what is drawn', () => {
  const STROKE_GAP = 1.25;
  const MARKER_GAP = 0.75;
  const build = (over: Partial<FocusHaloInputs>, sizes: Partial<FocusHaloInputs['sizes']> = {}) =>
    buildHaloGroups({ ...base, ...over, sizes: { ...base.sizes, ...sizes } });
  /** The first group's first shot: drawn [half stroke, marker A, marker B]. */
  const shotRadii = (...args: Parameters<typeof build>) => {
    const { inner, innerA, innerB } = build(...args)[0]!.segments[0]!;
    return [inner - STROKE_GAP, innerA && innerA - MARKER_GAP, innerB && innerB - MARKER_GAP];
  };
  /** Drawn marker radius of every outlined station. */
  const markers = (...args: Parameters<typeof build>) =>
    build(...args).flatMap((g) => g.points.map((p) => p.inner - MARKER_GAP));

  it('a shot is outlined at its stroke, and swells only at its stations', () => {
    expect(shotRadii({ selectedLineId: '1' })).toEqual([2.5, 6.25, 6.25]); // 5 / 2; (4 + 1) * 5 / 4
    expect(shotRadii({ hoveredLineId: '1' })).toEqual([2, 7.5, 7.5]);
    expect(shotRadii({ selectedShotId: '1:101' })).toEqual([2.5, 5, 5]); // its line is not focused
    expect(shotRadii({ hoveredShotId: '1:101' })).toEqual([2, 5, 5]);
    expect(shotRadii({ selectedShotId: '1:101', stationsVisible: false })).toEqual([2.5, 0, 0]);
    // The zero datum, at one end only, is drawn at twice the size.
    expect(shotRadii({ selectedShotId: '2:201' })).toEqual([2.5, 10, 5]);
  });

  it('a station is outlined around its ring', () => {
    expect(markers({ selectedStationId: '1:1' })).toEqual([7.5]);
    expect(markers({ selectedStationId: '1:1', hoveredStationId: '1:1' })).toEqual([10]);
    expect(markers({ selectedStationId: '2:0' })).toEqual([10]);
    expect(markers({ snappedStationId: '1:1', stationsVisible: false })).toEqual([11]);
  });

  it('a base size larger than the focused one drawn over it is not cut', () => {
    const big = { stationRadius: 25 }; // the survey layer still draws radius 25 + stroke 1
    expect(markers({ selectedStationId: '1:1' }, big)).toEqual([26]);
    expect(markers({ hoveredStationId: '1:1' }, big)).toEqual([26]);
    expect(shotRadii({ selectedShotId: '1:101' }, big)).toEqual([2.5, 26, 26]);
    const thick = { shotWidth: 30 };
    expect(shotRadii({ selectedShotId: '1:101' }, thick)).toEqual([15, 5, 5]);
    expect(shotRadii({ hoveredShotId: '1:101' }, thick)).toEqual([15, 5, 5]);
  });

  it('a selected line that is hovered too takes the hover markers and the wider stroke', () => {
    const both = { selectedLineId: '1', hoveredLineId: '1' };
    expect(shotRadii(both, { stationHover: 20 })).toEqual([2.5, 25, 25]); // the hover stroke is thinner
    expect(shotRadii(both, { shotHover: 9 })).toEqual([4.5, 7.5, 7.5]);
    expect(shotRadii({ selectedLineId: '1', hoveredSegmentLineIds: ['1', '2'] })).toEqual([2.5, 7.5, 7.5]);
    // The selected station's own marker grows with its hovered line.
    expect(markers({ selectedStationId: '1:1', hoveredLineId: '1' }, { stationHover: 20 })).toEqual([25]);
  });

  it('lines previewed together each keep their own size', () => {
    const [group] = build({ previewLineIds: [1, 2], hoveredLineId: '2' });
    expect(group!.segments.map((s) => s.innerB - MARKER_GAP)).toEqual([6.25, 6.25, 6.25, 6.25, 7.5]);
  });

  it('does not grow a selected feature a move tool locked when it is hovered', () => {
    const fid = (index: number) => FEATURE_ID_STRIDE + index;
    const station = { selectedStationId: '1:1', hoveredStationId: '1:1' };
    expect(markers({ ...station, immovableStationIds: new Set([fid(1)]) })).toEqual([7.5]);
    expect(markers({ ...station, anchoredLineIds: new Set([1]) })).toEqual([7.5]);
    const shotFocus = { selectedShotId: '1:101', hoveredShotId: '1:101' };
    const wide = { shotHover: 9 };
    expect(shotRadii(shotFocus, wide)[0]).toBe(4.5);
    expect(shotRadii({ ...shotFocus, immovableShotIds: new Set([fid(101)]) }, wide)[0]).toBe(2.5);
    expect(shotRadii({ ...shotFocus, anchoredLineIds: new Set([1]) }, wide)[0]).toBe(2.5);
  });
});

describe('halo change detection', () => {
  it('ignores a rebuilt but equal input, and sees every field', () => {
    expect(sameHaloInputs(null, base)).toBe(false);
    expect(sameHaloInputs(base, { ...base, sizes: { ...base.sizes } })).toBe(true);
    expect(sameHaloInputs(base, { ...base, hoveredShotId: '1:101' })).toBe(false);
    expect(sameHaloInputs(base, { ...base, hiddenLines: new Set() })).toBe(false);
    expect(sameHaloInputs(base, { ...base, imagery: true })).toBe(false);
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
    expect(contrast(selected!.style.accent, selected!.style.gap)).toBeGreaterThan(3);
    expect(contrast(hover!.style.casing, hover!.style.gap)).toBeGreaterThan(3);
  });

  it.each(Object.keys(themeTokens))('%s: over imagery the bands show on dark and on bright terrain', (theme) => {
    const over = { themeColors: colorsOf(theme), imagery: true, selectedShotId: '1:101', hoveredLineId: '2' };
    expect(buildFocusHalo({ ...base, ...over })!.canvas).toBe('imagery');
    const [hover, selected] = buildHaloGroups({ ...base, ...over });
    const forest = [0.1, 0.15, 0.1] as const;
    const sand = [0.95, 0.93, 0.88] as const;
    for (const { style } of [hover!, selected!]) {
      expect(contrast(style.casing, forest)).toBeGreaterThan(4.5);
      expect(contrast(style.accent, forest)).toBeGreaterThan(3);
      expect(contrast(style.gap, sand)).toBeGreaterThan(10);
      expect(contrast(style.casing, style.gap)).toBeGreaterThan(4.5);
    }
  });

  it('knows a light canvas from a dark one', () => {
    const light = Object.keys(themeTokens).filter((theme) => isLightCanvas(colorsOf(theme).background));
    expect(light.sort()).toEqual(['kaleido_eink', 'light']);
  });

  it('brightens a muted accent on a dark canvas and keeps a gray gray', () => {
    const cave = haloAccent('#a89060', 'dark');
    expect(luminance(cave)).toBeGreaterThan(luminance([0xa8 / 255, 0x90 / 255, 0x60 / 255]));
    const [r, g, b] = haloAccent('#808080', 'dark');
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(0.02);
  });
});
