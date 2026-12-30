/**
 * Visibility-mask regression & invariant tests.
 *
 * Verifies:
 *  - Pure mask helpers (`diffHiddenLineIds`, `coalesceVertexSpans`,
 *    `changedLinesIntersectViewport`).
 *  - `SurveyCustomController`: toggling hidden lines / temporary reveal updates
 *    ONLY the changed lines' `a_hide` vertex ranges via `gl.bufferSubData`
 *    (zero `gl.bufferData` rebuilds), composes cleanly with `setDragHide`,
 *    `tryIncremental`, `tryColorOnly`, and `previewColors`, and stays
 *    byte-identical to a from-scratch build.
 *  - `SurveyLabelController` / `buildLabelDescriptors` / `labelMergeGroups`:
 *    hidden lines emit zero labels across all 7 kinds, free declutter space,
 *    re-elect merged junction representatives onto visible slots, skip label
 *    rebuilds on off-screen toggles, and stay equivalent under precomputed
 *    line-AABB viewport scoping.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { Map as MaplibreMap } from 'maplibre-gl';
import { emptySurveyData, type SurveyData } from '../../../../../types/survey-data';
import { getMapThemeColors } from '../../../../../utils/themeColors';
import { SurveyCustomController, type CustomSyncParams } from '../controller';
import { SurveyLabelController } from '../labelController';
import { CUSTOM_LABELS_SYNC_HOOK } from '../labelsGate';
import type { LoopClosure } from '../../../../../types/project';
import { buildLabelDescriptors, type ViewportRel } from '../labelTessellate';
import { GlyphAtlas, type GlyphRasterizer } from '../glyphAtlas';
import { computeMercatorAnchor } from '../mercator';
import { labelColorContextFrom } from '../labelText';
import { LABEL_KIND } from '../labelShaders';
import {
  MAX_HIDE_SUB_UPLOADS,
  changedLinesIntersectViewport,
  coalesceVertexSpans,
  diffHiddenLineIds,
} from '../visibilityMask';
import { FakeGl, FakeWebGLBuffer } from './fakeGl';

const themeColors = getMapThemeColors();

function baseColorCtx() {
  return {
    showDepthGradient: false,
    depthRange: { min: 0, max: 50 },
    depthScale: null,
    themeColors,
    showIssueSeverity: false,
    issueScores: undefined,
    issuePalette: null,
    overlay: null,
    commentTint: false,
    planIdleTint: false,
  };
}

/** Build a synthetic multi-line survey where each line has `shotsPerLine`
 *  shots and `shotsPerLine + 1` stations, placed at `y = lineIdx * yStep`. */
function makeMultiLineSurvey(
  lineCount: number,
  shotsPerLine = 3,
  yStep = 50,
): SurveyData {
  const totalShots = lineCount * shotsPerLine;
  const totalStations = lineCount * (shotsPerLine + 1);
  const d = emptySurveyData();
  d.shotCount = totalShots;
  d.stationCount = totalStations;
  d.shotIds = new Uint32Array(totalShots);
  d.shotLineIds = new Uint32Array(totalShots);
  d.shotAzimuthIn = new Float32Array(totalShots);
  d.shotAzimuthOut = new Float32Array(totalShots);
  d.shotLength = new Float32Array(totalShots);
  d.shotDepthIn = new Float32Array(totalShots);
  d.shotDepthOut = new Float32Array(totalShots);
  d.shotPitchIn = new Float32Array(totalShots);
  d.shotPitchOut = new Float32Array(totalShots);
  d.shotLeft = new Float32Array(totalShots);
  d.shotRight = new Float32Array(totalShots);
  d.shotUp = new Float32Array(totalShots);
  d.shotDown = new Float32Array(totalShots);
  d.shotTemperature = new Float32Array(totalShots);
  d.shotFlags = new Uint8Array(totalShots);
  d.shotMarkerIndex = new Int32Array(totalShots).fill(-1);
  d.stationLineIds = new Uint32Array(totalStations);
  d.stationIndices = new Uint32Array(totalStations);
  d.stationCoords = new Float64Array(totalStations * 3);
  d.stationFlags = new Uint8Array(totalStations);
  d.stationIds = new Uint32Array(totalStations);

  let stCursor = 0;
  for (let li = 0; li < lineCount; li++) {
    const lineId = li + 1;
    const shotOffset = li * shotsPerLine;
    d.lines.push({
      id: lineId,
      name: `Line ${lineId}`,
      color: '#38bdf8',
      direction: 'in',
      quality: 1,
      next_shot_id: shotsPerLine + 1,
      shotOffset,
      shotCount: shotsPerLine,
    });
    for (let s = 0; s <= shotsPerLine; s++) {
      d.stationLineIds[stCursor] = lineId;
      d.stationIndices[stCursor] = s;
      d.stationCoords[stCursor * 3] = s * 10;
      d.stationCoords[stCursor * 3 + 1] = li * yStep;
      d.stationCoords[stCursor * 3 + 2] = -10;
      d.stationIds[stCursor] = stCursor + 1;
      stCursor++;
    }
    for (let sh = 0; sh < shotsPerLine; sh++) {
      const gi = shotOffset + sh;
      d.shotIds[gi] = sh + 1;
      d.shotLineIds[gi] = lineId;
      d.shotAzimuthIn[gi] = 90;
      d.shotAzimuthOut[gi] = 270;
      d.shotLength[gi] = 10;
      d.shotDepthIn[gi] = -10;
      d.shotDepthOut[gi] = -10;
    }
  }
  return d;
}

class TrackingGl extends FakeGl {
  readonly bufferDataLog: Array<{ bytes: number }> = [];
  readonly bufferSubDataLog: Array<{ dstByteOffset: number; bytes: number }> = [];

  // Minimal texture stubs needed by SurveyCustomLabelLayer
  readonly TEXTURE_2D = 0x0de1;
  readonly TEXTURE0 = 0x84c0;
  readonly R8 = 0x8229;
  readonly RED = 0x1903;
  readonly UNPACK_ALIGNMENT = 0x0cf5;
  readonly TEXTURE_MIN_FILTER = 0x2801;
  readonly TEXTURE_MAG_FILTER = 0x2800;
  readonly TEXTURE_WRAP_S = 0x2802;
  readonly TEXTURE_WRAP_T = 0x2803;
  readonly LINEAR = 0x2601;
  readonly CLAMP_TO_EDGE = 0x812f;

  override bufferData(target: number, data: ArrayBufferView | null, usage: number): void {
    super.bufferData(target, data as ArrayBufferView, usage);
    this.bufferDataLog.push({ bytes: data ? data.byteLength : 0 });
  }

  override bufferSubData(
    target: number,
    dstByteOffset: number,
    src: ArrayBufferView,
    _srcOffset?: number,
    length?: number,
  ): void {
    super.bufferSubData(target, dstByteOffset, src);
    const elemBytes = (src as unknown as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
    const bytes = length !== undefined ? length * elemBytes : src.byteLength;
    this.bufferSubDataLog.push({ dstByteOffset, bytes });
  }

  createTexture() { return {}; }
  deleteTexture() {}
  bindTexture() {}
  pixelStorei() {}
  texParameteri() {}
  texImage2D() {}
  texSubImage2D() {}
  activeTexture() {}

  resetLogs(): void {
    this.bufferDataLog.length = 0;
    this.bufferSubDataLog.length = 0;
  }
}

function makeMap(
  gl: TrackingGl,
  bounds?: { w: number; s: number; e: number; n: number },
  zoom = 16,
) {
  let currentBounds = bounds;
  let currentZoom = zoom;
  const listeners = new Map<string, Array<() => void>>();
  const layers = new Map<string, { onAdd?: (m: unknown, g: unknown) => void; onRemove?: (m: unknown, g: unknown) => void }>();
  const repaints = { count: 0 };
  const map = {
    getStyle: () => ({ layers: [] }),
    getLayer: (id: string) => layers.get(id),
    addLayer: (layer: { id: string; onAdd?: (m: unknown, g: unknown) => void }) => {
      layers.set(layer.id, layer);
      layer.onAdd?.(map, gl);
    },
    removeLayer: (id: string) => {
      const l = layers.get(id);
      layers.delete(id);
      l?.onRemove?.(map, gl);
    },
    triggerRepaint: () => { repaints.count++; },
    on: (ev: string, fn: () => void) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    off: (ev: string, fn: () => void) => {
      const list = listeners.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    getZoom: () => currentZoom,
    getCanvas: () => ({ clientWidth: 1280, clientHeight: 800, width: 1280, height: 800 }),
    getBounds: () =>
      currentBounds
        ? {
            getWest: () => currentBounds!.w,
            getSouth: () => currentBounds!.s,
            getEast: () => currentBounds!.e,
            getNorth: () => currentBounds!.n,
          }
        : undefined,
    isMoving: () => false,
    __setBounds: (b: { w: number; s: number; e: number; n: number }) => { currentBounds = b; },
    __setZoom: (z: number) => { currentZoom = z; },
    __emit: (ev: string) => { for (const fn of listeners.get(ev) ?? []) fn(); },
    __repaints: repaints,
  };
  return map as unknown as MaplibreMap & {
    __setBounds: (b: { w: number; s: number; e: number; n: number }) => void;
    __setZoom: (z: number) => void;
    __emit: (ev: string) => void;
    __repaints: { count: number };
  };
}

function makeFakeAtlas(): GlyphAtlas {
  const rasterizer: GlyphRasterizer = () => ({
    data: new Uint8ClampedArray(30 * 30),
    width: 30,
    height: 30,
    glyphWidth: 14,
    glyphHeight: 18,
    glyphTop: 14,
    glyphLeft: 0,
    glyphAdvance: 14,
  });
  return new GlyphAtlas({ rasterizer });
}

describe('visibilityMask pure helpers', () => {
  it('diffHiddenLineIds returns symmetric difference and short-circuits equal sets', () => {
    const s = new Set([1, 2]);
    expect(diffHiddenLineIds(s, s)).toEqual([]);
    expect(diffHiddenLineIds(new Set(), new Set())).toEqual([]);
    expect(diffHiddenLineIds(new Set([1, 2]), new Set([1, 2]))).toEqual([]);
    expect(diffHiddenLineIds(new Set([1, 2]), new Set([2, 3])).sort()).toEqual([1, 3]);
    expect(diffHiddenLineIds(new Set(), new Set([4, 5])).sort()).toEqual([4, 5]);
  });

  it('coalesceVertexSpans sorts and merges adjacent and overlapping spans', () => {
    expect(coalesceVertexSpans([])).toEqual([]);
    expect(coalesceVertexSpans([[16, 8]])).toEqual([[16, 8]]);
    expect(coalesceVertexSpans([[16, 8], [0, 8], [8, 8], [40, 4]])).toEqual([
      [0, 24],
      [40, 4],
    ]);
  });

  it('changedLinesIntersectViewport detects AABB overlap, precomputed lineBounds, and closure midpoints', () => {
    const vp: ViewportRel = { minX: -1, maxX: 1, minY: -1, maxY: 1 };
    // Line 1: stations at (-5, 0) and (5, 0) -> endpoints outside, segment spans viewport
    // Line 2: stations at (10, 10) and (12, 10) -> completely outside
    // Line 3: stations at (-10, -10) and (-12, -10) -> completely outside, but closure to Line 2 puts midpoint at (0, 0) inside viewport!
    const rel = Float32Array.from([-5, 0, 5, 0, 10, 10, 12, 10, -10, -10, -12, -10]);
    const lookup = new Map<number, Map<number, number>>([
      [1, new Map([[0, 0], [1, 1]])],
      [2, new Map([[0, 2], [1, 3]])],
      [3, new Map([[0, 4], [1, 5]])],
    ]);
    const lineBounds = Float32Array.from([
      -5, 0, 5, 0,
      10, 10, 12, 10,
      -12, -10, -10, -10,
    ]);
    const lineIdxById = new Map<number, number>([[1, 0], [2, 1], [3, 2]]);

    expect(changedLinesIntersectViewport([1], vp, rel, lookup)).toBe(true);
    expect(changedLinesIntersectViewport([2], vp, rel, lookup)).toBe(false);
    // Precomputed lineBounds fast path agrees with full lookup scan
    expect(changedLinesIntersectViewport([1], vp, rel, lookup, null, lineBounds, lineIdxById)).toBe(true);
    expect(changedLinesIntersectViewport([2], vp, rel, lookup, null, lineBounds, lineIdxById)).toBe(false);

    // Closure-midpoint branch: changed line 3 is outside viewport, yet its closure to line 2 has midpoint (0, 0) inside vp
    const closure: LoopClosure = {
      id: 9n,
      station_a: { line_id: 2, station_index: 0 },
      station_b: { line_id: 3, station_index: 0 },
      error_percentage: 1.5,
      misclosure_distance: 1.0,
      horizontal_misclosure: 1.0,
      vertical_misclosure: 0,
      path_length: 100,
      is_aligned: false,
      strategy: 'LeastSquaresWeighted',
    };
    expect(changedLinesIntersectViewport([3], vp, rel, lookup, [closure], lineBounds, lineIdxById)).toBe(true);
    // Unrelated closure between lines 1 and 2 does not force line 3 to intersect
    const otherClosure: LoopClosure = { ...closure, station_b: { line_id: 1, station_index: 0 } };
    expect(changedLinesIntersectViewport([3], vp, rel, lookup, [otherClosure], lineBounds, lineIdxById)).toBe(false);

    // Conservative fallback when precomputed data is absent
    expect(changedLinesIntersectViewport([2], vp, null, null)).toBe(true);
  });
});

describe('SurveyCustomController visibility mask', () => {
  beforeEach(() => {
    vi.stubGlobal('WebGL2RenderingContext', TrackingGl);
    vi.stubGlobal('WebGLBuffer', FakeWebGLBuffer);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function syncParams(
    surveyData: SurveyData,
    hiddenLineIds?: ReadonlySet<number>,
    overrides: Partial<CustomSyncParams> = {},
  ): CustomSyncParams {
    return {
      surveyData,
      gpsOrigin: null,
      colorCtx: baseColorCtx(),
      shotWidthPx: 2,
      stationRadiusPx: 3,
      stationStrokePx: 1,
      hiddenLineIds,
      ...overrides,
    };
  }

  function readHideBuffers(ctrl: SurveyCustomController): { lineHide: Float32Array; circleHide: Float32Array } {
    const data = (ctrl as unknown as { lastData: { line: { hide: Float32Array }; circle: { hide: Float32Array } } }).lastData;
    return { lineHide: data.line.hide, circleHide: data.circle.hide };
  }

  it('sub-uploads only changed line ranges (zero bufferData) across hide, temporary reveal, and show', () => {
    const data = makeMultiLineSurvey(6, 4); // 6 lines x 4 shots = 24 shots, 30 stations
    const gl = new TrackingGl();
    const map = makeMap(gl);
    const ctrl = new SurveyCustomController(map);

    ctrl.sync(syncParams(data, new Set()));
    expect(gl.bufferDataLog.length).toBeGreaterThan(0);

    // Hide line 2 (4 shots = 16 verts = 64 bytes; 5 stations = 20 verts = 80 bytes)
    gl.resetLogs();
    ctrl.sync(syncParams(data, new Set([2])));
    expect(gl.bufferDataLog).toHaveLength(0);
    expect(gl.bufferSubDataLog).toEqual([
      { dstByteOffset: 4 * 4 * 4, bytes: 4 * 4 * 4 }, // line 2 shot hide range
      { dstByteOffset: 5 * 4 * 4, bytes: 5 * 4 * 4 }, // line 2 station hide range
    ]);

    // Compare byte-for-byte with a fresh controller built directly with hidden={2}
    const freshGl = new TrackingGl();
    const fresh = new SurveyCustomController(makeMap(freshGl));
    fresh.sync(syncParams(data, new Set([2])));
    expect(readHideBuffers(ctrl).lineHide).toEqual(readHideBuffers(fresh).lineHide);
    expect(readHideBuffers(ctrl).circleHide).toEqual(readHideBuffers(fresh).circleHide);

    // Hide a whole section {2, 3, 4} -> lines 3 & 4 are contiguous -> coalesced into 1 line + 1 circle sub-upload!
    gl.resetLogs();
    ctrl.sync(syncParams(data, new Set([2, 3, 4])));
    expect(gl.bufferDataLog).toHaveLength(0);
    expect(gl.bufferSubDataLog).toEqual([
      { dstByteOffset: 8 * 4 * 4, bytes: 8 * 4 * 4 },   // lines 3..4 coalesced
      { dstByteOffset: 10 * 4 * 4, bytes: 10 * 4 * 4 }, // stations of lines 3..4 coalesced
    ]);

    // Temporary reveal: select line 3 -> hidden becomes {2, 4}; only line 3 flips!
    gl.resetLogs();
    ctrl.sync(syncParams(data, new Set([2, 4])));
    expect(gl.bufferDataLog).toHaveLength(0);
    expect(gl.bufferSubDataLog).toEqual([
      { dstByteOffset: 8 * 4 * 4, bytes: 4 * 4 * 4 },
      { dstByteOffset: 10 * 4 * 4, bytes: 5 * 4 * 4 },
    ]);

    // No-op re-sync with identical hidden contents -> zero GL calls, zero repaints
    gl.resetLogs();
    const repaintsBefore = map.__repaints.count;
    ctrl.sync(syncParams(data, new Set([2, 4])));
    expect(gl.bufferDataLog).toHaveLength(0);
    expect(gl.bufferSubDataLog).toHaveLength(0);
    expect(map.__repaints.count).toBe(repaintsBefore);

    fresh.destroy();
    ctrl.destroy();
  });

  it('coalesces hover changes, skips repeats and restores selection on leave', () => {
    const gl = new TrackingGl();
    const ctrl = new SurveyCustomController(makeMap(gl));
    ctrl.sync(syncParams(makeMultiLineSurvey(6, 2)));
    ctrl.setLineSelect([2]);
    gl.resetLogs();
    ctrl.setLineHover([2]);
    expect(gl.bufferSubDataLog).toEqual([{ dstByteOffset: 32, bytes: 32 }, { dstByteOffset: 48, bytes: 48 }]);
    gl.resetLogs();
    ctrl.setLineHover([2]);
    expect(gl.bufferSubDataLog).toEqual([]);
    ctrl.setLineHover([3]);
    expect(gl.bufferDataLog).toEqual([]);
    expect(gl.bufferSubDataLog).toEqual([{ dstByteOffset: 32, bytes: 64 }, { dstByteOffset: 48, bytes: 96 }]);
    const [lines, circles] = gl.subDataCalls.slice(-2).map((call) => call.data as Float32Array);
    expect([lines![8], lines![16], circles![12], circles![24]]).toEqual([1, 2, 1, 2]);
    ctrl.clearHighlights();
    expect(lines!.every((v) => !v) && circles!.every((v) => !v)).toBe(true);
    ctrl.destroy();
  });

  it('sub-uploads a partial drag within one line and clears its previous slots', () => {
    const gl = new TrackingGl();
    const ctrl = new SurveyCustomController(makeMap(gl));
    ctrl.sync(syncParams(makeMultiLineSurvey(4, 2), new Set([1])));
    ctrl.setDragHide({ shotGlobalIndices: new Set([2]), stationGlobalIndices: new Set([3]) });
    gl.resetLogs();
    ctrl.setDragHide({ shotGlobalIndices: new Set([3]), stationGlobalIndices: new Set([4]) });
    expect(gl.bufferDataLog).toEqual([]);
    expect(gl.bufferSubDataLog).toEqual([{ dstByteOffset: 32, bytes: 32 }, { dstByteOffset: 48, bytes: 48 }]);
    const { lineHide, circleHide } = readHideBuffers(ctrl);
    expect([lineHide[0], lineHide[8], lineHide[12], circleHide[12], circleHide[16]]).toEqual([1, 0, 1, 0, 1]);
    ctrl.setDragHide(null);
    expect([lineHide[0], lineHide[12], circleHide[16]]).toEqual([1, 0, 0]);
    ctrl.destroy();
  });

  it('uses full uploads above half the lines or with compacted buffers', () => {
    const gl = new TrackingGl();
    const ctrl = new SurveyCustomController(makeMap(gl));
    const data = makeMultiLineSurvey(4, 2);
    ctrl.sync(syncParams(data));
    gl.resetLogs();
    ctrl.setHighlight([1, 2]);
    expect(gl.bufferSubDataLog).toHaveLength(2);
    gl.resetLogs();
    ctrl.setHighlight([3]);
    ctrl.setDragHide({ lineIds: new Set([1, 2, 3]) });
    expect(gl.bufferDataLog).toHaveLength(4);
    expect(gl.bufferSubDataLog).toEqual([]);
    ctrl.sync(syncParams(data, undefined, { exclude: { lineIds: new Set([1]) } }));
    gl.resetLogs();
    ctrl.setLineSelect([2]);
    expect(gl.bufferDataLog).toHaveLength(2);
    expect(gl.bufferSubDataLog).toEqual([]);
    ctrl.destroy();
  });

  it('composes section-hidden lines with setDragHide so ending a drag never unhides hidden Sections', () => {
    const data = makeMultiLineSurvey(3, 2);
    const gl = new TrackingGl();
    const ctrl = new SurveyCustomController(makeMap(gl));

    ctrl.sync(syncParams(data, new Set([1])));
    // Start drag on line 2
    ctrl.setDragHide({ lineIds: new Set([2]) });
    const mid = readHideBuffers(ctrl);
    // Line 1 (segs 0..1) and Line 2 (segs 2..3) both hidden; Line 3 (segs 4..5) visible
    expect(mid.lineHide[0]).toBe(1);
    expect(mid.lineHide[2 * 4]).toBe(1);
    expect(mid.lineHide[4 * 4]).toBe(0);

    // End drag -> line 2 reappears, line 1 STAYS hidden
    ctrl.setDragHide(null);
    const after = readHideBuffers(ctrl);
    expect(after.lineHide[0]).toBe(1);
    expect(after.lineHide[2 * 4]).toBe(0);
    expect(after.lineHide[4 * 4]).toBe(0);
    expect(after.circleHide[0]).toBe(1);
    expect(after.circleHide[3 * 4]).toBe(0);

    ctrl.destroy();
  });

  it('keeps hidden lines hidden across color-only recolor, live color preview, and incremental geometry edits', () => {
    const data = makeMultiLineSurvey(4, 2);
    const gl = new TrackingGl();
    const ctrl = new SurveyCustomController(makeMap(gl));

    ctrl.sync(syncParams(data, new Set([2])));

    // Global color toggle (depth gradient on) -> color-only upload, hide untouched
    gl.resetLogs();
    ctrl.sync(
      syncParams(data, new Set([2]), {
        colorCtx: { ...baseColorCtx(), showDepthGradient: true },
      }),
    );
    expect(readHideBuffers(ctrl).lineHide[2 * 4]).toBe(1);
    expect(readHideBuffers(ctrl).lineHide[0]).toBe(0);

    // Live color preview -> hide untouched
    expect(ctrl.previewColors({ ...baseColorCtx(), showDepthGradient: true })).toBe(true);
    expect(readHideBuffers(ctrl).lineHide[2 * 4]).toBe(1);

    // Exit preview while simultaneously toggling hidden from {2} to {3}
    gl.resetLogs();
    ctrl.sync(
      syncParams(data, new Set([3]), {
        colorCtx: { ...baseColorCtx(), showDepthGradient: true },
      }),
    );
    expect(readHideBuffers(ctrl).lineHide[2 * 4]).toBe(0);
    expect(readHideBuffers(ctrl).lineHide[4 * 4]).toBe(1);

    // Incremental geometry edit on line 1 while simultaneously revealing line 3
    const moved = makeMultiLineSurvey(4, 2);
    moved.stationCoords[0] = 5; // move line 1 station 0
    gl.resetLogs();
    ctrl.sync(
      syncParams(moved, new Set(), {
        colorCtx: { ...baseColorCtx(), showDepthGradient: true },
      }),
    );
    expect(gl.bufferDataLog).toHaveLength(0);
    expect(gl.bufferSubDataLog.length).toBeGreaterThan(0);
    expect(readHideBuffers(ctrl).lineHide[4 * 4]).toBe(0);

    ctrl.destroy();
  });

  it('falls back to a single full hide upload when more than MAX_HIDE_SUB_UPLOADS non-contiguous lines flip', () => {
    const lineCount = (MAX_HIDE_SUB_UPLOADS + 10) * 2;
    const data = makeMultiLineSurvey(lineCount, 1);
    const gl = new TrackingGl();
    const ctrl = new SurveyCustomController(makeMap(gl));
    ctrl.sync(syncParams(data, new Set()));

    // Hide every even line -> MAX_HIDE_SUB_UPLOADS + 10 disjoint runs
    const even = new Set<number>();
    for (let id = 2; id <= lineCount; id += 2) even.add(id);
    gl.resetLogs();
    ctrl.sync(syncParams(data, even));
    // Two full hide bufferData calls (line + circle), zero fragmented sub-uploads
    expect(gl.bufferDataLog).toHaveLength(2);
    expect(gl.bufferSubDataLog).toHaveLength(0);
    expect(readHideBuffers(ctrl).lineHide[0]).toBe(0);
    expect(readHideBuffers(ctrl).lineHide[4]).toBe(1);

    ctrl.destroy();
  });
});

describe('SurveyLabelController & buildLabelDescriptors visibility mask', () => {
  beforeEach(() => {
    vi.stubGlobal('WebGL2RenderingContext', TrackingGl);
    vi.stubGlobal('WebGLBuffer', FakeWebGLBuffer);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('skips hidden lines across all label kinds and re-elects merged junction representatives onto visible slots', () => {
    const data = makeMultiLineSurvey(2, 2, 0);
    // Merge line 1 station 1 (global 1, non-first -> would win rep) with line 2 station 0 (global 3, first in line)
    data.stationIds[3] = data.stationIds[1]!; // same Station ID = junction
    data.stationCoords[3 * 3] = data.stationCoords[1 * 3]!;
    data.stationCoords[3 * 3 + 1] = data.stationCoords[1 * 3 + 1]!;
    data.stationComments.set(1, 'Hidden st comment');
    data.stationComments.set(4, 'Visible st comment');
    data.shotComments.set(0, 'Hidden shot comment');
    data.shotComments.set(2, 'Visible shot comment');

    const [ax, ay] = computeMercatorAnchor(data, null);
    const colorCtx = labelColorContextFrom(false, { min: 0, max: 50 }, themeColors, null);

    // Hide line 1: line 2's merged junction station 0 (global 3) must STILL get its station label!
    const descs = buildLabelDescriptors(data, null, ax, ay, {
      colorCtx,
      hiddenLines: new Set([1]),
    });
    expect(descs.every((d) => d.lineId !== 1)).toBe(true);
    const stationLabels = descs.filter((d) => d.kind === LABEL_KIND.STATION_LABEL);
    expect(stationLabels.map((d) => d.stationGlobal)).toEqual([3, 4, 5]);
    expect(descs.filter((d) => d.kind === LABEL_KIND.LINE_NAME).map((d) => d.text)).toEqual(['Line 2']);
    expect(descs.filter((d) => d.kind === LABEL_KIND.STATION_COMMENT).map((d) => d.text)).toEqual(['Visible st comment']);
    expect(descs.filter((d) => d.kind === LABEL_KIND.SHOT_COMMENT).map((d) => d.text)).toEqual(['Visible shot comment']);
  });

  it('skips label rebuilds on off-screen section toggles and respects the updated mask once panned there', () => {
    // 10 lines spaced 1000m apart in Y, except line 2 sits next to line 1 at y=20m
    // so hiding line 1 still leaves non-empty on-screen buffers (line 2).
    const data = makeMultiLineSurvey(10, 2, 1000);
    for (let s = 0; s <= 2; s++) {
      data.stationCoords[(3 + s) * 3 + 1] = 20; // line 2 at y=20m (inside viewport)
    }
    const geomGl = new TrackingGl();
    const geomCtrl = new SurveyCustomController(makeMap(geomGl));
    geomCtrl.sync({
      surveyData: data,
      gpsOrigin: null,
      colorCtx: baseColorCtx(),
      shotWidthPx: 2,
      stationRadiusPx: 3,
      stationStrokePx: 1,
      hiddenLineIds: new Set(),
    });
    const precomputed = geomCtrl.getCachedGeometry(data, null);
    expect(precomputed).not.toBeNull();

    const labelGl = new TrackingGl();
    // Viewport tightly frames line 1 around (0, 0)
    const labelMap = makeMap(labelGl, { w: -0.001, s: -0.001, e: 0.002, n: 0.001 }, 16);
    const labelCtrl = new SurveyLabelController(labelMap, 'survey-custom-labels', {
      atlas: makeFakeAtlas(),
      scheduleRebuild: (fn) => fn(),
    });
    labelCtrl.setStationLabelMode('id');
    labelCtrl.setShotLabelsVisible(true);

    labelCtrl.sync({
      surveyData: data,
      gpsOrigin: null,
      themeColors,
      showDepthGradient: false,
      depthRange: { min: 0, max: 50 },
      hiddenLineIds: new Set(),
      precomputed,
    });
    expect(labelCtrl.snapshot().some((l) => l.text === 'Line 1')).toBe(true);

    // Toggle off-screen line 10 hidden -> ZERO GPU uploads (label rebuild skipped!)
    labelGl.resetLogs();
    labelCtrl.sync({
      surveyData: data,
      gpsOrigin: null,
      themeColors,
      showDepthGradient: false,
      depthRange: { min: 0, max: 50 },
      hiddenLineIds: new Set([10]),
      precomputed,
    });
    expect(labelGl.bufferDataLog).toHaveLength(0);

    // Toggle on-screen line 1 hidden -> rebuilds and removes Line 1 labels
    labelGl.resetLogs();
    labelCtrl.sync({
      surveyData: data,
      gpsOrigin: null,
      themeColors,
      showDepthGradient: false,
      depthRange: { min: 0, max: 50 },
      hiddenLineIds: new Set([1, 10]),
      precomputed,
    });
    expect(labelGl.bufferDataLog.length).toBeGreaterThan(0);
    expect(labelCtrl.snapshot().some((l) => l.text === 'Line 1')).toBe(false);

    // Pan camera north to line 10 (y=9000m -> lat ~0.0808 deg) -> rebuilds with hidden={1,10}, so Line 10 is still absent!
    labelMap.__setBounds({ w: -0.001, s: 0.079, e: 0.002, n: 0.083 });
    labelMap.__emit('moveend');
    expect(labelCtrl.snapshot().some((l) => l.text === 'Line 10')).toBe(false);

    // Reveal line 10 while panned over it -> Line 10 labels appear
    labelCtrl.sync({
      surveyData: data,
      gpsOrigin: null,
      themeColors,
      showDepthGradient: false,
      depthRange: { min: 0, max: 50 },
      hiddenLineIds: new Set([1]),
      precomputed,
    });
    expect(labelCtrl.snapshot().some((l) => l.text === 'Line 10')).toBe(true);

    labelCtrl.destroy();
    geomCtrl.destroy();
  });

  it('produces identical descriptors with precomputed lineBounds/lineRanges vs full scan', () => {
    const data = makeMultiLineSurvey(8, 3, 200);
    const geomGl = new TrackingGl();
    const geomCtrl = new SurveyCustomController(makeMap(geomGl));
    geomCtrl.sync({
      surveyData: data,
      gpsOrigin: null,
      colorCtx: baseColorCtx(),
      shotWidthPx: 2,
      stationRadiusPx: 3,
      stationStrokePx: 1,
      hiddenLineIds: new Set(),
    });
    const precomputed = geomCtrl.getCachedGeometry(data, null)!;
    const colorCtx = labelColorContextFrom(false, { min: 0, max: 50 }, themeColors, null);
    // Viewport around line 2 (y=200m)
    const stG = precomputed.lookup.get(2)!.get(0)!;
    const cx = precomputed.stationRel[stG * 2]!;
    const cy = precomputed.stationRel[stG * 2 + 1]!;
    const vp: ViewportRel = { minX: cx - 5e-6, maxX: cx + 5e-6, minY: cy - 5e-6, maxY: cy + 5e-6 };
    const hidden = new Set([1, 5]);

    const withPre = buildLabelDescriptors(data, null, precomputed.anchorX, precomputed.anchorY, {
      colorCtx,
      hiddenLines: hidden,
      precomputed,
    }, undefined, vp);
    const withoutPre = buildLabelDescriptors(data, null, precomputed.anchorX, precomputed.anchorY, {
      colorCtx,
      hiddenLines: hidden,
    }, undefined, vp);

    const key = (d: { kind: number; text: string; ordinal: number; lineId?: number }) =>
      `${d.kind}:${d.lineId}:${d.ordinal}:${d.text}`;
    expect(withPre.map(key).sort()).toEqual(withoutPre.map(key).sort());
    geomCtrl.destroy();
  });

  it('omits closure error labels when either endpoint line is hidden', () => {
    const data = makeMultiLineSurvey(2, 2, 0);
    const [ax, ay] = computeMercatorAnchor(data, null);
    const colorCtx = labelColorContextFrom(false, { min: 0, max: 50 }, themeColors, null);
    const closure = {
      id: 1n,
      station_a: { line_id: 1, station_index: 0 },
      station_b: { line_id: 2, station_index: 0 },
      error_percentage: 2.5,
      misclosure_distance: 1.5,
      horizontal_misclosure: 1.2,
      vertical_misclosure: 0.9,
      path_length: 60,
      is_aligned: false,
      strategy: 'LeastSquaresWeighted' as const,
    };
    const errors = {
      metrics: {
        azDelta: new Float32Array(data.shotCount),
        pitchDelta: new Float32Array(data.shotCount),
        inclDepthDelta: new Float32Array(data.shotCount),
        lengthDelta: new Float32Array(data.shotCount),
      },
      scores: {
        shotScore: new Float32Array(data.shotCount),
        stationScore: new Float32Array(data.stationCount),
        labelScore: new Float32Array(data.shotCount),
        ignored: new Uint8Array(data.shotCount),
      },
      format: {
        precision: undefined,
        lengthUnit: 'meters' as const,
        abbrev: { az: 'az', inc: 'inc', dep: 'dep', len: 'len', loop: 'Loop' },
      },
      closures: [closure],
      scale: {
        levels: {
          azimuth: { min: 0, warn: 5, max: 15 },
          inclination: { min: 0, warn: 5, max: 15 },
          inclinationDepth: { min: 0, warn: 1, max: 3 },
          length: { min: 0, warn: 0.5, max: 1.5 },
          closure: { min: 0, warn: 1, max: 3 },
        },
        hiddenMask: 0,
        combine: 'worst' as const,
      },
      palette: null,
      graded: true,
    };
    const kinds = new Set([LABEL_KIND.CLOSURE_ERROR]);
    const allShown = buildLabelDescriptors(data, null, ax, ay, { colorCtx, errors, themeColors }, kinds);
    expect(allShown).toHaveLength(1);
    const hideA = buildLabelDescriptors(
      data, null, ax, ay, { colorCtx, errors, themeColors, hiddenLines: new Set([1]) }, kinds,
    );
    expect(hideA).toHaveLength(0);
    const hideB = buildLabelDescriptors(
      data, null, ax, ay, { colorCtx, errors, themeColors, hiddenLines: new Set([2]) }, kinds,
    );
    expect(hideB).toHaveLength(0);
  });

  it('frees declutter space for visible labels when an overlapping line is hidden', () => {
    // Two lines at the EXACT same coordinates so Line 1's name beats Line 2's name in declutter
    const data = makeMultiLineSurvey(2, 1, 0);
    const labelGl = new TrackingGl();
    const labelMap = makeMap(labelGl, { w: -0.001, s: -0.001, e: 0.001, n: 0.001 }, 12);
    const labelCtrl = new SurveyLabelController(labelMap, 'survey-custom-labels', {
      atlas: makeFakeAtlas(),
      scheduleRebuild: (fn) => fn(),
    });
    labelCtrl.setLineNamesVisible(true);

    labelCtrl.sync({
      surveyData: data,
      gpsOrigin: null,
      themeColors,
      showDepthGradient: false,
      depthRange: { min: 0, max: 50 },
      hiddenLineIds: new Set(),
    });
    const bothSnap = labelCtrl.snapshot();
    const line1Before = bothSnap.find((l) => l.text === 'Line 1');
    const line2Before = bothSnap.find((l) => l.text === 'Line 2');
    expect(line1Before).toBeDefined();
    expect(line1Before!.revealZoom).toBeLessThanOrEqual(12);
    // Line 2 is occluded by Line 1 at z12 (either dropped or pushed to higher zoom)
    expect(line2Before === undefined || line2Before.revealZoom > 12).toBe(true);

    // Hide Line 1 -> Line 2 immediately claims the slot at z12
    labelCtrl.sync({
      surveyData: data,
      gpsOrigin: null,
      themeColors,
      showDepthGradient: false,
      depthRange: { min: 0, max: 50 },
      hiddenLineIds: new Set([1]),
    });
    const hiddenSnap = labelCtrl.snapshot();
    expect(hiddenSnap.find((l) => l.text === 'Line 1')).toBeUndefined();
    const line2After = hiddenSnap.find((l) => l.text === 'Line 2');
    expect(line2After).toBeDefined();
    expect(line2After!.revealZoom).toBeLessThanOrEqual(12);

    labelCtrl.destroy();
  });

  it('refreshes DPR style inputs, resetZoomHysteresis, camera moves, and sync hook even when params are unchanged', () => {
    const data = makeMultiLineSurvey(2, 2, 1000);
    const labelGl = new TrackingGl();
    const labelMap = makeMap(labelGl, { w: -0.001, s: -0.001, e: 0.002, n: 0.001 }, 16);
    const baseParams = {
      surveyData: data,
      gpsOrigin: null,
      themeColors,
      showDepthGradient: false,
      depthRange: { min: 0, max: 50 },
      hiddenLineIds: new Set<number>(),
    };
    let resyncCalls = 0;
    const labelCtrl = new SurveyLabelController(labelMap, 'survey-custom-labels', {
      atlas: makeFakeAtlas(),
      scheduleRebuild: (fn) => fn(),
      resync: () => {
        resyncCalls++;
        labelCtrl.sync(baseParams);
      },
    });
    labelCtrl.setStationLabelMode('id');

    const prevWindow = globalThis.window;
    const fakeWin: Record<string, unknown> = { devicePixelRatio: 1 };
    vi.stubGlobal('window', fakeWin);
    try {
      // Install hook against stubbed window via a fresh controller
      labelCtrl.destroy();
      const ctrl = new SurveyLabelController(labelMap, 'survey-custom-labels', {
        atlas: makeFakeAtlas(),
        scheduleRebuild: (fn) => fn(),
        resync: () => {
          resyncCalls++;
          ctrl.sync(baseParams);
        },
      });
      ctrl.setStationLabelMode('id');
      ctrl.sync(baseParams);

      const getLayerDpr = () =>
        (ctrl as unknown as { layer: { style: { dpr: number } } | null }).layer?.style.dpr;
      expect(getLayerDpr()).toBe(1);

      // 1. Monitor DPR change with unchanged params -> pushes new DPR style + repaints without full buffer rebuild
      labelGl.resetLogs();
      const repaintsBeforeDpr = labelMap.__repaints.count;
      fakeWin.devicePixelRatio = 2;
      ctrl.sync(baseParams);
      expect(getLayerDpr()).toBe(2);
      expect(labelMap.__repaints.count).toBeGreaterThan(repaintsBeforeDpr);
      expect(labelGl.bufferDataLog).toHaveLength(0);

      // 2. Runtime sync hook with `resync` wired -> clears cache and forces a real rebuild
      labelGl.resetLogs();
      resyncCalls = 0;
      const hook = fakeWin[CUSTOM_LABELS_SYNC_HOOK] as (() => void) | undefined;
      expect(typeof hook).toBe('function');
      hook!();
      expect(resyncCalls).toBe(1);
      expect(labelGl.bufferDataLog.length).toBeGreaterThan(0);

      // 3. Programmatic camera pan outside builtViewport followed by sync with identical params -> rebuilds for new viewport
      labelGl.resetLogs();
      expect(ctrl.snapshot().some((l) => l.text === 'Line 1')).toBe(true);
      expect(ctrl.snapshot().some((l) => l.text === 'Line 2')).toBe(false);
      // Line 2 is at y=1000m (~0.00898 deg north)
      labelMap.__setBounds({ w: -0.001, s: 0.008, e: 0.002, n: 0.010 });
      ctrl.sync(baseParams);
      expect(labelGl.bufferDataLog.length).toBeGreaterThan(0);
      expect(ctrl.snapshot().some((l) => l.text === 'Line 2')).toBe(true);

      // 4. resetZoomHysteresis clears fullLabelsBuilt latch so a zoom inside the hysteresis band drops expensive labels
      labelMap.__setZoom(13.0); // inside [LABEL_DROP_ZOOM=12.5, LABEL_BUILD_ZOOM=13.5)
      ctrl.resetZoomHysteresis();
      labelGl.resetLogs();
      ctrl.sync(baseParams);
      expect(labelGl.bufferDataLog.length).toBeGreaterThan(0);
      expect(ctrl.snapshot().some((l) => l.kind === LABEL_KIND.STATION_LABEL)).toBe(false);

      ctrl.destroy();
    } finally {
      if (prevWindow === undefined) vi.unstubAllGlobals();
      else vi.stubGlobal('window', prevWindow);
    }
  });
});
