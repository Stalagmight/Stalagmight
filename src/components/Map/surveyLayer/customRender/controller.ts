/**
 * Controller wiring the custom-render prototype into SurveyLayer (#customRender).
 *
 * Keeps SurveyLayer.tsx to a few integration lines: SurveyLayer constructs one
 * of these, calls `sync(...)` after each geometry flush, and `destroy()` on
 * teardown. Everything else - building buffers from SoA, resolving colors,
 * adding/removing the custom layer, and toggling the stock bulk layers'
 * visibility - lives here.
 *
 * The custom layer is the SOLE survey renderer: `sync()` always builds/enables
 * it (no gate), adding it before `survey-interact-shots` (above basemap/ghosts,
 * below the interact hover/selection overlay + labels). The stock survey renderer
 * has been deleted, so there is NO fallback: an unrecoverable GL failure (no
 * WebGL2, program link failure, or a render-time `gl.getError` self-disable)
 * removes the dead layer and calls `onFatal(reason)` so the app surfaces an error
 * state (a toast) rather than falling back to stock.
 *
 * Hit-testing does NOT depend on the stock layers: candidate-line discovery
 * runs against the SoA geometry index (SurveyLayer.hitCandidateLines ->
 * geometryIndex.linesIntersectingBox), so hiding the stock layers leaves
 * hover / select / station+segment move fully working. Labels, overlays, and
 * the vector-tile publish path are likewise untouched.
 */
import type { Map as MaplibreMap } from 'maplibre-gl';
import type { GpsOrigin } from '../../../../types/config';
import { type SurveyData, stationKindRank } from '../../../../types/survey-data';
import { metersToMapCoords } from '../../../../utils/coordinates';
import { debugLog } from '../../../../utils/debugLog';
import { FEATURE_ID_STRIDE } from '../../../../utils/ids';
import { gasBeyondReachFeatureIds, type GasReachFeatureState } from '../../../../utils/gasReach';
import type { DisplayColorContext } from '../displayColor';
import { lngLatToMercator } from '../mercatorCoords';
import { computeMercatorAnchor } from './mercator';
import {
  buildStationLookup,
  computeStationAllReference,
  projectStationsRel,
  buildLineBuffers,
  buildCircleBuffers,
  computeLineDim,
  computeCircleDim,
  recomputeLineShots,
  recomputeStation,
  recomputeLineAllReference,
  writeCircleDrawOrder,
  writeLineDrawOrder,
  activeStationSeverity,
  compactCircleSeverity,
  recomputeLineColors,
  recomputeCircleColors,
  type StationRel,
  type CustomRenderExclusion,
  type LineShotInputs,
  type CircleStationInputs,
} from './tessellate';
import { makeColorResolvers } from './colorResolvers';
import { makePreviewResolvers, segmentShotOrder, writePreviewColors } from './previewResolvers';
import {
  planIncrementalUpdate,
  planColorOnlyUpdate,
  coalesceVertexRuns,
  sameGpsOrigin,
  sameColorGlobals,
} from './incremental';
import {
  EMPTY_HIDDEN_LINES,
  diffHiddenLineIds,
  applyLineAttributeDelta,
  changedDragLines,
} from './visibilityMask';
import { SurveyCustomLayer, type CustomRenderData } from './surveyCustomLayer';
import {
  highlightSizeMul,
  DEFAULT_SHOT_HOVER_WIDTH_MUL,
  DEFAULT_SHOT_SELECT_WIDTH_MUL,
  DEFAULT_STATION_HOVER_SIZE_MUL,
  DEFAULT_STATION_SELECT_SIZE_MUL,
} from './shaders';
import { CUSTOM_RENDER_SYNC_HOOK } from './gate';
import { addCustomLayer, isStyleRestoring, reAddCustomLayer, removeCustomLayer } from './styleRestore';

/**
 * Defer a fail-safe restore off MapLibre's render stack. A self-disable fires
 * from inside `render()`, so we must NOT mutate the style synchronously there.
 * rAF (preferred) runs it next frame; microtask / setTimeout are non-DOM
 * fallbacks (test/node). Injectable via controller options for deterministic tests.
 */
function defaultScheduleRestore(fn: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => fn());
  else if (typeof queueMicrotask === 'function') queueMicrotask(fn);
  else setTimeout(fn, 0);
}

export interface SurveyCustomControllerOptions {
  /** Override how the fail-safe restore is deferred off the render stack.
   *  Defaults to {@link defaultScheduleRestore}; tests inject an inline runner. */
  scheduleRestore?: (fn: () => void) => void;
  /**
   * Re-sync the layer from CURRENT geometry, backing the runtime
   * `__stalagmightSyncCustomRender` hook. When provided, the hook calls this
   * instead of replaying the controller's cached `lastParams` snapshot: after a
   * project switch the snapshot is a previous project's geometry, so replaying
   * it strands the custom layer on stale data (fewer shots than the store).
   * SurveyLayer supplies a resync that reads the store, so a manual re-sync
   * always converges to the loaded project. Absent (unit tests): fall back to
   * the cached snapshot.
   */
  resync?: () => void;
  /**
   * Notified whenever the custom layer's active (drawing) state flips. `true`
   * once the layer is added AND drawing (stock bulk layers hidden); `false` on
   * teardown, gate-off, or a fail-safe self-disable. SurveyLayer uses this to
   * stop publishing the stock bulk shot/station/gradient vector tiles while the
   * custom layer covers them, and to re-publish them from cached SoA when the
   * custom layer goes away (#customRender / #mem). Never fires for a failed
   * enable (the layer that could not draw leaves `active` false, so the stock
   * pipeline must stay published).
   */
  onActiveChange?: (active: boolean) => void;
  /**
   * Called ONCE when the custom layer hits an UNRECOVERABLE GL failure (no
   * WebGL2, program link failure, or a render-time `gl.getError` self-disable).
   * There is no stock fallback, so the controller removes its own dead layer and
   * invokes this so the app can surface a user-facing error state (the survey
   * area is now blank). `reason` is the layer's disabled reason (e.g.
   * `webgl2-unavailable`, `program-link-failed`, `gl-error-0x502`).
   */
  onFatal?: (reason: string) => void;
}

export interface CustomSyncParams {
  surveyData: SurveyData;
  gpsOrigin: GpsOrigin | null;
  colorCtx: DisplayColorContext;
  /** CSS-pixel style sizes (mirror the stock layers' visual weights). */
  shotWidthPx: number;
  stationRadiusPx: number;
  stationStrokePx: number;
  /** Configured highlight sizes (C2), absolute CSS px. When present they drive
   *  the shot line + station radius bump for a hovered / selected line via
   *  ratios over the base size; absent = the historical 2x/1.5x (shot) and
   *  1.5x/1.25x (station) defaults. Independent config keys `map.shot.hover_width`
   *  / `selection_width` + `map.station.hover_radius` / `selection_radius`. */
  shotHoverWidthPx?: number | undefined;
  shotSelectionWidthPx?: number | undefined;
  stationHoverRadiusPx?: number | undefined;
  stationSelectionRadiusPx?: number | undefined;
  /** Features to omit from the buffers, mirroring the stock bulk layers'
   *  move-drag setFilter exclusions. Absent / undefined = draw everything. */
  exclude?: CustomRenderExclusion | undefined;
  /** Lines hidden by hidden Sections. Evaluated as a visibility
   *  mask via `a_hide` over shared uncompacted geometry buffers so toggling a
   *  section updates only the changed lines' hide vertex ranges via
   *  `gl.bufferSubData` instead of compacting `SurveyData` or rebuilding GPU
   *  buffers. Absent / empty = all lines visible. */
  hiddenLineIds?: ReadonlySet<number> | undefined;
}

/** Precomputed projection + lookup products cached on the geometry controller,
 *  shared with `SurveyLabelController` so label rebuilds skip re-scanning and
 *  re-projecting the whole survey when the geometry did not change. */
export interface CachedCustomGeometry {
  anchorX: number;
  anchorY: number;
  stationRel: StationRel;
  lookup: Map<number, Map<number, number>>;
  allReference: Float32Array;
  /** Per-line anchor-relative mercator AABB `[minX, minY, maxX, maxY]` in
   *  `surveyData.lines` declaration order (4 floats per line). */
  lineBounds: Float32Array;
  /** Line id -> declaration index in `surveyData.lines` (indexes `lineBounds`). */
  lineIdxById: ReadonlyMap<number, number>;
  /** Per-line `[segStart, segCount]` from `LineBuffers.lineRanges` so label
   *  ordinal accounting can skip off-viewport lines in O(1). */
  lineRanges: Uint32Array;
}

/** Write line `si`'s anchor-relative mercator station AABB into `bounds[si*4..]`. */
function writeLineBounds(
  bounds: Float32Array,
  si: number,
  inner: ReadonlyMap<number, number> | undefined,
  stationRel: StationRel,
): void {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  if (inner) {
    for (const g of inner.values()) {
      const x = stationRel[g * 2]!;
      const y = stationRel[g * 2 + 1]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const o = si * 4;
  bounds[o] = minX;
  bounds[o + 1] = minY;
  bounds[o + 2] = maxX;
  bounds[o + 3] = maxY;
}

export type { CustomRenderExclusion } from './tessellate';

/**
 * Current dimming set mirroring the stock move-tool paint state (#customRender).
 * `anchoredLineIds` dims every station + shot of those lines (move-segment,
 * SurveyLayer.setAnchoredLines); the immovable `featureId` sets dim specific
 * stations / shots (move-station / move-shot, SurveyLayer.setImmovableFeatures).
 * `featureId = lineId * FEATURE_ID_STRIDE + stationIndex | shotId`, matching
 * the stock layers' `['get','featureId']` matching. Held on the controller so a
 * layer re-create (re-enable / re-sync) re-applies it during the next build.
 *
 * `gasDim*FeatureIds` (#395) are the stations/shots beyond the active gas-reach
 * budget: dimmed at the lighter {@link GAS_DIM_LEVEL} (0.5) rather than the full
 * anchored/immovable dim (1.0) - full dim wins on overlap (see {@link dimPredicates}).
 */
export interface CustomDimState {
  anchoredLineIds: ReadonlySet<number>;
  immovableStationFeatureIds: ReadonlySet<number>;
  immovableShotFeatureIds: ReadonlySet<number>;
  gasDimStationFeatureIds: ReadonlySet<number>;
  gasDimShotFeatureIds: ReadonlySet<number>;
  /** Plan-mode idle tint (#395 revision): true dims EVERY station/shot at the
   *  lighter {@link GAS_DIM_LEVEL} (0.5), mirroring "beyond gas range" before an
   *  origin is chosen - full anchored/immovable dim (1.0) still wins. */
  planIdleDim: boolean;
}

/** Shared empty-`Set<number>` sentinel, reused by both the dim state below
 *  (`EMPTY_DIM`, `buildCustomDimState`'s gas-off branches) and the highlight
 *  state fields further down (`segmentHoverState` et al.) - declared before its
 *  first use so callers don't rely on `const` hoisting behavior specific to
 *  function bodies. */
const EMPTY_FEATURE_SET: ReadonlySet<number> = new Set<number>();

const EMPTY_DIM: CustomDimState = {
  anchoredLineIds: EMPTY_FEATURE_SET,
  immovableStationFeatureIds: EMPTY_FEATURE_SET,
  immovableShotFeatureIds: EMPTY_FEATURE_SET,
  gasDimStationFeatureIds: EMPTY_FEATURE_SET,
  gasDimShotFeatureIds: EMPTY_FEATURE_SET,
  planIdleDim: false,
};

/** The per-vertex `a_dim` / `v_dim` level for "beyond gas range" (#395): between
 *  none (0) and the full anchored/immovable dim (1.0). See `shaders.ts` for the
 *  shader-side threshold mapping. */
export const GAS_DIM_LEVEL = 0.5;

/** Assemble a {@link CustomDimState} from SurveyLayer's held sets + the current
 *  gas-reach mode/state (#395) - the single place the gas-dim sets are derived,
 *  shared by the geometry `setDimming` and label `setDimming` calls SurveyLayer
 *  pushes the SAME state to. */
export function buildCustomDimState(
  anchoredLineIds: ReadonlySet<number>,
  immovableStationFeatureIds: ReadonlySet<number>,
  immovableShotFeatureIds: ReadonlySet<number>,
  gasReachMode: boolean,
  gasReachState: GasReachFeatureState | null,
  planIdleDim = false,
): CustomDimState {
  return {
    anchoredLineIds, immovableStationFeatureIds, immovableShotFeatureIds,
    gasDimStationFeatureIds: gasReachMode ? gasBeyondReachFeatureIds(gasReachState?.stations) : EMPTY_FEATURE_SET,
    gasDimShotFeatureIds: gasReachMode ? gasBeyondReachFeatureIds(gasReachState?.shots) : EMPTY_FEATURE_SET,
    planIdleDim,
  };
}

/** No features hidden (drag inactive): the zero-cost default for the hide flag. */
const EMPTY_EXCLUSION: CustomRenderExclusion = {};

/** Emphasis levels stored in the per-vertex highlight flag, mirroring the stock
 *  feature-state bumps. Hover wins over selection when a line is in both
 *  (matches the stock paint case order: `hover` before `selected`). */
const HIGHLIGHT_HOVER_SELECTED = 3;
const HIGHLIGHT_HOVER = 2;
const HIGHLIGHT_SELECT = 1;
const HIGHLIGHT_NONE = 0;

export class SurveyCustomController {
  private readonly map: MaplibreMap;
  private readonly layerId: string;
  private layer: SurveyCustomLayer | null = null;
  private active = false;
  private lastParams: CustomSyncParams | null = null;
  private hookInstalled = false;
  private readonly scheduleRestore: (fn: () => void) => void;
  /** Fresh-geometry re-sync backing the runtime hook; see options.resync. */
  private readonly resync: (() => void) | undefined;
  /** Active-state transition callback; see options.onActiveChange. */
  private readonly onActiveChange: ((active: boolean) => void) | undefined;
  /** Unrecoverable-GL-failure callback; see options.onFatal. */
  private readonly onFatal: ((reason: string) => void) | undefined;
  /** Latched once an unrecoverable GL failure removes the layer. A fatal
   *  controller is dead: every later `sync()` bails, so the survey stays blank
   *  (error state) instead of flip-flopping on a re-enable that would fail
   *  again. There is no stock to fall back to. */
  private fatal = false;
  /** Guards {@link emitFatal} so {@link onFatal} fires at most once. */
  private fatalEmitted = false;
  /** Guards handleSelfDisable against re-entrancy while a restore is pending. */
  private selfDisableScheduled = false;
  /** Set once {@link dispose} / {@link destroy} runs. A late runtime-hook fire or
   *  deferred sync bails on it so a torn-down controller never rebuilds. */
  private disposed = false;
  /** Display toggles mirroring the stock layers' setShowShots /
   *  setShowStations / setShowReferenceShots. Held on the controller so they
   *  survive a layer re-create (enable re-applies them to the fresh layer). */
  private shotsVisible = true;
  private stationsVisible = true;
  private referenceShotsVisible = true;
  /** #27: jumps hide independently of references. */
  private jumpShotsVisible = true;
  /** Anchored / immovable dim set applied to every build; survives re-enable. */
  private dimState: CustomDimState = EMPTY_DIM;
  /** Features hidden for the active move drag (drag begin/end). Applied as the
   *  per-vertex hide flag over the FULL buffers instead of omitting features (a
   *  rebuild), and re-applied on every build so a mid-drag flush stays hidden. */
  private hideState: CustomRenderExclusion = EMPTY_EXCLUSION;
  /** Lines hidden by hidden Sections, applied via the same
   *  per-vertex `a_hide` attribute as drag-hide so both compose cleanly without
   *  compacting `SurveyData` or rebuilding buffers. */
  private sectionHiddenLines: ReadonlySet<number> = EMPTY_HIDDEN_LINES;
  /** Line id -> declaration index in `lastSurveyData.lines`, for O(1) lookup of
   *  changed lines' vertex ranges in `lineBufs.lineRanges`. */
  private lineIdxById: Map<number, number> | null = null;
  /** The three line-emphasis sources, merged per line into a highlight
   *  LEVEL (hover 2 > selection 1 > none 0) applied as the per-vertex highlight
   *  flag and re-applied on every build so a mid-interaction flush stays
   *  emphasized. `segmentHoverState` is the Move-Segment connected set
   *  (setHighlight); `lineHoverState` is single-line / panel-row hover
   *  (setLineHover); `lineSelectState` is the selected line
   *  (setLineSelect). Hover (segment or line) both map to level 2, matching
   *  the stock `hover` feature-state; selection maps to level 1 (stock
   *  `selected`). Anchored lines are excluded from segment-hover upstream. */
  private segmentHoverState: ReadonlySet<number> = EMPTY_FEATURE_SET;
  private lineHoverState: ReadonlySet<number> = EMPTY_FEATURE_SET;
  private lineSelectState: ReadonlySet<number> = EMPTY_FEATURE_SET;
  /** The line drawn above every rank (the selection's; see
   *  {@link setRaisedLine}), or null. Re-applied on every build. */
  private raisedLineId: number | null = null;
  /** Cached build products backing the cheap dim-only refresh (setDimming),
   *  the drag hide refresh (setDragHide), and the incremental edit path: the
   *  last CustomRenderData (its per-vertex arrays are rewritten in place) plus
   *  the station lookup / anchor-relative positions / all-reference flags /
   *  survey the recomputes need. */
  private lastData: CustomRenderData | null = null;
  private lastLookup: Map<number, Map<number, number>> | null = null;
  private lastSurveyData: SurveyData | null = null;
  /** The colour buffers hold a live colour-scale preview (approximate), so the
   *  next sync must recolour exactly even if its colour globals look unchanged. */
  private previewed = false;
  /** Segment order stays valid until a structural rebuild replaces the buffers. */
  private previewOrder: Uint32Array | null = null;
  private lastStationRel: StationRel | null = null;
  private lastAllReference: Float32Array | null = null;
  private lastLineBounds: Float32Array | null = null;

  constructor(
    map: MaplibreMap,
    layerId = 'survey-custom-render',
    opts: SurveyCustomControllerOptions = {},
  ) {
    this.map = map;
    this.layerId = layerId;
    this.scheduleRestore = opts.scheduleRestore ?? defaultScheduleRestore;
    this.resync = opts.resync;
    this.onActiveChange = opts.onActiveChange;
    this.onFatal = opts.onFatal;
    this.installHook();
  }

  /** Whether the custom layer is currently drawing. */
  isActive(): boolean {
    return this.active;
  }

  /** Build/refresh the custom layer (the sole survey renderer - no gate). */
  sync(params: CustomSyncParams): void {
    // A disposed (unmounted) or fatal (dead GL) controller never rebuilds.
    if (this.disposed || this.fatal) return;
    const prevParams = this.lastParams;
    const prevHidden = this.sectionHiddenLines;
    const nextHidden = params.hiddenLineIds ?? EMPTY_HIDDEN_LINES;
    this.lastParams = params;
    this.sectionHiddenLines = nextHidden;
    // Fast paths (active layer + a prior snapshot to diff against):
    //  0. Pure visibility / size-only / no-op sync on identical SurveyData:
    //     skip O(N) layout/anchor/coord scans and sub-upload only the changed
    //     lines' `a_hide` ranges.
    //  1. Incremental edit: re-emit only the changed lines' vertex ranges.
    //  2. Color-only global recolor: re-upload only the color buffers.
    // Either beats a full rebuild.
    if (this.active && this.layer && prevParams) {
      if (this.previewed) {
        // A preview left approximate colours behind: recolour exactly (or, if the
        // geometry moved under the preview, fall through to a full build).
        this.previewed = false;
        if (this.tryColorOnly(prevParams, params, true)) {
          this.applySectionHideDelta(prevHidden, nextHidden);
          return;
        }
      } else {
        if (this.tryVisibilityOnly(prevParams, params, prevHidden, nextHidden)) return;
        if (this.tryIncremental(prevParams, params)) {
          this.applySectionHideDelta(prevHidden, nextHidden);
          return;
        }
        if (this.tryColorOnly(prevParams, params)) {
          this.applySectionHideDelta(prevHidden, nextHidden);
          return;
        }
      }
    }
    this.previewed = false;
    const data = this.build(params);
    if (!this.active) this.enable(data);
    else this.layer?.update(data);
  }

  /**
   * Read-only view of the controller's cached projection + lookup products when
   * they match `(surveyData, gpsOrigin)`, so `SurveyLabelController` can reuse
   * them without re-scanning and re-projecting the whole survey.
   */
  getCachedGeometry(surveyData: SurveyData, gpsOrigin: GpsOrigin | null): CachedCustomGeometry | null {
    if (
      !this.lastData ||
      !this.lastStationRel ||
      !this.lastLookup ||
      !this.lastAllReference ||
      !this.lastLineBounds ||
      !this.lineIdxById ||
      this.lastSurveyData !== surveyData ||
      !sameGpsOrigin(this.lastParams?.gpsOrigin ?? null, gpsOrigin)
    ) {
      return null;
    }
    return {
      anchorX: this.lastData.anchorX,
      anchorY: this.lastData.anchorY,
      stationRel: this.lastStationRel,
      lookup: this.lastLookup,
      allReference: this.lastAllReference,
      lineBounds: this.lastLineBounds,
      lineIdxById: this.lineIdxById,
      lineRanges: this.lastData.line.lineRanges,
    };
  }

  /** Mirror setShowShots: show/hide the custom-rendered shots. Cheap - flips a
   *  draw flag + repaints, no buffer rebuild. */
  setShotsVisible(visible: boolean): void {
    this.shotsVisible = visible;
    this.layer?.setShotsVisible(visible);
    if (this.active) this.map.triggerRepaint();
  }

  /** Mirror setShowStations: show/hide the custom-rendered stations. */
  setStationsVisible(visible: boolean): void {
    this.stationsVisible = visible;
    this.layer?.setStationsVisible(visible);
    if (this.active) this.map.triggerRepaint();
  }

  /** Mirror setShowReferenceShots: hide/show reference shots + all-reference
   *  stations via the shader uniform (instant, like the stock setFilter - no
   *  buffer rebuild). */
  setReferenceShotsVisible(visible: boolean): void {
    this.referenceShotsVisible = visible;
    this.layer?.setReferenceShotsVisible(visible);
    if (this.active) this.map.triggerRepaint();
  }

  /** Mirror setShowJumps: hide/show jump shots independently of references
   *  (#27), same instant shader-uniform path. */
  setJumpShotsVisible(visible: boolean): void {
    this.jumpShotsVisible = visible;
    this.layer?.setJumpShotsVisible(visible);
    if (this.active) this.map.triggerRepaint();
  }

  /** Set the active flag, firing {@link onActiveChange} only on a real change so
   *  SurveyLayer can drop / re-publish the stock bulk sources in lockstep. */
  private setActive(v: boolean): void {
    if (this.active === v) return;
    this.active = v;
    this.onActiveChange?.(v);
  }

  private enable(data: CustomRenderData): void {
    if (!this.map.getStyle) return;
    // addLayer triggers layer.onAdd synchronously; the layer may disable itself
    // there (no WebGL2, shader compile/link failure) and would draw NOTHING.
    const layer = new SurveyCustomLayer(this.layerId, data, (reason) =>
      this.handleSelfDisable(reason),
    );
    // Re-apply display toggles to the fresh layer (a re-enable starts a new
    // SurveyCustomLayer whose flags default to "show everything").
    layer.setShotsVisible(this.shotsVisible);
    layer.setStationsVisible(this.stationsVisible);
    layer.setReferenceShotsVisible(this.referenceShotsVisible);
    layer.setJumpShotsVisible(this.jumpShotsVisible);
    addCustomLayer(this.map, layer, this.beforeId());
    if (layer.isDisabled()) {
      // FATAL: the custom layer cannot draw (no WebGL2 / shader link failure).
      // Custom render is the sole renderer - there is NO stock fallback - so
      // remove the dead layer and route to the error state instead of restoring
      // stock. Warn ungated so the failure is diagnosable in a production build.
      const reason = layer.getDisabledReason() ?? 'unknown';
      console.warn(
        `[customRender] custom layer failed to initialize (${reason}); ` +
          'survey rendering unavailable',
      );
      removeCustomLayer(this.map, layer);
      this.layer = null;
      this.fatal = true;
      this.setActive(false); // active was never true here, so this does not fire.
      this.emitFatal(reason);
      return;
    }
    this.layer = layer;
    this.setActive(true);
    // Ungated lifecycle log (one-shot): buffer counts.
    console.info('[customRender] enabled', {
      shotSegments: data.line.segmentCount,
      stations: data.circle.stationCount,
      bytes: data.line.byteLength + data.circle.byteLength,
    });
    this.map.triggerRepaint();
  }

  /** Insert below the interact overlay (the lowest kept layer above the survey
   *  geometry) so the custom geometry sits above loop closures / ghosts and
   *  beneath every hover/selection overlay + labels. Falls back to the top if
   *  absent (unit-test fakes). */
  private beforeId(): string | undefined {
    return this.map.getLayer('survey-interact-shots') ? 'survey-interact-shots' : undefined;
  }

  /** Re-add the layer after MapLibre rebuilt the style without it (context
   *  restore / worker restart, see styleRestore.ts). */
  reattach(): void {
    const layer = this.layer;
    if (!this.active || !layer) return;
    if (!reAddCustomLayer(this.map, layer, this.beforeId())) {
      this.tearDownFatal(layer.getDisabledReason() ?? 'unknown');
      return;
    }
    this.map.triggerRepaint();
  }

  private disable(): void {
    this.teardown();
    // Ungated lifecycle log (one-shot): controller torn down.
    console.info('[customRender] disabled');
  }

  /** Remove the custom layer (the sole survey renderer - no stock to restore).
   *  Safe when already inactive. Non-fatal teardown only (destroy); the fatal
   *  path uses {@link tearDownFatal}. */
  private teardown(): void {
    this.setActive(false);
    removeCustomLayer(this.map, this.layer);
    this.layer = null;
    this.map.triggerRepaint();
  }

  /**
   * The custom layer hit a GL error mid-render and disabled itself. This fires
   * INSIDE MapLibre's frame (from the layer's render()), so mutating the style
   * now is unsafe. Warn ungated with the error code and DEFER the FATAL teardown
   * off the render stack. Idempotent + re-entrancy-safe. There is no stock
   * fallback: the deferred handler routes to {@link tearDownFatal} (error state),
   * not the stock-restoring {@link teardown}.
   */
  private handleSelfDisable(reason: string): void {
    // A lost context fails every GL call; the restore's re-add rebuilds the layer.
    if (!this.active || this.selfDisableScheduled || isStyleRestoring(this.map)) return;
    this.selfDisableScheduled = true;
    console.warn(
      `[customRender] custom layer self-disabled (${reason}); survey rendering unavailable`,
    );
    this.scheduleRestore(() => {
      this.selfDisableScheduled = false;
      if (this.active) this.tearDownFatal(reason);
    });
  }

  /**
   * FATAL teardown: remove the dead layer WITHOUT restoring or republishing the
   * stock layers, latch {@link fatal} so a later sync() bails, and surface the
   * error via {@link onFatal}. Deliberately does NOT fire `onActiveChange(false)`
   * - that would drive SurveyLayer to republish the stock bulk sources, exactly
   * the fallback this stage removes. The survey area stays blank (error state).
   */
  private tearDownFatal(reason: string): void {
    this.fatal = true;
    removeCustomLayer(this.map, this.layer);
    this.layer = null;
    this.active = false; // set directly: onActiveChange must NOT fire (no republish).
    this.map.triggerRepaint();
    this.emitFatal(reason);
  }

  /** Fire {@link onFatal} at most once. */
  private emitFatal(reason: string): void {
    if (this.fatalEmitted) return;
    this.fatalEmitted = true;
    this.onFatal?.(reason);
  }

  /** DEVICE-pixel style sizes for a params set (mirror the stock visual weights).
   *  Shared by build() and the incremental path so a size-only change (no vertex
   *  edit) still reaches the shader uniforms. */
  private sizeFields(params: CustomSyncParams): Pick<
    CustomRenderData,
    | 'lineHalfWidthPx'
    | 'circleRadiusPx'
    | 'circleStrokePx'
    | 'aaPx'
    | 'lineHoverWidthMul'
    | 'lineSelectWidthMul'
    | 'circleHoverSizeMul'
    | 'circleSelectSizeMul'
  > {
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    return {
      lineHalfWidthPx: (params.shotWidthPx / 2) * dpr,
      circleRadiusPx: params.stationRadiusPx * dpr,
      circleStrokePx: params.stationStrokePx * dpr,
      aaPx: dpr,
      // Highlight bump ratios (C2), dimensionless (dpr cancels) so they apply to
      // the device-px base sizes above. Absent config falls back to the baked
      // stock ratios so behavior is unchanged without config.
      lineHoverWidthMul: highlightSizeMul(
        params.shotWidthPx, params.shotHoverWidthPx, DEFAULT_SHOT_HOVER_WIDTH_MUL,
      ),
      lineSelectWidthMul: highlightSizeMul(
        params.shotWidthPx, params.shotSelectionWidthPx, DEFAULT_SHOT_SELECT_WIDTH_MUL,
      ),
      circleHoverSizeMul: highlightSizeMul(
        params.stationRadiusPx, params.stationHoverRadiusPx, DEFAULT_STATION_HOVER_SIZE_MUL,
      ),
      circleSelectSizeMul: highlightSizeMul(
        params.stationRadiusPx, params.stationSelectionRadiusPx, DEFAULT_STATION_SELECT_SIZE_MUL,
      ),
    };
  }

  /** Build the GPU-ready buffers from SoA, resolving colors + anchor. */
  private build(params: CustomSyncParams): CustomRenderData {
    const t0 = performance.now();
    const { surveyData, gpsOrigin, colorCtx } = params;
    const [anchorX, anchorY] = computeMercatorAnchor(surveyData, gpsOrigin);
    const stationRel = projectStationsRel(surveyData, gpsOrigin, anchorX, anchorY);
    const lookup = buildStationLookup(surveyData);
    const res = makeColorResolvers(surveyData, colorCtx);
    const allReference = computeStationAllReference(surveyData, lookup);
    // Apply the current dim + drag-hide sets (null on the hot path so the dim /
    // hide attributes stay all-zero without per-item predicate calls).
    const dims = this.hasDimming() ? this.dimPredicates(surveyData) : null;
    const hides = this.hasHide() ? this.hidePredicates(surveyData) : null;
    const highlights = this.hasHighlight() ? this.highlightPredicates(surveyData) : null;
    const lineBufs = buildLineBuffers(
      surveyData, stationRel, lookup, res.colorForShot, params.exclude,
      res.useDepthEndpoints ? res.colorForShotEndpoints : undefined,
      dims?.dimForShot, hides?.hideForShot, highlights?.highlightForShot,
    );
    const circle = buildCircleBuffers(
      surveyData, stationRel, res.fillForStation, res.strokeForStation, params.exclude, allReference,
      dims?.dimForStation, hides?.hideForStation, highlights?.highlightForStation,
    );

    const raised = this.raisedFlags(surveyData, lookup, params.exclude);
    const circleSeverity = this.circleSeverityScores(surveyData, colorCtx, params.exclude);
    if (raised) writeLineDrawOrder(lineBufs, raised.line);
    if (raised || circleSeverity) writeCircleDrawOrder(circle, raised?.circle, circleSeverity);

    const data: CustomRenderData = { anchorX, anchorY, line: lineBufs, circle, ...this.sizeFields(params) };

    const totalBytes = lineBufs.byteLength + circle.byteLength;
    debugLog('[customRender] build', {
      ms: +(performance.now() - t0).toFixed(1),
      shotSegments: lineBufs.segmentCount,
      stations: circle.stationCount,
      lineMB: +(lineBufs.byteLength / 1048576).toFixed(2),
      circleMB: +(circle.byteLength / 1048576).toFixed(2),
      totalMB: +(totalBytes / 1048576).toFixed(2),
    });
    // Cache products so setDimming / setDragHide / visibility-mask / incremental
    // paths can recompute just the affected arrays in place.
    const lineIdxById = new Map<number, number>();
    const lineBounds = new Float32Array(surveyData.lines.length * 4);
    for (let i = 0; i < surveyData.lines.length; i++) {
      const id = surveyData.lines[i]!.id;
      lineIdxById.set(id, i);
      writeLineBounds(lineBounds, i, lookup.get(id), stationRel);
    }
    this.lastData = data;
    this.previewOrder = null;
    this.lastLookup = lookup;
    this.lastSurveyData = surveyData;
    this.lastStationRel = stationRel;
    this.lastAllReference = allReference;
    this.lineIdxById = lineIdxById;
    this.lastLineBounds = lineBounds;
    return data;
  }

  /** True when some anchored line, immovable feature, gas-dim feature, or the
   *  plan-idle tint is currently set. */
  private hasDimming(): boolean {
    return (
      this.dimState.anchoredLineIds.size > 0 ||
      this.dimState.immovableStationFeatureIds.size > 0 ||
      this.dimState.immovableShotFeatureIds.size > 0 ||
      this.dimState.gasDimStationFeatureIds.size > 0 ||
      this.dimState.gasDimShotFeatureIds.size > 0 ||
      this.dimState.planIdleDim
    );
  }

  /** Per-station / per-shot dim LEVEL predicates for the current {@link dimState}:
   *  a feature dims fully (1) when its line is anchored OR its featureId is
   *  immovable; else it dims at {@link GAS_DIM_LEVEL} (0.5) when its featureId is
   *  beyond the active gas-reach budget OR the plan-idle tint (#395 revision) is
   *  on (every feature dims) - full dim wins on overlap either way. */
  private dimPredicates(surveyData: SurveyData): {
    dimForStation: (g: number) => number;
    dimForShot: (globalShotIdx: number, lineId: number) => number;
  } {
    const {
      anchoredLineIds, immovableStationFeatureIds, immovableShotFeatureIds,
      gasDimStationFeatureIds, gasDimShotFeatureIds, planIdleDim,
    } = this.dimState;
    return {
      dimForStation: (g: number): number => {
        const sid = surveyData.stationLineIds[g]!;
        const fid = sid * FEATURE_ID_STRIDE + surveyData.stationIndices[g]!;
        if (
          anchoredLineIds.has(sid) ||
          (immovableStationFeatureIds.size > 0 && immovableStationFeatureIds.has(fid))
        ) {
          return 1;
        }
        const gasDim = gasDimStationFeatureIds.size > 0 && gasDimStationFeatureIds.has(fid);
        return gasDim || planIdleDim ? GAS_DIM_LEVEL : 0;
      },
      dimForShot: (globalShotIdx: number, lineId: number): number => {
        const fid = lineId * FEATURE_ID_STRIDE + surveyData.shotIds[globalShotIdx]!;
        if (
          anchoredLineIds.has(lineId) ||
          (immovableShotFeatureIds.size > 0 && immovableShotFeatureIds.has(fid))
        ) {
          return 1;
        }
        const gasDim = gasDimShotFeatureIds.size > 0 && gasDimShotFeatureIds.has(fid);
        return gasDim || planIdleDim ? GAS_DIM_LEVEL : 0;
      },
    };
  }

  /** True when a drag is hiding some feature (drag active). */
  private hasDragHide(): boolean {
    return (
      (this.hideState.lineIds?.size ?? 0) > 0 ||
      (this.hideState.stationGlobalIndices?.size ?? 0) > 0 ||
      (this.hideState.shotGlobalIndices?.size ?? 0) > 0
    );
  }

  /** True when either a hidden Section or an active drag is hiding features. */
  private hasHide(): boolean {
    return this.sectionHiddenLines.size > 0 || this.hasDragHide();
  }

  /** Per-station / per-shot hide predicates combining hidden Sections and the
   *  active drag-exclusion set: a feature hides when its line is section-hidden
   *  OR its line / global station index / global shot index is drag-excluded. */
  private hidePredicates(surveyData: SurveyData): {
    hideForStation: (g: number) => boolean;
    hideForShot: (globalShotIdx: number, lineId: number) => boolean;
  } {
    const { lineIds, stationGlobalIndices, shotGlobalIndices } = this.hideState;
    const sectionHidden = this.sectionHiddenLines;
    return {
      hideForStation: (g: number): boolean => {
        const sid = surveyData.stationLineIds[g]!;
        return (
          sectionHidden.has(sid) ||
          stationGlobalIndices?.has(g) === true ||
          lineIds?.has(sid) === true
        );
      },
      hideForShot: (globalShotIdx: number, lineId: number): boolean =>
        sectionHidden.has(lineId) ||
        shotGlobalIndices?.has(globalShotIdx) === true ||
        lineIds?.has(lineId) === true,
    };
  }

  /** True when any emphasis source has a line (hover / selection active). */
  private hasHighlight(): boolean {
    return (
      this.segmentHoverState.size > 0 ||
      this.lineHoverState.size > 0 ||
      this.lineSelectState.size > 0
    );
  }

  /** Merged emphasis level for one line: hover (2) if in either hover source,
   *  3 if it is selected as well, else selection (1) if selected, else none (0).
   *  Hover wins over selection, except that it never thins a selected line. */
  private highlightLevel(lineId: number): number {
    if (this.segmentHoverState.has(lineId) || this.lineHoverState.has(lineId)) {
      return this.lineSelectState.has(lineId) ? HIGHLIGHT_HOVER_SELECTED : HIGHLIGHT_HOVER;
    }
    if (this.lineSelectState.has(lineId)) return HIGHLIGHT_SELECT;
    return HIGHLIGHT_NONE;
  }

  /**
   * The size multiplier the circle shader draws a station marker at (radius and
   * stroke both scale by it): a hovered / selected line's markers take the
   * configured highlight size, which wins over the zero-datum 2x, else 1 - the
   * `sizeMul` choice in the circle vertex shader (`shaders.ts`). The station
   * pick sizes the drawn disc with it (`SurveyGeometryIndex.nearestStation`).
   */
  stationSizeMul(lineId: number, zeroDatum: boolean): number {
    const level = this.highlightLevel(lineId);
    const d = this.lastData;
    if (level >= HIGHLIGHT_HOVER && d) return d.circleHoverSizeMul;
    if (level === HIGHLIGHT_SELECT && d) return d.circleSelectSizeMul;
    return zeroDatum ? 2 : 1;
  }

  /**
   * The width multiplier the line shader draws a line's shots at: the
   * configured hover / selection width of a highlighted line, else 1 (the
   * `widthMul` choice in the line vertex shader). The shot pick sizes the drawn
   * line with it (`SurveyGeometryIndex.nearestShot`).
   */
  shotWidthMul(lineId: number): number {
    const level = this.highlightLevel(lineId);
    const d = this.lastData;
    if (level === HIGHLIGHT_HOVER_SELECTED && d) return Math.max(d.lineHoverWidthMul, d.lineSelectWidthMul);
    if (level === HIGHLIGHT_HOVER && d) return d.lineHoverWidthMul;
    if (level === HIGHLIGHT_SELECT && d) return d.lineSelectWidthMul;
    return 1;
  }

  /** Per-station / per-shot highlight predicates resolving the merged emphasis
   *  level for a feature's line (0 none, 1 selection, 2 hover, 3 both). */
  private highlightPredicates(surveyData: SurveyData): {
    highlightForStation: (g: number) => number;
    highlightForShot: (globalShotIdx: number, lineId: number) => number;
  } {
    return {
      highlightForStation: (g: number): number =>
        this.highlightLevel(surveyData.stationLineIds[g]!),
      highlightForShot: (_globalShotIdx: number, lineId: number): number =>
        this.highlightLevel(lineId),
    };
  }

  /**
   * Update the anchored / immovable dim set (SurveyLayer.setAnchoredLines /
   * setImmovableFeatures). Rare (fires on move-tool activation, not per frame),
   * so it takes the cheap path: recompute ONLY the two per-vertex dim arrays
   * from the cached SoA + exclusion and re-upload just those GPU buffers, no
   * reprojection or color packing. State is stored regardless so the next full
   * build (geometry flush / drag / re-enable) reproduces it.
   */
  setDimming(state: CustomDimState): void {
    this.dimState = state;
    if (!this.active || !this.layer || !this.lastData || !this.lastLookup || !this.lastSurveyData) {
      return;
    }
    const survey = this.lastSurveyData;
    const exclude = this.lastParams?.exclude;
    const { dimForStation, dimForShot } = this.dimPredicates(survey);
    const lineDim = computeLineDim(survey, this.lastLookup, dimForShot, exclude);
    const circleDim = computeCircleDim(survey, dimForStation, exclude);
    // Keep the cached buffers coherent so a later context restore / re-upload
    // (update()) carries the dim state without a fresh setDimming.
    this.lastData.line.dim = lineDim;
    this.lastData.circle.dim = circleDim;
    this.layer.updateDim(lineDim, circleDim);
    this.map.triggerRepaint();
  }

  /** Apply both ends of a drag change, preserving any section visibility mask. */
  setDragHide(exclusion: CustomRenderExclusion | null): void {
    const prev = this.hideState;
    this.hideState = exclusion ?? EMPTY_EXCLUSION;
    if (!this.lastSurveyData) return;
    const changed = changedDragLines(prev, this.hideState, this.lastSurveyData);
    if (!changed.length) return;
    if (this.patchAttribute('hide', changed) !== null) return;

    const { lastSurveyData: survey, lastData: data, lastLookup: lookup, layer } = this;
    if (!this.active || !layer || !data || !lookup) return;
    const exclude = this.lastParams?.exclude;
    const hides = this.hasHide() ? this.hidePredicates(survey) : null;
    data.line.hide = hides
      ? computeLineDim(survey, lookup, hides.hideForShot, exclude)
      : new Float32Array(data.line.vertexCount);
    data.circle.hide = hides
      ? computeCircleDim(survey, hides.hideForStation, exclude)
      : new Float32Array(data.circle.vertexCount);
    layer.updateHide(data.line.hide, data.circle.hide);
    this.map.triggerRepaint();
  }

  /**
   * Fast path when `SurveyData` identity, GPS origin, and color globals are
   * all unchanged (e.g. hiding/showing a Section, temporary reveal on click,
   * or a style-size update). Avoids the O(N) layout/anchor/coord scans of
   * `planIncrementalUpdate` and sub-uploads only the changed lines' `a_hide`
   * ranges via `gl.bufferSubData`.
   */
  private tryVisibilityOnly(
    prevParams: CustomSyncParams,
    params: CustomSyncParams,
    prevHidden: ReadonlySet<number>,
    nextHidden: ReadonlySet<number>,
  ): boolean {
    if (!this.lastData || !this.layer || !this.lastSurveyData) return false;
    if (prevParams.exclude || params.exclude) return false;
    if (params.surveyData !== this.lastSurveyData) return false;
    if (!sameGpsOrigin(prevParams.gpsOrigin, params.gpsOrigin)) return false;
    if (!sameColorGlobals(prevParams.colorCtx, params.colorCtx)) return false;

    const sizes = this.sizeFields(params);
    const sizeChanged =
      this.lastData.lineHalfWidthPx !== sizes.lineHalfWidthPx ||
      this.lastData.circleRadiusPx !== sizes.circleRadiusPx ||
      this.lastData.circleStrokePx !== sizes.circleStrokePx ||
      this.lastData.aaPx !== sizes.aaPx ||
      this.lastData.lineHoverWidthMul !== sizes.lineHoverWidthMul ||
      this.lastData.lineSelectWidthMul !== sizes.lineSelectWidthMul ||
      this.lastData.circleHoverSizeMul !== sizes.circleHoverSizeMul ||
      this.lastData.circleSelectSizeMul !== sizes.circleSelectSizeMul;
    if (sizeChanged) Object.assign(this.lastData, sizes);

    const hideChanged = this.applySectionHideDelta(prevHidden, nextHidden);
    if (sizeChanged && !hideChanged) this.map.triggerRepaint();
    return true;
  }

  /**
   * Patch and sub-upload ONLY the `a_hide` vertex ranges for lines whose
   * hidden state flipped between `prevHidden` and `nextHidden`. Returns true
   * when any GPU hide upload was performed.
   */
  private applySectionHideDelta(
    prevHidden: ReadonlySet<number>,
    nextHidden: ReadonlySet<number>,
  ): boolean {
    const changed = diffHiddenLineIds(prevHidden, nextHidden);
    return changed.length > 0 && this.patchAttribute('hide', changed, true) === true;
  }

  /** Return null for a full rebuild of this flag and false for an empty patch.
   *  Section toggles always patch their ranges, including large contiguous runs. */
  private patchAttribute(attribute: 'hide' | 'highlight', changed: number[], section = false): boolean | null {
    const { layer, lastData: data, lastLookup: lookup, lastSurveyData: survey, lineIdxById } = this;
    if (!this.active || !layer || !data || !lookup || !survey || !lineIdxById) return null;
    if (this.lastParams?.exclude || (!section && changed.length > survey.lines.length / 2)) return null;

    const partial = attribute === 'hide' &&
      (this.hideState.stationGlobalIndices?.size || this.hideState.shotGlobalIndices?.size);
    const delta = applyLineAttributeDelta(
      changed, survey, lineIdxById, lookup, data.line, data.circle, attribute,
      attribute === 'highlight'
        ? (id) => this.highlightLevel(id)
        : (id) => Number(this.sectionHiddenLines.has(id) || this.hideState.lineIds?.has(id) === true),
      partial ? this.hidePredicates(survey) : null,
    );
    if (!delta.anyChanged) return false;
    if (delta.lineRuns === null || delta.circleRuns === null) {
      if (attribute === 'hide') layer.updateHide(data.line.hide, data.circle.hide);
      else layer.updateHighlight(data.line.highlight, data.circle.highlight);
    } else {
      for (const [start, count] of delta.lineRuns) layer.uploadFlagRange('line', attribute, start, count);
      for (const [start, count] of delta.circleRuns) layer.uploadFlagRange('circle', attribute, start, count);
    }
    this.map.triggerRepaint();
    return true;
  }

  /**
   * Emphasize the hovered connected segment (SurveyLayer.setHoveredSegment for
   * the Move Segment tool) at hover level. Pass an empty array to clear (hover
   * leaves geometry / drag begins). See {@link refreshHighlight}.
   */
  setHighlight(lineIds: readonly number[]): void {
    const prev = this.segmentHoverState;
    this.segmentHoverState = lineIds.length > 0 ? new Set(lineIds) : EMPTY_FEATURE_SET;
    this.refreshHighlight(diffHiddenLineIds(prev, this.segmentHoverState));
  }

  /**
   * Emphasize the single hovered / panel-row-hovered line at hover level
   * (SurveyLayer.setHoveredLine). Empty array clears. The stock renderer used
   * the same `hover` feature-state the Move-Segment set does, so both feed the
   * hover level here. See {@link refreshHighlight}.
   */
  setLineHover(lineIds: readonly number[]): void {
    const prev = this.lineHoverState;
    this.lineHoverState = lineIds.length > 0 ? new Set(lineIds) : EMPTY_FEATURE_SET;
    this.refreshHighlight(diffHiddenLineIds(prev, this.lineHoverState));
  }

  /**
   * Emphasize the selected line at the (smaller) selection level
   * (SurveyLayer.setSelectedLine). Empty array clears. When a line is both
   * selected and hovered the merge yields hover level (hover wins). See
   * {@link refreshHighlight}.
   */
  setLineSelect(lineIds: readonly number[]): void {
    const prev = this.lineSelectState;
    this.lineSelectState = lineIds.length > 0 ? new Set(lineIds) : EMPTY_FEATURE_SET;
    this.refreshHighlight(diffHiddenLineIds(prev, this.lineSelectState));
  }

  /** Clear every emphasis source (segment hover, line hover, selection) in one
   *  refresh. Cheaper + clearer than three empty setters at a clear-all site. */
  clearHighlights(): void {
    const changed = new Set([...this.segmentHoverState, ...this.lineHoverState, ...this.lineSelectState]);
    this.segmentHoverState = EMPTY_FEATURE_SET;
    this.lineHoverState = EMPTY_FEATURE_SET;
    this.lineSelectState = EMPTY_FEATURE_SET;
    this.refreshHighlight([...changed]);
  }

  /**
   * Draw one line's shots and markers above every other line, whatever
   * their kinds (null: none). SurveyLayer raises the selection's line - the
   * selected line, or the line of the selected station or shot - so the
   * whole of it shows where it runs over the real line; the hit test gives it
   * the click there too (`ResolveOptions.raisedLineId`). Only the two index
   * buffers change: they are rewritten and re-uploaded when an order moved.
   * State is stored regardless, so the next build reproduces it.
   */
  setRaisedLine(lineId: number | null): void {
    if (this.raisedLineId === lineId) return;
    this.raisedLineId = lineId;
    const { layer, lastData, lastLookup, lastSurveyData } = this;
    if (!this.active || !layer || !lastData || !lastLookup || !lastSurveyData) return;
    const raised = this.raisedFlags(lastSurveyData, lastLookup, this.lastParams?.exclude);
    const circleSeverity = this.lastParams
      ? this.circleSeverityScores(lastSurveyData, this.lastParams.colorCtx, this.lastParams.exclude)
      : null;
    const lineMoved = writeLineDrawOrder(lastData.line, raised?.line);
    const circleMoved = writeCircleDrawOrder(lastData.circle, raised?.circle, circleSeverity);
    if (lineMoved) layer.uploadLineIndices();
    if (circleMoved) layer.uploadCircleIndices();
    if (lineMoved || circleMoved) this.map.triggerRepaint();
  }

  /** Active per-station Survey Issues severity scores for circle draw order, or
   *  null whenever Survey Issues is not painting station fills (line/depth mode
   *  or an overlay / plan-idle / comment tint overriding it). */
  private circleSeverityScores(
    survey: SurveyData,
    colorCtx: DisplayColorContext,
    exclude?: CustomRenderExclusion,
  ): Float32Array | null {
    const scores = activeStationSeverity(colorCtx);
    return scores ? compactCircleSeverity(survey, scores, exclude) : null;
  }

  /** Per-vertex raised flags for the draw-order writers (the raised line's
   *  shots and stations), in the buffers' layout; null when none is raised. */
  private raisedFlags(
    survey: SurveyData,
    lookup: Map<number, Map<number, number>>,
    exclude?: CustomRenderExclusion,
  ): { line: Float32Array; circle: Float32Array } | null {
    const sid = this.raisedLineId;
    if (sid === null) return null;
    return {
      line: computeLineDim(survey, lookup, (_g, lineId) => lineId === sid, exclude),
      circle: computeCircleDim(survey, (g) => survey.stationLineIds[g] === sid, exclude),
    };
  }

  /** Re-evaluate the merged level on the lines that changed source membership. */
  private refreshHighlight(changed: number[]): void {
    if (!changed.length || this.patchAttribute('highlight', changed) !== null) return;
    if (!this.active || !this.layer || !this.lastData || !this.lastLookup || !this.lastSurveyData) {
      return;
    }
    const survey = this.lastSurveyData;
    const exclude = this.lastParams?.exclude;
    const lineHighlight = this.hasHighlight()
      ? computeLineDim(survey, this.lastLookup, this.highlightPredicates(survey).highlightForShot, exclude)
      : new Float32Array(this.lastData.line.vertexCount);
    const circleHighlight = this.hasHighlight()
      ? computeCircleDim(survey, this.highlightPredicates(survey).highlightForStation, exclude)
      : new Float32Array(this.lastData.circle.vertexCount);
    this.lastData.line.highlight = lineHighlight;
    this.lastData.circle.highlight = circleHighlight;
    this.layer.updateHighlight(lineHighlight, circleHighlight);
    this.map.triggerRepaint();
  }

  /**
   * Try to apply an edit incrementally (only the changed lines' vertex
   * ranges) instead of a full rebuild. Returns false to fall back to build().
   * Requires an active layer with cached products; `planIncrementalUpdate` gates
   * on layout / color-global / anchor / gps stability (see incremental.ts).
   */
  private tryIncremental(prevParams: CustomSyncParams, params: CustomSyncParams): boolean {
    const prev = this.lastSurveyData;
    const layer = this.layer;
    const lineBufs = this.lastData?.line;
    const circle = this.lastData?.circle;
    const rel = this.lastStationRel;
    const allRef = this.lastAllReference;
    const lookup = this.lastLookup;
    if (!prev || !layer || !this.lastData || !lineBufs || !circle || !rel || !allRef || !lookup) return false;
    // A build-time exclusion (tests) compacts the buffers, breaking the g↦[4g]
    // station map the incremental path relies on; only the live (full) path is
    // eligible.
    if (prevParams.exclude || params.exclude) return false;
    const next = params.surveyData;
    const plan = planIncrementalUpdate(
      prev, next, prevParams.colorCtx, params.colorCtx,
      prevParams.gpsOrigin, params.gpsOrigin, this.lastData.anchorX, this.lastData.anchorY,
    );
    if (!plan) return false;

    // Reproject moved stations in place (same anchor by the plan's gate).
    const { anchorX, anchorY } = this.lastData;
    for (const g of plan.reprojectStationGlobals) {
      const ll = metersToMapCoords(next.stationCoords[g * 3]!, next.stationCoords[g * 3 + 1]!, params.gpsOrigin);
      const [mx, my] = lngLatToMercator(ll[0], ll[1]);
      rel[g * 2] = mx - anchorX;
      rel[g * 2 + 1] = my - anchorY;
    }

    const res = makeColorResolvers(next, params.colorCtx);
    const dims = this.hasDimming() ? this.dimPredicates(next) : null;
    const hides = this.hasHide() ? this.hidePredicates(next) : null;
    const highlights = this.hasHighlight() ? this.highlightPredicates(next) : null;
    const lineInputs: LineShotInputs = {
      colorForShot: res.colorForShot,
      colorForShotEndpoints: res.useDepthEndpoints ? res.colorForShotEndpoints : undefined,
      dimForShot: dims?.dimForShot,
      hideForShot: hides?.hideForShot,
      highlightForShot: highlights?.highlightForShot,
    };
    const circleInputs: CircleStationInputs = {
      fillForStation: res.fillForStation,
      strokeForStation: res.strokeForStation,
      dimForStation: dims?.dimForStation,
      hideForStation: hides?.hideForStation,
      highlightForStation: highlights?.highlightForStation,
    };

    // Re-emit each dirty line's segment range + its stations (all-reference
    // first, since a station read depends on it), collecting station slots.
    // Both index buffers draw by rank (the real line on top), so a kind edit -
    // which moves its shots between ranks, and maybe stations - redoes the
    // line order and, when a station's rank moved, the circle order below.
    const circleSlots: number[] = [];
    let rankMoved = false;
    let anyKindEdited = false;
    for (const si of plan.dirtyLineIdxs) {
      const line = next.lines[si]!;
      const inner = lookup.get(line.id);
      // A station's kind mask reads only its line's shot kinds (the layout is
      // fixed by the plan's gate), so only a kind edit can move a rank: snapshot
      // the ranks just then, not on every position edit.
      let kindsEdited = false;
      for (let i = line.shotOffset; i < line.shotOffset + line.shotCount; i++) {
        if (prev.shotFlags[i] !== next.shotFlags[i]) {
          kindsEdited = true;
          break;
        }
      }
      if (kindsEdited) anyKindEdited = true;
      const rankBefore = kindsEdited && inner ? Array.from(inner.values(), (g) => stationKindRank(allRef[g]!)) : null;
      recomputeLineAllReference(next, lookup, line, allRef);
      if (inner) {
        let k = 0;
        for (const g of inner.values()) {
          if (rankBefore && stationKindRank(allRef[g]!) !== rankBefore[k++]) rankMoved = true;
          recomputeStation(circle, g, next, rel, circleInputs, allRef[g]!);
          circleSlots.push(g);
        }
      }
      recomputeLineShots(lineBufs, si, next, rel, lookup, lineInputs);
      if (this.lastLineBounds) writeLineBounds(this.lastLineBounds, si, inner, rel);
    }
    const raised = anyKindEdited || rankMoved ? this.raisedFlags(next, lookup) : null;
    const circleSeverity = rankMoved ? this.circleSeverityScores(next, params.colorCtx) : null;
    if (anyKindEdited && writeLineDrawOrder(lineBufs, raised?.line)) layer.uploadLineIndices();
    if (rankMoved && writeCircleDrawOrder(circle, raised?.circle, circleSeverity)) layer.uploadCircleIndices();

    // Sub-upload: one contiguous segment range per line; coalesced station runs.
    for (const si of plan.dirtyLineIdxs) {
      const segStart = lineBufs.lineRanges[si * 2]!;
      const segCount = lineBufs.lineRanges[si * 2 + 1]!;
      layer.uploadLineVertexRange(segStart * 4, segCount * 4);
    }
    circleSlots.sort((a, b) => a - b);
    for (const [vStart, vCount] of coalesceVertexRuns(circleSlots, 4)) {
      layer.uploadCircleVertexRange(vStart, vCount);
    }

    // Refresh caches + size uniforms (a size-only change needs no upload).
    Object.assign(this.lastData, this.sizeFields(params));
    this.lastSurveyData = next;
    this.map.triggerRepaint();
    return true;
  }

  /**
   * Try to apply a pure global recolor (analytical-overlay enter/exit, theme
   * change, depth / severity toggle) as a color-only re-upload instead of a full
   * rebuild. The geometry is unchanged, so this recomputes ONLY the four color
   * arrays via the shared resolvers (in the SAME SoA order the full build wrote
   * them, so the bytes are identical to a rebuild) and re-uploads just the two
   * color buffers. Returns false to fall back to build() when the change is not
   * color-only (see {@link planColorOnlyUpdate}) or a build-time exclusion is
   * active (compaction breaks the g↦[4g] map, as for {@link tryIncremental}).
   */
  private tryColorOnly(prevParams: CustomSyncParams, params: CustomSyncParams, force = false): boolean {
    const prev = this.lastSurveyData;
    const layer = this.layer;
    const lineBufs = this.lastData?.line;
    const circle = this.lastData?.circle;
    const lookup = this.lastLookup;
    if (!prev || !layer || !this.lastData || !lineBufs || !circle || !lookup) return false;
    if (prevParams.exclude || params.exclude) return false;
    const next = params.surveyData;
    if (
      !planColorOnlyUpdate(
        prev, next, prevParams.colorCtx, params.colorCtx,
        prevParams.gpsOrigin, params.gpsOrigin, this.lastData.anchorX, this.lastData.anchorY, force,
      )
    ) {
      return false;
    }

    const res = makeColorResolvers(next, params.colorCtx);
    recomputeLineColors(
      lineBufs, next, lookup, res.colorForShot,
      res.useDepthEndpoints ? res.colorForShotEndpoints : undefined,
    );
    recomputeCircleColors(circle, next, res.fillForStation, res.strokeForStation);
    layer.updateColors(lineBufs.colorFrom, lineBufs.colorTo, circle.fill, circle.stroke);
    const prevSeverity = this.circleSeverityScores(prev, prevParams.colorCtx);
    const nextSeverity = this.circleSeverityScores(next, params.colorCtx);
    if (force || prevSeverity !== nextSeverity) {
      const raised = this.raisedFlags(next, lookup);
      if (writeCircleDrawOrder(circle, raised?.circle, nextSeverity)) {
        layer.uploadCircleIndices();
      }
    }

    // Cache coherence: geometry buffers are untouched; refresh the survey ref +
    // size uniforms (a size-only change rides here with no extra upload).
    Object.assign(this.lastData, this.sizeFields(params));
    this.lastSurveyData = next;
    this.map.triggerRepaint();
    return true;
  }

  /**
   * Live colour-scale preview (palette hover, Levels drag): recolour the CURRENT
   * geometry with `colorCtx` through LUT-backed resolvers and re-upload only the
   * endpoints and fills. No labels, no geometry, no snapshot change - the next
   * {@link sync} replaces these approximate colours with exact ones. Returns
   * false when there is nothing live to recolour (the caller then syncs).
   */
  previewColors(colorCtx: DisplayColorContext): boolean {
    if (this.disposed || this.fatal || !this.active) return false;
    const params = this.lastParams;
    const data = this.lastSurveyData;
    const layer = this.layer;
    const lineBufs = this.lastData?.line;
    const circle = this.lastData?.circle;
    const lookup = this.lastLookup;
    if (!params || params.exclude || !data || !layer || !lineBufs || !circle || !lookup) return false;
    this.previewOrder ??= segmentShotOrder(data, lookup);
    writePreviewColors(data, this.previewOrder, makePreviewResolvers(data, colorCtx), lineBufs, circle.fill);
    layer.updatePreviewColors();
    this.previewed = true;
    this.map.triggerRepaint();
    return true;
  }

  private installHook(): void {
    if (this.hookInstalled || typeof window === 'undefined') return;
    (window as unknown as Record<string, unknown>)[CUSTOM_RENDER_SYNC_HOOK] = () =>
      this.runSyncHook();
    this.hookInstalled = true;
  }

  /**
   * Body of the runtime `__stalagmightSyncCustomRender` hook. Prefer a
   * fresh-geometry resync (SurveyLayer reads the store) so a manual re-sync
   * after a project switch never rebuilds from a stale `lastParams` snapshot;
   * fall back to the snapshot only when no resync was wired (unit tests).
   */
  private runSyncHook(): void {
    if (this.disposed) return;
    if (this.resync) this.resync();
    else if (this.lastParams) this.sync(this.lastParams);
  }

  /**
   * Lightweight release WITHOUT touching the map (no removeLayer, no stock
   * republish). Called on MapCanvas unmount via SurveyLayer.releaseVtRegistry(),
   * which deliberately skips the full {@link destroy} for unmount speed. Without
   * this the window sync hook would pin this controller (and its cached
   * SurveyData + GL buffers) alive until the next SurveyLayer overwrites the
   * global -> hundreds of MB retained on large projects (#mem). Uninstalls the
   * hook, sets the {@link disposed} guard so a late hook fire / sync bails, and
   * nulls the heavy caches. `map.remove()` handles the layer's GL teardown, so a
   * republish here would be wasted work. Idempotent.
   */
  dispose(): void {
    this.disposed = true;
    if (this.hookInstalled && typeof window !== 'undefined') {
      delete (window as unknown as Record<string, unknown>)[CUSTOM_RENDER_SYNC_HOOK];
      this.hookInstalled = false;
    }
    this.lastParams = null;
    this.lastData = null;
    this.previewOrder = null;
    this.lastLookup = null;
    this.lastSurveyData = null;
    this.lastStationRel = null;
    this.lastAllReference = null;
    this.lastLineBounds = null;
    this.lineIdxById = null;
    this.sectionHiddenLines = EMPTY_HIDDEN_LINES;
  }

  destroy(): void {
    if (this.active) this.disable();
    // Reuse dispose() for the hook removal + cache clearing (DRY); the active-layer
    // teardown above is destroy()'s addition over the unmount-lite dispose() path.
    this.dispose();
  }
}
