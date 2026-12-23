/**
 * Controller wiring the custom-render LABEL pass into SurveyLayer (#customRender
 * labels, Phase 2). Sibling of `controller.ts` (geometry); intentionally a
 * SEPARATE class + custom layer so labels enable / fail / rebuild independently
 * of the geometry layer (design §8: "the two custom layers can fail
 * independently"). SurveyLayer constructs one of these alongside the geometry
 * controller and calls `sync(...)` after each flush.
 *
 * SOLE renderer (no gate): the custom label layer is now the only label path -
 * `sync()` always builds/enables it and hides the five stock text layers. It is
 * an independent sibling of the geometry layer (labels anchor from `SurveyData`,
 * not the geometry buffers), so it enables / fails / rebuilds on its own. There
 * is NO stock fallback: an unrecoverable GL failure removes the dead layer and
 * calls `onFatal(reason)` (error state) instead of restoring stock. The
 * `setStockLabelVisibility` restore path survives only for the non-fatal
 * `destroy()` teardown (a later stage deletes the stock label layers).
 *
 * SCOPE (Phase 3): ALL FIVE kinds - shot labels, station labels, line names,
 * station comments, shot comments. It builds every kind's descriptors, hides the
 * five stock text layers while active, and drives each kind's visibility via a
 * shader uniform (the `setShow*` setters). Reference-shot hiding and the
 * move-comment palette tint are reproduced from the flags + `commentColor`
 * resolver already threaded through the tessellator.
 *
 * SCOPE: the build is VIEWPORT-SCOPED with a per-label REVEAL ZOOM
 * (`labelReveal.ts`) that folds the screen-space declutter AND the zoom-band
 * decimation into one float per label - the min live zoom at which it draws.
 * Only anchors inside the padded viewport build; below the label-build zoom
 * (13.5/13 hysteresis) only the cheap line names build (down to their own
 * minzoom 10), below 10 nothing. The reveal pass runs synchronously on every
 * `sync()` (edits stay immediate - the whole point of this project); labels are
 * emitted up to `buildZoom + EMIT_SLACK` so a modest zoom-in needs no rebuild at
 * all (the shader admits more labels per frame as the live zoom rises). A camera
 * settle only rebuilds when the padded viewport is EXITED (pan / zoom-out) or the
 * live zoom passes `buildZoom + EMIT_SLACK/2` (deep zoom-in) - zoom-in otherwise
 * needs no rebuild, which is the core latency fix. ADAPTIVE EMIT sharpens this at
 * high zoom: when the viewport-scoped candidate set is small (`ADAPTIVE_EMIT_MAX`)
 * the build emits it IN FULL (reveal ladder to the app max zoom) so a zoom-in is
 * ENTIRELY rebuild-free - the emitted slack window only bounds vertices in the
 * crowded low-zoom case. A per-kind / reference toggle
 * stays off the render loop: it flips the uniform and reruns the reveal pass
 * (cheap reveal-only re-upload), never a buffer rebuild. The one exception is
 * switching station labels between IDs and names (`setStationLabelMode`): the
 * text is baked into the glyph quads, so that switch rebuilds, like any edit.
 *
 * FONT READINESS: the SDF atlas needs the bundled font loaded (async). If a sync
 * arrives before the font resolves, it is remembered and built once the font is
 * ready (then `triggerRepaint`); every later sync is synchronous.
 */
import type { Map as MaplibreMap } from 'maplibre-gl';
import type { GpsOrigin, DecimalPrecision } from '../../../../types/config';
import type { SurveyData } from '../../../../types/survey-data';
import { findStationGlobalIndex } from '../../../../types/survey-index';
import type { MapThemeColors } from '../../../../utils/themeColors';
import { debugLog } from '../../../../utils/debugLog';
import { FEATURE_ID_STRIDE } from '../../../../utils/ids';
import { commentColorForKey } from '../displayColor';
import { lngLatToMercator } from '../mercatorCoords';
import { computeMercatorAnchor } from './mercator';
import {
  buildLabelDescriptors,
  shapeDescriptors,
  buildLabelBuffersFromShaped,
  buildLabelFlags,
  buildLabelRevealZooms,
  type LabelBuildContext,
  type LabelDescriptor,
  type ViewportRel,
} from './labelTessellate';
import { shownStationIdAt } from './labelMergeGroups';
import { shapedExtent, ShapeCache, type ExtentEm, type ShapedLabel } from './labelLayout';
import {
  computeRevealZooms,
  labelVirtualRank,
  REVEAL_NEVER,
  REVEAL_UNREACHABLE,
  VIRTUAL_RANK_REAL,
  EMIT_SLACK,
  ADAPTIVE_EMIT_MAX,
  emitSlackFor,
  shadowedByKind,
  type RevealReservation,
} from './labelReveal';
import { labelColorContextFrom, type StationLabelText } from './labelText';
import type { ColorScaleInput } from '../../../../utils/palettes';
import { LABEL_KIND, LABEL_KIND_COUNT, LABEL_FLAG, type LabelKind } from './labelShaders';
import { LABEL_KIND_STYLE, interpolateStops } from './labelStyle';
import { packCssColor, type Rgba8 } from './colorPack';
import type { CachedCustomGeometry, CustomDimState } from './controller';
import type { CustomRenderExclusion } from './tessellate';
import { sameGpsOrigin } from './incremental';
import { sameColorScaleInput } from '../../../../utils/palettes';
import {
  EMPTY_HIDDEN_LINES,
  diffHiddenLineIds,
  changedLinesIntersectViewport,
} from './visibilityMask';
import type { ErrorLabelInput } from '../issueScore';
import {
  GlyphAtlas,
  ensureLabelFont,
  createTinySdfRasterizer,
  canRasterize,
  type GlyphRasterizer,
} from './glyphAtlas';
import { resolveHaloColors, type LabelStyleInputs } from './labelStyle';
import { SurveyCustomLabelLayer, type LabelRenderData } from './surveyCustomLabelLayer';
import { CUSTOM_LABELS_SYNC_HOOK } from './labelsGate';
import { addCustomLayer, isStyleRestoring, reAddCustomLayer, removeCustomLayer } from './styleRestore';

/** Same off-the-render-stack deferral as the geometry controller. Used both for
 *  the fail-safe restore and to coalesce camera-settle viewport rebuilds. */
function defaultScheduleRestore(fn: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => fn());
  else if (typeof queueMicrotask === 'function') queueMicrotask(fn);
  else setTimeout(fn, 0);
}

/** Whether `inner` is fully contained by `outer` (both anchor-relative mercator
 *  rects). The camera-exit test: the current on-screen bounds must stay inside
 *  the padded viewport the last build scoped to, else labels near an edge are
 *  missing and a rebuild is due. */
function rectContains(outer: ViewportRel, inner: ViewportRel): boolean {
  return (
    inner.minX >= outer.minX &&
    inner.maxX <= outer.maxX &&
    inner.minY >= outer.minY &&
    inner.maxY <= outer.maxY
  );
}

// ─── Phase 4: viewport scoping + camera-triggered rebuild ─────────────────────

/** Zoom hysteresis for the EXPENSIVE label kinds (shot/station labels + comments),
 *  matching the stock `SurveyLayer.LABEL_BUILD_ZOOM` / `LABEL_DROP_ZOOM` +
 *  `labelBuildDecision.ts`: build once past 13.5, drop only once below 13. Below
 *  the band those kinds build NOTHING. */
const LABEL_BUILD_ZOOM = 13.5;
const LABEL_DROP_ZOOM = 13;
/** Line names are cheap (1 per line) and orienting, so they follow their
 *  own `minzoom` (10, the stock `survey-labels` layer) rather than the expensive
 *  band - they still show at z10..13.5. Below 10 the shader hides them anyway. */
const LINE_NAME_MIN_ZOOM = LABEL_KIND_STYLE[LABEL_KIND.LINE_NAME].minzoom;
/** Padded-viewport margin as a fraction of the viewport span, applied to EACH
 *  side (0.5 → the build box is 2× the viewport per axis, a half-screen margin
 *  all round). Generous enough that a modest pan does not reach blank areas
 *  before the next camera-settle rebuild; tunable. */
const VIEWPORT_PADDING = 0.5;
/** Live zoom above `buildZoom + this` triggers a coalesced rebuild while zooming
 *  IN, extending the emitted slack window (EMIT_SLACK/2 = one band of headroom
 *  before the emitted set runs out). Only deep zoom-ins pay a rebuild. */
const ZOOM_IN_SLACK_REBUILD = EMIT_SLACK / 2;

/** Below the expensive band but at/above line minzoom: only line names. */
const LINE_ONLY_KINDS: ReadonlySet<LabelKind> = new Set([LABEL_KIND.LINE_NAME]);
/** Below line minzoom: nothing builds. */
const NO_KINDS: ReadonlySet<LabelKind> = new Set();
/** The kinds the line-only build leaves out (only built past the band). */
const EXPENSIVE_KINDS: readonly LabelKind[] = Array.from(
  { length: LABEL_KIND_COUNT },
  (_, k) => k as LabelKind,
).filter((k) => !LINE_ONLY_KINDS.has(k));
/** How far (CSS px at the expensive kinds' minzoom, where a label's reach in
 *  map units is largest) past a jump / reference line name's own box the
 *  line-only build looks for labels whose slots the name must leave free:
 *  wide enough for a shot label (about 20 characters) or a station name or
 *  comment of about a hundred. A longer one anchored further out is missed, and
 *  the name could then still vanish at the band crossing. */
const RESERVE_REACH_PX = 600;

// ─── Phase 5: dim + drag-hide interaction state ──────────────────────────────

/** Anchored / immovable dim set - the SAME shape the geometry controller takes
 *  ({@link CustomDimState}), so SurveyLayer pushes one state to both. */
const EMPTY_DIM: CustomDimState = {
  anchoredLineIds: new Set<number>(),
  immovableStationFeatureIds: new Set<number>(),
  immovableShotFeatureIds: new Set<number>(),
  gasDimStationFeatureIds: new Set<number>(),
  gasDimShotFeatureIds: new Set<number>(),
  planIdleDim: false,
};
/** Drag-exclusion set - the SAME shape the geometry controller takes
 *  ({@link CustomRenderExclusion}); dragged features' labels hide. */
const EMPTY_EXCLUSION: CustomRenderExclusion = {};

/** The single comment picked up during `move_comment` (C3). `type` selects the
 *  comment kind; `id` is the station index (station comment) or shot id (shot
 *  comment) within `lineId` - the exact identity SurveyLayer.setHiddenComment
 *  receives. That one comment's label is collapsed (LABEL_FLAG.COMMENT_HIDE) so
 *  only the cursor-following tag shows during pickup. */
export interface HiddenComment {
  type: 'station' | 'shot';
  lineId: number;
  id: number;
}

/** Resolved station identity for a station-type {@link HiddenComment}, computed
 *  once per build / flags-only refresh so pickup from ANY slot of a junction
 *  (or from an archived loop end) hides the station's single emitted comment. */
interface ResolvedHiddenStation {
  global: number | null;
  stationId: number | undefined;
}

/** The padded viewport rect (anchor-relative mercator) used for the build set,
 *  the UNPADDED viewport rect (anchor-relative mercator) used for the "did the
 *  camera exit coverage?" test, and the world-pixel scale (CSS px per unit
 *  anchor-relative mercator at the current zoom) the reveal pass needs - all
 *  derived from ONE `map.getBounds()` read. `null` when the map cannot supply
 *  bounds / a canvas (unit-test fakes), in which case the build skips viewport
 *  scoping + reveal (whole-survey, every label visible). */
interface ViewportContext {
  viewport: ViewportRel;
  bounds: ViewportRel;
  worldPixelScale: number;
}

export interface LabelSyncParams {
  surveyData: SurveyData;
  gpsOrigin: GpsOrigin | null;
  themeColors: MapThemeColors;
  showDepthGradient: boolean;
  depthRange: { min: number; max: number };
  /** The user's depth palette + Levels range; null / absent = the theme ramp. */
  depthScale?: ColorScaleInput | null | undefined;
  precision?: DecimalPrecision | undefined;
  /** move_comment tool active → comment labels use the FNV-1a palette tint
   *  (`commentColorForKey`), mirroring the stock `commentTextColor()` (#52). */
  commentTint?: boolean | undefined;
  /** The Errors labels' input; null / absent while the Errors labels are off. */
  errors?: ErrorLabelInput | null | undefined;
  /** Lines hidden by hidden Sections: omitted from descriptors
   *  and declutter, and off-screen visibility toggles skip label rebuilds. */
  hiddenLineIds?: ReadonlySet<number> | undefined;
  /** Precomputed geometry products from `SurveyCustomController` when built
   *  for the same `(surveyData, gpsOrigin)`. */
  precomputed?: CachedCustomGeometry | null | undefined;
}

function samePrecision(a: DecimalPrecision | undefined, b: DecimalPrecision | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.azimuth === b.azimuth && a.length === b.length && a.depth === b.depth && a.inclination === b.inclination;
}

function sameNonVisibilityLabelInputs(a: LabelSyncParams, b: LabelSyncParams): boolean {
  return (
    a.surveyData === b.surveyData &&
    sameGpsOrigin(a.gpsOrigin, b.gpsOrigin) &&
    a.themeColors === b.themeColors &&
    a.showDepthGradient === b.showDepthGradient &&
    a.depthRange.min === b.depthRange.min &&
    a.depthRange.max === b.depthRange.max &&
    sameColorScaleInput(a.depthScale, b.depthScale) &&
    samePrecision(a.precision, b.precision) &&
    (a.commentTint === true) === (b.commentTint === true) &&
    a.errors === b.errors
  );
}

export interface SurveyLabelControllerOptions {
  /** Defer the fail-safe restore off the render stack (tests inject inline). */
  scheduleRestore?: (fn: () => void) => void;
  /** Coalesce + defer a camera-settle viewport rebuild off the render stack
   *  (tests inject inline to run it synchronously). */
  scheduleRebuild?: (fn: () => void) => void;
  /** Fresh-geometry resync backing the runtime hook (SurveyLayer reads the store).
   *  Absent (unit tests): replay the cached snapshot. */
  resync?: () => void;
  /** Inject a ready atlas (tests / deterministic fake rasterizer), skipping the
   *  async font load so a build is synchronous from the first sync. */
  atlas?: GlyphAtlas;
  /** Font loader (default {@link ensureLabelFont}); tests can stub it. */
  ensureFont?: () => Promise<boolean>;
  /** Rasterizer factory (default {@link createTinySdfRasterizer}). */
  makeRasterizer?: () => GlyphRasterizer | null;
  /** Viewport-scoped candidate count at/below which a build emits the FULL set
   *  (adaptive emit; default {@link ADAPTIVE_EMIT_MAX}). Tests override it to a
   *  tiny value to force the bounded-slack path on a small fixture. */
  adaptiveEmitMax?: number;
  /** Active-state transition callback (mirrors the geometry controller). Fires
   *  only on a real change so SurveyLayer can drop / re-publish the stock label
   *  VT groups in lockstep with the custom label layer taking over. */
  onActiveChange?: (active: boolean) => void;
  /** Called ONCE on an UNRECOVERABLE GL failure (no WebGL2, program link
   *  failure, or a render-time `gl.getError` self-disable). There is no stock
   *  fallback: the controller removes its dead layer and invokes this so the app
   *  can surface an error state (labels are now absent). Mirrors the geometry
   *  controller's onFatal. */
  onFatal?: (reason: string) => void;
}

export class SurveyLabelController {
  private readonly map: MaplibreMap;
  private readonly layerId: string;
  private layer: SurveyCustomLabelLayer | null = null;
  private active = false;
  /** The glyph atlas - created once the font resolves (or injected in tests). */
  private atlas: GlyphAtlas | null = null;
  private lastData: LabelRenderData | null = null;
  private lastThemeColors: MapThemeColors | null = null;
  /** The most recent sync params, replayed on font-resolve / the runtime hook. */
  private pendingParams: LabelSyncParams | null = null;
  /** Params of the most recent active sync (for visibility-only / off-screen
   *  rebuild short-circuits). */
  private lastSyncedParams: LabelSyncParams | null = null;
  private lastPushedDpr: number | null = null;
  /** Set once `destroy()` runs. The async font-resolve callback (and any other
   *  deferred path) checks this so it never builds a `GlyphAtlas` or re-adds the
   *  layer on a torn-down controller -- previously this was prevented only
   *  incidentally by `pendingParams === null`. */
  private destroyed = false;

  private hookInstalled = false;
  private selfDisableScheduled = false;
  private readonly scheduleRestore: (fn: () => void) => void;
  private readonly scheduleRebuild: (fn: () => void) => void;
  private readonly resync: (() => void) | undefined;
  /** Active-state transition callback; see {@link SurveyLabelControllerOptions.onActiveChange}. */
  private readonly onActiveChange: ((active: boolean) => void) | undefined;
  /** Unrecoverable-GL-failure callback; see {@link SurveyLabelControllerOptions.onFatal}. */
  private readonly onFatal: ((reason: string) => void) | undefined;
  /** Latched once an unrecoverable GL failure removes the layer: a fatal
   *  controller is dead and every later `sync()` bails (no stock to fall back
   *  to). Mirrors the geometry controller. */
  private fatal = false;
  /** Guards {@link emitFatal} so {@link onFatal} fires at most once. */
  private fatalEmitted = false;

  /** Hysteresis latch for the expensive kinds (§4): true once past LABEL_BUILD_ZOOM,
   *  stays true until below LABEL_DROP_ZOOM. Drives {@link kindsToBuild}. */
  private fullLabelsBuilt = false;
  /** One camera-settle viewport rebuild is queued (coalesces a moveend+zoomend
   *  burst into a single rebuild). */
  private viewportRebuildScheduled = false;
  /** Bound moveend/zoomend handler, kept for `off()` in destroy. */
  private boundCameraSettle: (() => void) | null = null;

  // ── Phase 5 interaction state (mirrors the geometry controller) ──
  /** Anchored / immovable dim set (setDimming); applied to every build + the
   *  cheap flags-only refresh; survives re-enable. */
  private dimState: CustomDimState = EMPTY_DIM;
  /** Drag-exclusion set (setDragHide); dragged features' labels hide. */
  private hideState: CustomRenderExclusion = EMPTY_EXCLUSION;
  /** The single comment picked up during move_comment (setHiddenComment); its
   *  label collapses via LABEL_FLAG.COMMENT_HIDE. Flags-only, like the drag set. (C3) */
  private hiddenComment: HiddenComment | null = null;
  /** A comment tool (comment / move_comment) is active (setCommentOverlapExempt):
   *  the two comment kinds become overlap-exempt in the reveal pass so every
   *  comment stays visible / selectable. Drives the reveal-only re-upload. (C1) */
  private commentOverlapExempt = false;
  /** Cached build products backing the flags-only refresh + reveal rerun: the
   *  EMITTED (post-slack-filter) descriptor set + its shaped labels / em extents,
   *  the reveal-pass inputs (build zoom + world-pixel scale), and the last reveal
   *  zooms. Rewritten on every {@link build}. */
  private lastDescriptors: LabelDescriptor[] | null = null;
  /** The reveal zooms of {@link lastDescriptors} (build or rerun), for the e2e
   *  label snapshot. */
  private lastReveal: Float32Array | null = null;
  private lastShaped: ShapedLabel[] | null = null;
  private lastExtents: (ExtentEm | null)[] | null = null;
  private lastBuildZoom: number | undefined = undefined;
  private lastWorldPixelScale: number | undefined = undefined;
  /** Emit-horizon slack the last build used (adaptive to the ceiling, or the
   *  bounded EMIT_SLACK). Reused by the reveal-only rerun so a toggle re-clamps to
   *  the same horizon the build emitted to. */
  private lastEmitSlack = EMIT_SLACK;
  /** Whether the last build was BOUNDED (candidate set too large to emit in
   *  full). Only a bounded build can run out of emitted slack on a zoom-in, so
   *  the zoom-in slack rebuild ({@link needsRebuild} clause 2) is gated on this -
   *  an adaptive (emit-all) build never schedules a pointless zoom-in rebuild.
   *  Defaults true (defensive before the first build). */
  private lastEmitBounded = true;
  /** The padded viewport rect (anchor-relative mercator) the last build scoped to
   *  + the anchor it was relative to, for the camera-exit rebuild test. */
  private builtViewport: ViewportRel | null = null;
  private lastAnchorX = 0;
  private lastAnchorY = 0;
  /** Whether the last build materialized the expensive kinds (hysteresis latch
   *  snapshot), so a settle can detect a band crossing that changes the set. */
  private lastBuiltWantFull = false;
  /** The labels the last line-only build reserved ({@link reserveNearVirtualNames}),
   *  replayed by the reveal-only rerun. */
  private lastReserved: RevealReservation | undefined;
  /** Shape cache shared across builds: a camera-driven re-scope re-projects +
   *  re-collides, never re-shapes unchanged (kind, text) labels. */
  private readonly shapeCache = new ShapeCache();

  /** Per-kind desired visibility (the setShow* toggles + comment-tool override),
   *  indexed by {@link LabelKind}. Held so a re-enable / stock restore reproduces
   *  it; drives `u_kind_visible` while active and each stock layer's restored
   *  visibility while inactive. Defaults mirror the stock layers' initial
   *  `visibility`: line names visible, everything else hidden. */
  private kindVisible: boolean[] = [false, false, true, false, false, false, false];
  /** What station labels say (IDs or names). Their visibility is
   *  `kindVisible[STATION_LABEL]`; this is the text a build bakes in. */
  private stationLabelText: StationLabelText = 'id';
  /** setShowReferenceShots state (false → collapse reference / all-reference). */
  private referenceShotsVisible = true;
  /** #27: jumps toggle separately. A shot's label carries its own kind's bit and
   *  hides with that kind; a station / line label hides once every kind
   *  touching it is hidden (the `ALL_JUMP` / `ALL_REFERENCE` pair), the same rule
   *  the circle shader uses. A label therefore never disappears while its own
   *  shot is still drawn. */
  private jumpShotsVisible = true;
  /** Adaptive-emit candidate threshold (see the option). */
  private readonly adaptiveEmitMax: number;

  constructor(map: MaplibreMap, layerId = 'survey-custom-labels', opts: SurveyLabelControllerOptions = {}) {
    this.map = map;
    this.layerId = layerId;
    this.scheduleRestore = opts.scheduleRestore ?? defaultScheduleRestore;
    this.scheduleRebuild = opts.scheduleRebuild ?? defaultScheduleRestore;
    this.resync = opts.resync;
    this.onActiveChange = opts.onActiveChange;
    this.onFatal = opts.onFatal;
    this.adaptiveEmitMax = opts.adaptiveEmitMax ?? ADAPTIVE_EMIT_MAX;
    this.installHook();
    // Camera-settle viewport rebuild (§4): re-scope + re-collide once the camera
    // stops. Coalesced, never per frame, never mid-animation. Both events route
    // here (a zoom fires moveend too - coalescing collapses the pair). Guarded
    // for unit-test fakes without an event emitter.
    this.boundCameraSettle = () => this.onCameraSettle();
    this.map.on?.('moveend', this.boundCameraSettle);
    this.map.on?.('zoomend', this.boundCameraSettle);
    if (opts.atlas) {
      this.atlas = opts.atlas;
    } else {
      const ensure = opts.ensureFont ?? ensureLabelFont;
      const makeRast = opts.makeRasterizer ?? createTinySdfRasterizer;
      void ensure().then((ready) => {
        if (this.destroyed) return; // torn down while the font was resolving.
        const rasterizer = ready && canRasterize() ? makeRast() : null;
        if (!rasterizer) {
          // Font asset failed, or a WebView without FontFace / canvas. There is no
          // stock label fallback anymore, so no labels can be drawn this session.
          // Building an INERT atlas would enable the layer while drawing ZERO
          // glyphs, so leave `this.atlas` null (sync() stays a no-op), latch fatal
          // so a later sync() bails, and SURFACE the failure - otherwise every
          // line / station / shot / comment label silently disappears.
          console.warn('[customRender] label font unavailable; labels disabled this session');
          this.fatal = true;
          this.emitFatal('label-font-unavailable');
          return;
        }
        this.atlas = new GlyphAtlas({ rasterizer });
        // A sync that arrived before the font resolved builds now (design §7).
        if (this.pendingParams) this.sync(this.pendingParams);
      });
    }
  }

  /** True while the custom label layer is drawing (stock text layers hidden).
   *  SurveyLayer reads this to route the setShow* toggles to the custom uniforms
   *  vs the stock layers' visibility. */
  isActive(): boolean {
    return this.active;
  }

  /** Build/refresh the label layer, all five kinds (the sole label path - no
   *  gate). */
  sync(params: LabelSyncParams): void {
    // A destroyed (unmounted) or fatal (dead GL) controller never rebuilds.
    if (this.destroyed || this.fatal) return;
    const prev = this.lastSyncedParams;
    this.pendingParams = params;
    if (!this.atlas) return; // font not resolved yet - build on resolve.

    // Visibility-only / no-op fast path: when only `hiddenLineIds` could have
    // changed on an already-active layer and the built viewport still covers
    // the camera, skip the rebuild if nothing changed OR if no changed line
    // (nor affected closure) touches the built padded viewport. `pendingParams`
    // is updated above so a later camera settle rebuilds against the new
    // hidden set, and live DPR changes still refresh the style uniform.
    if (
      this.active &&
      prev &&
      sameNonVisibilityLabelInputs(prev, params) &&
      !(this.builtViewport !== null && this.needsRebuild())
    ) {
      const prevHidden = prev.hiddenLineIds ?? EMPTY_HIDDEN_LINES;
      const nextHidden = params.hiddenLineIds ?? EMPTY_HIDDEN_LINES;
      const changed = diffHiddenLineIds(prevHidden, nextHidden);
      if (changed.length === 0) {
        this.lastSyncedParams = params;
        this.refreshStyleIfDprChanged();
        return;
      }
      if (this.builtViewport !== null) {
        const changedSet = new Set(changed);
        const touchedEmitted =
          this.lastDescriptors?.some(
            (d) =>
              (d.lineId !== undefined && changedSet.has(d.lineId)) ||
              (d.pairLineId !== undefined && changedSet.has(d.pairLineId)),
          ) ?? false;
        const pre =
          params.precomputed &&
          params.precomputed.anchorX === this.lastAnchorX &&
          params.precomputed.anchorY === this.lastAnchorY
            ? params.precomputed
            : null;
        if (
          !touchedEmitted &&
          !changedLinesIntersectViewport(
            changed,
            this.builtViewport,
            pre?.stationRel ?? null,
            pre?.lookup ?? null,
            params.errors?.closures,
            pre?.lineBounds ?? null,
            pre?.lineIdxById ?? null,
          )
        ) {
          this.lastSyncedParams = params;
          this.refreshStyleIfDprChanged();
          return;
        }
      }
    }

    this.lastSyncedParams = params;
    const data = this.build(params);
    if (!this.active) this.enable(data);
    else {
      this.layer?.update(data);
      this.pushStyle();
    }
  }

  /** Mirror the setShow* toggles (station labels: setStationLabelMode below):
   *  drive the kind's uniform when active (stock stays suppressed); store the
   *  desired state either way so a later enable / stock restore reproduces it. */
  setShotLabelsVisible(visible: boolean): void {
    this.setKindVisible(LABEL_KIND.SHOT_LABEL, visible);
  }
  /**
   * Station labels off, as IDs, or as names (the Display menu's exclusive
   * Station IDs / Station names pair). Showing or hiding the current text is
   * the usual uniform flip; changing the text rebuilds, because the text is
   * baked into the glyph quads (and names mode builds no label for an unnamed
   * station, so the declutter candidate set changes too). Hiding keeps the
   * current text, so turning the same labels back on needs no rebuild.
   */
  setStationLabelMode(mode: StationLabelText | 'off'): void {
    if (mode === 'off' || mode === this.stationLabelText) {
      this.setKindVisible(LABEL_KIND.STATION_LABEL, mode !== 'off');
      return;
    }
    this.stationLabelText = mode;
    this.kindVisible[LABEL_KIND.STATION_LABEL] = true;
    if (this.active) {
      this.rebuildViewport();
      this.pushStyle();
    }
  }
  setLineNamesVisible(visible: boolean): void {
    this.setKindVisible(LABEL_KIND.LINE_NAME, visible);
  }
  setStationCommentsVisible(visible: boolean): void {
    this.setKindVisible(LABEL_KIND.STATION_COMMENT, visible);
  }
  setShotCommentsVisible(visible: boolean): void {
    this.setKindVisible(LABEL_KIND.SHOT_COMMENT, visible);
  }
  /** The Errors labels: shot labels follow the Shots toggle, closure labels the
   *  Stations toggle (the closure lines hide with the stations). */
  setErrorLabelsVisible(shots: boolean, closures: boolean): void {
    this.kindVisible[LABEL_KIND.SHOT_ERROR] = shots;
    this.setKindVisible(LABEL_KIND.CLOSURE_ERROR, closures);
  }

  private setKindVisible(kind: LabelKind, visible: boolean): void {
    this.kindVisible[kind] = visible;
    // The toggle itself is a pure uniform flip (the shader shows/hides the kind
    // with no rebuild). It also changes the collision CANDIDATE set, so re-run
    // the reveal pass + re-upload the reveal buffer - a toggled-off kind stops
    // occupying declutter space and a toggled-on kind is decluttered against
    // immediately. rerunReveal no-ops without a world-pixel scale (unit-test
    // fakes / below-gate), leaving the pure-uniform flip.
    if (this.active) {
      this.pushStyle();
      // A line-only build reserves the expensive kinds that are shown, so
      // toggling one changes what it reserves: rebuild (cheap at that zoom).
      if (this.builtLineOnly() && EXPENSIVE_KINDS.includes(kind)) {
        this.rebuildViewport();
      } else {
        this.rerunReveal();
      }
    }
  }

  /** Whether the last build was the line-only one below the label band. */
  private builtLineOnly(): boolean {
    return !this.lastBuiltWantFull && this.lastBuildZoom !== undefined && this.lastBuildZoom >= LINE_NAME_MIN_ZOOM;
  }

  /**
   * The labels a line-only build reserves (`labelReveal`'s `reserved`): those
   * of the shown expensive kinds whose anchor lies near a jump / reference
   * line name, shaped. A full build would draw them, and a real-line label
   * there outranks the name - so leaving their slots free now keeps the name
   * from showing below the band only to vanish when they are built. Undefined
   * when there is nothing to reserve (no such name, or no expensive kind shown -
   * the defaults), so the common build pays nothing.
   */
  private reserveNearVirtualNames(
    params: LabelSyncParams,
    anchorX: number,
    anchorY: number,
    ctx: LabelBuildContext,
    names: readonly LabelDescriptor[],
    nameExtents: readonly (ExtentEm | null)[],
    worldPixelScale: number,
    zoom: number,
  ): RevealReservation | undefined {
    const shown = EXPENSIVE_KINDS.filter((k) => this.kindVisible[k]);
    if (shown.length === 0) return undefined;
    const reserveZoom = Math.min(...shown.map((k) => LABEL_KIND_STYLE[k].minzoom));
    const wps = worldPixelScale * 2 ** (reserveZoom - zoom);
    const nameStyle = LABEL_KIND_STYLE[LABEL_KIND.LINE_NAME];
    const namePx = interpolateStops(reserveZoom, nameStyle.size);
    const rects: ViewportRel[] = [];
    for (let i = 0; i < names.length; i++) {
      const d = names[i]!;
      const e = nameExtents[i];
      if (d.kind !== LABEL_KIND.LINE_NAME || !e || labelVirtualRank(d) === VIRTUAL_RANK_REAL) continue;
      const own = Math.max(Math.abs(e.minX), Math.abs(e.maxX), Math.abs(e.minY), Math.abs(e.maxY)) * namePx;
      const half = (own + nameStyle.haloWidth + RESERVE_REACH_PX) / wps;
      rects.push({ minX: d.anchorX - half, maxX: d.anchorX + half, minY: d.anchorY - half, maxY: d.anchorY + half });
    }
    if (rects.length === 0) return undefined;
    const near = buildLabelDescriptors(params.surveyData, params.gpsOrigin, anchorX, anchorY, ctx, new Set(shown), rects);
    return { descriptors: near, extents: shapeDescriptors(near, this.atlas!, this.shapeCache).map(shapedExtent) };
  }

  /** Per-kind label hiding (#27). A label is dropped with the geometry of ITS
   *  OWN kind - a single both-off rule left one kind's shot-data and comment
   *  labels floating over the other kind's collapsed lines. The both-off case
   *  still applies to ALL_REFERENCE station/line labels, and that rule lives
   *  in the reveal pass + shader where the flag is read. */
  private hideReferenceLabels(): boolean {
    return !this.referenceShotsVisible;
  }

  private hideJumpLabels(): boolean {
    return !this.jumpShotsVisible;
  }

  /** Mirror setShowJumps (label half), #27. */
  setJumpShotsVisible(visible: boolean): void {
    this.jumpShotsVisible = visible;
    if (this.active) {
      this.pushStyle();
      this.rerunReveal();
    }
  }

  /** Mirror setShowReferenceShots (label half): flip the shader uniform, then
   *  re-declutter (reference-hide changes the collision candidate set). */
  setReferenceShotsVisible(visible: boolean): void {
    this.referenceShotsVisible = visible;
    if (this.active) {
      this.pushStyle();
      this.rerunReveal();
    }
  }

  /** Build the current NON-zoom style inputs (DPR, per-kind toggle, halo colors,
   *  reference-hide) the layer folds with live zoom each frame. */
  private computeStyle(): LabelStyleInputs {
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const haloColors = this.lastThemeColors ? resolveHaloColors(this.lastThemeColors) : [];
    return {
      dpr,
      kindEnabled: this.kindVisible.slice(),
      haloColors,
      hideReference: this.hideReferenceLabels(),
      hideJump: this.hideJumpLabels(),
    };
  }

  /** Clear the zoom-hysteresis latch and force the next `sync()` to rebuild
   *  from a clean slate at the current camera (e.g. after programmatic fit). */
  resetZoomHysteresis(): void {
    this.fullLabelsBuilt = false;
    this.lastSyncedParams = null;
  }

  private pushStyle(): void {
    const style = this.computeStyle();
    this.lastPushedDpr = style.dpr;
    this.layer?.setStyleInputs(style);
    if (this.active) this.map.triggerRepaint();
  }

  private refreshStyleIfDprChanged(): void {
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    if (dpr !== this.lastPushedDpr) this.pushStyle();
  }

  /**
   * Build the GPU-ready label buffers from SoA, VIEWPORT-SCOPED with the REVEAL
   * ZOOM baked in. Below the expensive-kinds zoom band only line names build;
   * below their minzoom nothing does. Labels are shaped (through the shape cache),
   * their reveal zooms computed once (`labelReveal.ts`), then EMITTED up to
   * `buildZoom + EMIT_SLACK` so a modest zoom-in needs no rebuild. In a unit-test
   * fake with no `getZoom` the zoom gate + viewport + reveal are all skipped
   * (whole-survey, all kinds, every label visible from any zoom).
   */
  private build(params: LabelSyncParams): LabelRenderData {
    const t0 = performance.now();
    const { surveyData, gpsOrigin } = params;
    this.lastThemeColors = params.themeColors;
    const [anchorX, anchorY] = params.precomputed
      ? [params.precomputed.anchorX, params.precomputed.anchorY]
      : computeMercatorAnchor(surveyData, gpsOrigin);
    const colorCtx = labelColorContextFrom(
      params.showDepthGradient,
      params.depthRange,
      params.themeColors,
      params.depthScale ?? null,
    );
    // Comment palette tint (#52): only while move_comment is active; else comments
    // use the flat labelColor (the tessellator's fallback). Same key + palette as
    // colorResolvers.ts / features.ts, so the label tint matches the geometry tint.
    const commentColor = params.commentTint
      ? (ownerKey: string): Rgba8 => packCssColor(commentColorForKey(ownerKey))
      : undefined;

    const zoom = this.map.getZoom?.();
    const hasData = surveyData.stationCount > 0;
    const kinds = zoom === undefined ? undefined : this.kindsToBuild(zoom, hasData);
    const vpCtx = zoom === undefined ? null : this.computeViewportContext(anchorX, anchorY);

    const tDesc0 = performance.now();
    // One context for the build and its reservations, so both say the same
    // station text (IDs or names) and size their boxes alike.
    const buildCtx: LabelBuildContext = {
      colorCtx, precision: params.precision, commentColor, stationLabelText: this.stationLabelText,
      errors: params.errors, themeColors: params.themeColors,
      hiddenLines: params.hiddenLineIds,
      precomputed: params.precomputed,
    };
    let descriptors = buildLabelDescriptors(surveyData, gpsOrigin, anchorX, anchorY, buildCtx, kinds, vpCtx?.viewport);
    const tShape0 = performance.now();
    this.shapeCache.fit(descriptors.length);
    let shaped = shapeDescriptors(descriptors, this.atlas!, this.shapeCache);
    let extents = shaped.map(shapedExtent);
    // Line-only build: the labels a full build would draw around a jump /
    // reference line's name, so the name never shows here only to vanish at
    // the band crossing (real-line labels outrank it there).
    const reserved =
      kinds === LINE_ONLY_KINDS && vpCtx !== null && zoom !== undefined
        ? this.reserveNearVirtualNames(params, anchorX, anchorY, buildCtx, descriptors, extents, vpCtx.worldPixelScale, zoom)
        : undefined;

    // Reveal pass: fold declutter + decimation into one per-label reveal zoom,
    // then keep only labels within the emit horizon (buildZoom + slack). Only
    // runs when the map can supply bounds (a fake without bounds keeps every
    // label at reveal 0 = always visible). Retained (aligned with the EMITTED
    // subset) so the cheap reveal-only rerun on toggle stays index-consistent.
    const tReveal0 = performance.now();
    let reveal: Float32Array;
    // Adaptive emit: a small viewport-scoped set is emitted IN FULL (ladder to
    // the app max zoom) so a zoom-in never needs a rebuild; a large set keeps the
    // bounded slack horizon to cap the emitted vertex count. `descriptors.length`
    // is the viewport-scoped candidate count (pre reveal-filter) - the upper
    // bound on emitted labels, so thresholding it directly bounds the vertices.
    let emitBounded = false;
    let emitSlack = EMIT_SLACK;
    if (vpCtx !== null && zoom !== undefined) {
      emitBounded = descriptors.length > this.adaptiveEmitMax;
      emitSlack = emitSlackFor(descriptors.length, zoom, this.adaptiveEmitMax);
      const full = computeRevealZooms(descriptors, extents, {
        buildZoom: zoom,
        worldPixelScale: vpCtx.worldPixelScale,
        kindVisible: this.kindVisible,
        hideReference: this.hideReferenceLabels(),
      hideJump: this.hideJumpLabels(),
        commentOverlapExempt: this.commentOverlapExempt,
        slack: emitSlack,
        reserved,
      });
      // Emit only labels that clear within the horizon (finite reveal) - except
      // in a line-only build that reserves slots: there a name hidden now may
      // still hold a slot (labelReveal's held-back rule), so keep every name,
      // hidden ones at an unreachable reveal, and the reveal-only rerun replays
      // it. Line names are few, so this costs nothing. A label a shown line
      // name beats is kept the same way (hidden), so turning line names off
      // brings it back on the reveal-only rerun, with no rebuild (RS-FX8, N1).
      const underNames = this.kindVisible[LABEL_KIND.LINE_NAME]
        ? shadowedByKind(descriptors, extents, full, LABEL_KIND.LINE_NAME, zoom, vpCtx.worldPixelScale)
        : null;
      const keptDesc: LabelDescriptor[] = [];
      const keptShaped: ShapedLabel[] = [];
      const keptExtents: (ExtentEm | null)[] = [];
      const keptReveal: number[] = [];
      for (let i = 0; i < descriptors.length; i++) {
        const never = full[i]! === REVEAL_NEVER;
        if (never && reserved === undefined && underNames?.has(i) !== true) continue;
        keptDesc.push(descriptors[i]!);
        keptShaped.push(shaped[i]!);
        keptExtents.push(extents[i]!);
        keptReveal.push(never ? REVEAL_UNREACHABLE : full[i]!);
      }
      descriptors = keptDesc;
      shaped = keptShaped;
      extents = keptExtents;
      reveal = Float32Array.from(keptReveal);
    } else {
      reveal = new Float32Array(descriptors.length); // all 0 → visible from any zoom
    }
    const tReveal1 = performance.now();

    // Retain build products for the cheap flag paths + reveal rerun, and the
    // viewport coverage the settle-rebuild test compares against.
    this.lastDescriptors = descriptors;
    this.lastReveal = reveal;
    this.lastShaped = shaped;
    this.lastExtents = extents;
    this.lastBuildZoom = zoom;
    this.lastWorldPixelScale = vpCtx?.worldPixelScale;
    this.lastEmitSlack = emitSlack;
    this.lastEmitBounded = emitBounded;
    this.builtViewport = vpCtx?.viewport ?? null;
    this.lastAnchorX = anchorX;
    this.lastAnchorY = anchorY;
    this.lastBuiltWantFull = this.fullLabelsBuilt;
    this.lastReserved = reserved;

    const hiddenStation = this.resolveHiddenStation(surveyData);
    const buffers = buildLabelBuffersFromShaped(
      descriptors, shaped,
      (i) => this.labelFlagByte(descriptors[i]!, hiddenStation, surveyData),
      (i) => reveal[i]!,
    );
    debugLog('[customRender] label build', {
      ms: +(performance.now() - t0).toFixed(1),
      descMs: +(tShape0 - tDesc0).toFixed(1),
      shapeMs: +(tReveal0 - tShape0).toFixed(1),
      revealMs: +(tReveal1 - tReveal0).toFixed(1),
      zoom: zoom === undefined ? null : +zoom.toFixed(2),
      emit: emitBounded ? `bounded+${emitSlack}` : `all->${(zoom ?? 0) + emitSlack}`,
      labels: descriptors.length,
      glyphs: buffers.glyphCount,
      shapeCache: this.shapeCache.size,
      mb: +(buffers.byteLength / 1048576).toFixed(2),
    });
    this.lastData = { anchorX, anchorY, buffers, atlas: this.atlas! };
    return this.lastData;
  }

  /** Resolve the picked-up station comment's global index + shown Station ID
   *  once per build / flag refresh so `commentHideBitFor` stays O(1). */
  private resolveHiddenStation(surveyData: SurveyData | null | undefined): ResolvedHiddenStation | null {
    const hidden = this.hiddenComment;
    if (hidden === null || hidden.type !== 'station') return null;
    if (!surveyData) return { global: null, stationId: undefined };
    const global = findStationGlobalIndex(surveyData, hidden.lineId, hidden.id);
    const stationId = global !== null ? shownStationIdAt(surveyData, global) : undefined;
    return { global, stationId };
  }

  /**
   * The full per-label flag byte = STATIC bits (FIRST_IN_LINE / REFERENCE /
   * ALL_REFERENCE, from the descriptor) OR the dynamic interaction bits: DIM
   * (anchored / immovable) and DRAG_HIDE (a move tool is dragging its feature).
   * Decluttering is NOT a flag anymore - it lives in the per-label reveal zoom -
   * so a flags-only refresh (dim / drag) never disturbs the declutter and vice
   * versa. One place both the build emit and the flags-only refresh compute the
   * byte, so they never diverge.
   */
  private labelFlagByte(
    desc: LabelDescriptor,
    hiddenStation: ResolvedHiddenStation | null,
    surveyData: SurveyData | null | undefined,
  ): number {
    let f = desc.flags;
    if (this.dimBitFor(desc)) f |= LABEL_FLAG.DIM;
    if (this.dragBitFor(desc, surveyData)) f |= LABEL_FLAG.DRAG_HIDE;
    if (this.commentHideBitFor(desc, hiddenStation)) f |= LABEL_FLAG.COMMENT_HIDE;
    return f;
  }

  /**
   * Whether a label is the ONE comment picked up during move_comment
   * (setHiddenComment). Shot comments match by `lineId` + `shotId`. Station
   * comments are shared across every slot of a junction (and shown through any
   * archived loop end), so a station pickup matches the direct slot, any
   * member in `desc.stationGroup`, or the resolved shown `StationId` (which
   * also covers hidden-section representative handoffs and loop-end pickups).
   * Only comment kinds can match, so a station/shot LABEL sharing the anchor
   * never hides. (C3)
   */
  private commentHideBitFor(
    desc: LabelDescriptor,
    hiddenStation: ResolvedHiddenStation | null,
  ): boolean {
    const hidden = this.hiddenComment;
    if (hidden === null) return false;
    if (hidden.type === 'shot') {
      return (
        desc.kind === LABEL_KIND.SHOT_COMMENT &&
        desc.lineId === hidden.lineId &&
        desc.shotId === hidden.id
      );
    }
    if (desc.kind !== LABEL_KIND.STATION_COMMENT) return false;
    if (desc.lineId === hidden.lineId && desc.stationIndex === hidden.id) return true;
    if (
      hiddenStation !== null &&
      hiddenStation.global !== null &&
      desc.stationGroup !== undefined &&
      desc.stationGroup.includes(hiddenStation.global)
    ) {
      return true;
    }
    if (
      hiddenStation !== null &&
      hiddenStation.stationId !== undefined &&
      desc.stationId !== undefined &&
      desc.stationId === hiddenStation.stationId
    ) {
      return true;
    }
    return false;
  }

  /**
   * Whether a label dims (0.25), keyed on the SAME state the stock label paint
   * expressions use (updateLabelAnchoredOpacity / updateImmovableLabelOpacity):
   *  - plan-idle tint (#395 revision): EVERY label dims, no exceptions - it
   *    mirrors the geometry side's "every feature dims" (controller.ts
   *    `dimForStation`/`dimForShot`), so labels don't stay full-bright while the
   *    whole survey underneath them tints.
   *  - shot label:    anchored(line) OR immovable-shot(line·STRIDE+shotId)
   *                   OR gas-dim-shot(line·STRIDE+shotId) (#395)
   *  - station label: anchored(line) OR immovable-station(line·STRIDE+idx)
   *                   OR gas-dim-station(line·STRIDE+idx) (#395)
   *  - line name:  anchored(line) only (never immovable- or gas-dimmed)
   *  - comments:      never (stock never dims comment layers), except under the
   *                   plan-idle tint above.
   *
   *  Labels only ever dim/don't (this bit feeds {@link LABEL_FLAG}.DIM, a single
   *  flag) - unlike the geometry's graded `a_dim` level, there is no lighter
   *  "gas-dim" look for labels.
   */
  private dimBitFor(desc: LabelDescriptor): boolean {
    const {
      anchoredLineIds, immovableStationFeatureIds, immovableShotFeatureIds,
      gasDimStationFeatureIds, gasDimShotFeatureIds, planIdleDim,
    } = this.dimState;
    if (planIdleDim) return true;
    const sid = desc.lineId;
    if (sid === undefined) return false;
    const anchored = anchoredLineIds.has(sid);
    switch (desc.kind) {
      case LABEL_KIND.CLOSURE_ERROR:
        // Like the closure line: dim only once both ends' lines are anchored.
        return anchored && desc.pairLineId !== undefined && anchoredLineIds.has(desc.pairLineId);
      case LABEL_KIND.SHOT_LABEL:
      case LABEL_KIND.SHOT_ERROR:
        return (
          anchored ||
          (desc.shotId !== undefined &&
            ((immovableShotFeatureIds.size > 0 &&
              immovableShotFeatureIds.has(sid * FEATURE_ID_STRIDE + desc.shotId)) ||
              (gasDimShotFeatureIds.size > 0 &&
                gasDimShotFeatureIds.has(sid * FEATURE_ID_STRIDE + desc.shotId))))
        );
      case LABEL_KIND.STATION_LABEL:
        return (
          anchored ||
          (desc.stationIndex !== undefined &&
            ((immovableStationFeatureIds.size > 0 &&
              immovableStationFeatureIds.has(sid * FEATURE_ID_STRIDE + desc.stationIndex)) ||
              (gasDimStationFeatureIds.size > 0 &&
                gasDimStationFeatureIds.has(sid * FEATURE_ID_STRIDE + desc.stationIndex))))
        );
      case LABEL_KIND.LINE_NAME:
        return anchored;
      default:
        return false; // comments: stock leaves them at full opacity
    }
  }

  /**
   * Whether a label is drag-hidden, keyed on the SAME drag exclusion the geometry
   * controller + the stock drag filters use (excludedStationGlobals /
   * excludedShotGlobals / whole-line drag): station-owned labels + comments
   * follow the station set, shot-owned follow the shot set, and either follows a
   * whole-line exclusion.
   *
   * LINE NAMES now drag-hide too, for every AFFECTED line - a DELIBERATE
   * break from stock parity (stock left `survey-labels` out of the drag
   * hide-layers, so a line name stayed pinned at the OLD anchor while the
   * geometry moved, reading as stuck). A whole-line (segment) drag hides the
   * name via `lineIds`; a partial station / shot drag hides it via the
   * `affectedLineIds` set SurveyLayer threads in (the moved globals mapped
   * back to their lines). The name reappears at the new anchor on the
   * synchronous commit / cancel rebuild.
   */
  private dragBitFor(desc: LabelDescriptor, surveyData: SurveyData | null | undefined): boolean {
    const { lineIds, stationGlobalIndices, shotGlobalIndices, affectedLineIds } = this.hideState;
    const sid = desc.lineId;
    if (sid === undefined) return false;
    // Whole-line (segment) drag: the entire line translates, so every label
    // of the line hides - line name included.
    if (lineIds?.has(sid) === true) return true;
    switch (desc.kind) {
      case LABEL_KIND.STATION_LABEL:
      case LABEL_KIND.STATION_COMMENT:
        // A merge group draws one label / one comment: it hides when any member
        // (or any member's line during a whole-line drag) is dragged.
        if (desc.stationGroup !== undefined) {
          if (stationGlobalIndices && desc.stationGroup.some((g) => stationGlobalIndices.has(g))) {
            return true;
          }
          if (
            lineIds &&
            surveyData &&
            desc.stationGroup.some((g) => lineIds.has(surveyData.stationLineIds[g]!))
          ) {
            return true;
          }
        }
        return desc.stationGlobal !== undefined && stationGlobalIndices?.has(desc.stationGlobal) === true;
      case LABEL_KIND.SHOT_LABEL:
      case LABEL_KIND.SHOT_COMMENT:
      case LABEL_KIND.SHOT_ERROR:
        return desc.shotGlobal !== undefined && shotGlobalIndices?.has(desc.shotGlobal) === true;
      case LABEL_KIND.CLOSURE_ERROR:
        // Either end moving moves the closure: hide it until the commit rebuild.
        return (
          (desc.pairLineId !== undefined &&
            (lineIds?.has(desc.pairLineId) === true || affectedLineIds?.has(desc.pairLineId) === true)) ||
          affectedLineIds?.has(sid) === true ||
          (desc.stationGlobal !== undefined && stationGlobalIndices?.has(desc.stationGlobal) === true) ||
          (desc.pairStationGlobal !== undefined && stationGlobalIndices?.has(desc.pairStationGlobal) === true)
        );
      case LABEL_KIND.LINE_NAME:
        // Partial station / shot drag: hide the name of every affected line.
        return affectedLineIds?.has(sid) === true;
      default:
        return false;
    }
  }

  /**
   * Re-stamp ONLY the per-vertex flags buffer from the retained build products +
   * the current dim / drag / collision state, and re-upload it (no reshape /
   * reproject / recolor). The cheap path behind setDimming / setDragHide /
   * collision rerun. No-op until a build has run (state is still stored, so the
   * next build reproduces it).
   */
  private refreshFlags(): void {
    if (!this.active || !this.layer || !this.lastDescriptors || !this.lastShaped) return;
    const descriptors = this.lastDescriptors;
    const surveyData = this.pendingParams?.surveyData;
    const hiddenStation = this.resolveHiddenStation(surveyData);
    const flags = buildLabelFlags(this.lastShaped, (i) =>
      this.labelFlagByte(descriptors[i]!, hiddenStation, surveyData),
    );
    this.layer.updateFlags(flags);
    this.map.triggerRepaint?.();
  }

  /**
   * Re-run the reveal pass over the retained (emitted) viewport set with the
   * CURRENT candidate inputs (kind toggles, reference-hide) and re-upload just
   * the reveal-zoom buffer - no reshape / reproject / recolor / rebuild. Used
   * when a toggle changes the collision candidate set so the declutter updates
   * off the render loop (a toggled-off kind frees space; a toggled-on kind is
   * decluttered against immediately). No-op without a world-pixel scale
   * (unit-test fakes / below-gate builds) - the toggle stays a pure uniform flip
   * there. Note: labels that were NOT emitted (reveal past the horizon at build
   * time) can only reappear at the next settle / edit rebuild - an accepted deep
   * approximation, since freed space beyond the emit slack is rare and a camera
   * nudge rebuilds.
   */
  private rerunReveal(): void {
    if (
      !this.active ||
      !this.layer ||
      !this.lastDescriptors ||
      !this.lastExtents ||
      !this.lastShaped ||
      this.lastWorldPixelScale === undefined ||
      this.lastBuildZoom === undefined
    ) {
      return;
    }
    const reveal = computeRevealZooms(this.lastDescriptors, this.lastExtents, {
      buildZoom: this.lastBuildZoom,
      worldPixelScale: this.lastWorldPixelScale,
      kindVisible: this.kindVisible,
      hideReference: this.hideReferenceLabels(),
      hideJump: this.hideJumpLabels(),
      commentOverlapExempt: this.commentOverlapExempt,
      slack: this.lastEmitSlack,
      reserved: this.lastReserved,
    });
    // The retained set is already the emitted subset; a rerun only lowers /
    // raises finite reveals within it (removing / re-adding competitors). A label
    // that now never clears - it lost its slot to a label toggled back on - stays
    // HIDDEN, as a fresh build would leave it: drawing it at the emit horizon put
    // it on top of the label that beat it (at z22 on an adaptive build), e.g. a
    // jump label over the real-line label it yields to once jumps are re-shown.
    // Finite, so the attribute holds an ordinary float.
    for (let i = 0; i < reveal.length; i++) {
      if (reveal[i]! === REVEAL_NEVER) reveal[i] = REVEAL_UNREACHABLE;
    }
    this.lastReveal = reveal;
    this.layer.updateReveal(buildLabelRevealZooms(this.lastShaped, (i) => reveal[i]!));
    this.map.triggerRepaint?.();
  }

  /** E2E / harness read-out of the emitted labels: kind, text, the zoom from
   *  which each draws, whether its kind is toggled on, whether it is currently
   *  hidden by `move_comment` pickup, and its RGBA8 color. Labels have no
   *  MapLibre features, so this is the only way to assert what is drawn. */
  snapshot(): {
    kind: LabelKind;
    text: string;
    revealZoom: number;
    kindVisible: boolean;
    commentHidden?: boolean;
    color?: readonly [number, number, number, number];
    score?: number;
  }[] {
    const descriptors = this.lastDescriptors ?? [];
    const surveyData = this.pendingParams?.surveyData;
    const hiddenStation = this.resolveHiddenStation(surveyData);
    return descriptors.map((d, i) => ({
      kind: d.kind,
      text: d.text,
      revealZoom: this.lastReveal?.[i] ?? 0,
      kindVisible: this.kindVisible[d.kind] ?? false,
      ...(d.kind === LABEL_KIND.STATION_COMMENT || d.kind === LABEL_KIND.SHOT_COMMENT
        ? {
            commentHidden: this.commentHideBitFor(d, hiddenStation),
            color: d.color,
          }
        : {}),
      ...(d.score !== undefined ? { score: d.score } : {}),
    }));
  }

  /**
   * Update the anchored / immovable dim set (SurveyLayer.syncCustomDimming). Cheap
   * flags-only refresh; state stored regardless so the next build reproduces it.
   * Mirrors the geometry controller's {@link CustomDimState} setDimming.
   */
  setDimming(state: CustomDimState): void {
    this.dimState = state;
    if (this.active) this.refreshFlags();
  }

  /**
   * Point the label layer at (or off, with null) the active drag's hidden feature
   * set (SurveyLayer.setDragExclusion). Cheap flags-only refresh; state stored so
   * a mid-drag build / re-enable reproduces it. The dragged features' labels
   * collapse via DRAG_HIDE - the synchronous GPU flag that makes the stock
   * LabelRestoreController deferral unnecessary under the gate (§8).
   */
  setDragHide(exclusion: CustomRenderExclusion | null): void {
    this.hideState = exclusion ?? EMPTY_EXCLUSION;
    if (this.active) this.refreshFlags();
  }

  /**
   * Hide (or clear, with null) the single comment picked up during move_comment
   * (SurveyLayer.setHiddenComment). Cheap flags-only refresh - the one matching
   * comment label collapses via LABEL_FLAG.COMMENT_HIDE so only the
   * cursor-following tag shows; state stored so a mid-pickup build / re-enable
   * reproduces it. Mirrors {@link setDragHide}. (C3)
   */
  setHiddenComment(hidden: HiddenComment | null): void {
    this.hiddenComment = hidden;
    if (this.active) this.refreshFlags();
  }

  /**
   * Mark the two comment kinds overlap-exempt (or not) while a comment tool is
   * active (SurveyLayer comment-tool override). Reruns the reveal pass + re-uploads
   * just the reveal buffer (like a kind toggle): exempt comments skip the collision
   * cull and stay revealed at their minzoom, so every comment is visible /
   * selectable for editing. State stored so a build / re-enable reproduces it. (C1)
   */
  setCommentOverlapExempt(exempt: boolean): void {
    if (this.commentOverlapExempt === exempt) return;
    this.commentOverlapExempt = exempt;
    if (this.active) this.rerunReveal();
  }

  /**
   * Which kinds to build at `zoom` (§4). The expensive kinds (shot/station
   * labels + comments) follow the 13.5/13 hysteresis; line names follow their
   * own minzoom (10) so they still show at z10..13.5. Returns `undefined` (=
   * every kind) once past the band, a line-only set in [10, band), or an
   * empty set below 10. Also latches {@link fullLabelsBuilt} for the hysteresis.
   */
  private kindsToBuild(zoom: number, hasData: boolean): ReadonlySet<LabelKind> | undefined {
    const wantFull = this.fullLabelsBuilt ? zoom >= LABEL_DROP_ZOOM : zoom >= LABEL_BUILD_ZOOM;
    this.fullLabelsBuilt = wantFull && hasData;
    if (wantFull) return undefined;
    if (zoom >= LINE_NAME_MIN_ZOOM) return LINE_ONLY_KINDS;
    return NO_KINDS;
  }

  /**
   * The padded viewport rect (build set), the UNPADDED viewport rect (exit test)
   * - both anchor-relative mercator - and the world-pixel scale (CSS px per unit
   * anchor-relative mercator at the current zoom), all from one
   * `map.getBounds()`. Rotation + pitch are disabled app-wide (north-up, 0°
   * pitch) and mercator is isotropic, so the reveal pass scales the world-pixel
   * scale by `2^Δzoom` for other ladder zooms - no per-label `map.project`.
   * `null` when the map cannot supply bounds / a canvas (unit-test fakes → no
   * viewport scoping, no reveal).
   */
  private computeViewportContext(anchorX: number, anchorY: number): ViewportContext | null {
    const bounds = this.map.getBounds?.();
    const canvas = this.map.getCanvas?.();
    if (!bounds || !canvas) return null;
    const [minX] = lngLatToMercator(bounds.getWest(), bounds.getNorth()); // x ← lng
    const [maxX] = lngLatToMercator(bounds.getEast(), bounds.getNorth());
    const [, minY] = lngLatToMercator(bounds.getWest(), bounds.getNorth()); // y ← lat; north → min
    const [, maxY] = lngLatToMercator(bounds.getWest(), bounds.getSouth()); // south → max
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const width = canvas.clientWidth || canvas.width;
    const height = canvas.clientHeight || canvas.height;
    if (!(spanX > 0) || !(spanY > 0) || !(width > 0) || !(height > 0)) return null;
    const padX = spanX * VIEWPORT_PADDING;
    const padY = spanY * VIEWPORT_PADDING;
    const viewport: ViewportRel = {
      minX: minX - padX - anchorX,
      maxX: maxX + padX - anchorX,
      minY: minY - padY - anchorY,
      maxY: maxY + padY - anchorY,
    };
    const boundsRel: ViewportRel = {
      minX: minX - anchorX,
      maxX: maxX - anchorX,
      minY: minY - anchorY,
      maxY: maxY - anchorY,
    };
    return { viewport, bounds: boundsRel, worldPixelScale: width / spanX };
  }

  /**
   * A camera gesture ended (moveend/zoomend). Coalesce a burst into ONE deferred
   * rebuild EVALUATION (never per frame); the deferred callback skips if the
   * camera is still animating (a chained ease) and otherwise rebuilds only when
   * {@link needsRebuild} says the emitted set no longer covers the view. A plain
   * zoom-in (superset already emitted) does nothing - the shader admits more
   * labels per frame from their reveal zooms - which is the core latency fix.
   */
  private onCameraSettle(): void {
    if (!this.active || this.viewportRebuildScheduled) return;
    this.viewportRebuildScheduled = true;
    this.scheduleRebuild(() => {
      this.viewportRebuildScheduled = false;
      if (!this.active) return;
      if (this.map.isMoving?.()) return; // still animating - the next settle re-evaluates
      if (this.needsRebuild()) this.rebuildViewport();
    });
  }

  /**
   * Whether the emitted label set no longer covers the current camera, so a
   * rebuild is warranted. True when: the padded built viewport was EXITED (a pan
   * or a zoom-OUT grows the on-screen bounds past it); OR the last build was
   * BOUNDED and the live zoom rose past `buildZoom + EMIT_SLACK/2` (a deep
   * zoom-IN would soon run out of the emitted slack - moot for an adaptive
   * emit-all build, which reached the ceiling); OR the expensive-kinds hysteresis
   * band was crossed (the set of kinds to build changed). A plain zoom-in within
   * the slack (or any zoom-in after an adaptive build) returns false - no
   * rebuild, the reveal-zoom shader handles admission. Rebuilds defensively when
   * it cannot read the camera (no bounds / zoom).
   */
  private needsRebuild(): boolean {
    const zoom = this.map.getZoom?.();
    if (zoom === undefined) return true;
    const vpCtx = this.computeViewportContext(this.lastAnchorX, this.lastAnchorY);
    if (!vpCtx || this.builtViewport === null) return true;
    // 1. Camera exited the padded built viewport (pan / zoom-out).
    if (!rectContains(this.builtViewport, vpCtx.bounds)) return true;
    // 2. Zoom-in past the emitted slack window - ONLY for a bounded build. An
    //    adaptive (emit-all) build already emitted every reachable label to the
    //    ceiling, so a zoom-in has nothing more to gain and never rebuilds here.
    if (
      this.lastEmitBounded &&
      this.lastBuildZoom !== undefined &&
      zoom > this.lastBuildZoom + ZOOM_IN_SLACK_REBUILD
    ) {
      return true;
    }
    // 3. Expensive-kinds hysteresis band crossing (line-only ⇆ full).
    const hasData = (this.pendingParams?.surveyData.stationCount ?? 0) > 0;
    const wantFull = this.fullLabelsBuilt ? zoom >= LABEL_DROP_ZOOM : zoom >= LABEL_BUILD_ZOOM;
    if ((wantFull && hasData) !== this.lastBuiltWantFull) return true;
    // 4. Line-name minzoom crossing (nothing ⇆ line-only). A build below 10
    //    emits NO line names (empty set); the padded low-zoom viewport still
    //    covers a zoom-in into [10, band), and wantFull is false on both sides of
    //    10, so checks 1-3 all miss it. Without this, line names stay absent
    //    until 13.5 / an edit / a large pan. Compare the last build's zoom band
    //    against the live one (last build's zoom is undefined only before any
    //    build, handled by the earlier guards).
    if (
      this.lastBuildZoom !== undefined &&
      zoom >= LINE_NAME_MIN_ZOOM !== this.lastBuildZoom >= LINE_NAME_MIN_ZOOM
    ) {
      return true;
    }
    return false;
  }

  /** Re-scope + re-collide from the last sync params (geometry unchanged on a
   *  camera move, so replaying them is correct and cheap) and swap the buffer. */
  private rebuildViewport(): void {
    if (!this.active || !this.atlas || !this.pendingParams) return;
    const data = this.build(this.pendingParams);
    this.layer?.update(data);
    this.map.triggerRepaint?.();
  }

  private enable(data: LabelRenderData): void {
    if (!this.map.getStyle) return;
    const layer = new SurveyCustomLabelLayer(this.layerId, data, (reason) => this.handleSelfDisable(reason));
    const style = this.computeStyle();
    this.lastPushedDpr = style.dpr;
    layer.setStyleInputs(style);
    // No beforeId: the label layer draws on top (labels above geometry + overlays).
    addCustomLayer(this.map, layer);
    if (layer.isDisabled()) {
      // FATAL: the custom label layer cannot draw (no WebGL2 / shader link
      // failure). There is NO stock fallback - remove the dead layer and route
      // to the error state instead of restoring stock labels.
      const reason = layer.getDisabledReason() ?? 'unknown';
      console.warn(
        `[customRender] custom label layer failed to initialize (${reason}); ` +
          'survey labels unavailable',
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
    console.info('[customRender] label layer enabled', {
      glyphs: data.buffers.glyphCount,
    });
    this.map.triggerRepaint();
  }

  /** Re-add the layer after MapLibre rebuilt the style without it (context
   *  restore / worker restart, see styleRestore.ts). Labels stay on top. */
  reattach(): void {
    const layer = this.layer;
    if (!this.active || !layer) return;
    if (!reAddCustomLayer(this.map, layer)) {
      this.tearDownFatal(layer.getDisabledReason() ?? 'unknown');
      return;
    }
    this.map.triggerRepaint();
  }

  private disable(): void {
    this.teardown();
    console.info('[customRender] label layer disabled');
  }

  /** Remove the custom label layer (the sole label renderer - no stock to
   *  restore). Safe when already inactive. Non-fatal teardown only (destroy). */
  private teardown(): void {
    this.setActive(false);
    removeCustomLayer(this.map, this.layer);
    this.layer = null;
    this.map.triggerRepaint();
  }

  /** Set the active flag, firing {@link onActiveChange} only on a real change so
   *  SurveyLayer drops / re-publishes the stock label VT groups in lockstep. */
  private setActive(v: boolean): void {
    if (this.active === v) return;
    this.active = v;
    this.onActiveChange?.(v);
  }

  /**
   * The custom label layer hit a GL error mid-render and disabled itself. Fires
   * INSIDE MapLibre's frame, so defer the FATAL teardown off the render stack.
   * Idempotent + re-entrancy-safe (mirrors the geometry controller). No stock
   * fallback: the deferred handler routes to {@link tearDownFatal} (error state),
   * not the stock-restoring {@link teardown}.
   */
  private handleSelfDisable(reason: string): void {
    // A lost context fails every GL call; the restore's re-add rebuilds the layer.
    if (!this.active || this.selfDisableScheduled || isStyleRestoring(this.map)) return;
    this.selfDisableScheduled = true;
    console.warn(
      `[customRender] custom label layer self-disabled (${reason}); survey labels unavailable`,
    );
    this.scheduleRestore(() => {
      this.selfDisableScheduled = false;
      if (this.active) this.tearDownFatal(reason);
    });
  }

  /**
   * FATAL teardown: remove the dead label layer WITHOUT restoring or
   * republishing the stock label layers, latch {@link fatal} so a later sync()
   * bails, and surface the error via {@link onFatal}. Deliberately does NOT fire
   * `onActiveChange(false)` - that would drive SurveyLayer to republish the stock
   * label VT groups, exactly the fallback this stage removes.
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

  private installHook(): void {
    if (this.hookInstalled || typeof window === 'undefined') return;
    (window as unknown as Record<string, unknown>)[CUSTOM_LABELS_SYNC_HOOK] = () => this.runSyncHook();
    this.hookInstalled = true;
  }

  private runSyncHook(): void {
    this.lastSyncedParams = null;
    if (this.resync) this.resync();
    else if (this.pendingParams) this.sync(this.pendingParams);
  }

  /**
   * Lightweight release WITHOUT touching the map (no removeLayer, no stock
   * republish). Called on MapCanvas unmount via SurveyLayer.releaseVtRegistry(),
   * which deliberately skips the full {@link destroy} for unmount speed. Without
   * this the window sync hook would pin this controller (and its cached
   * SurveyData + glyph atlas + GL buffers) alive until the next SurveyLayer
   * overwrites the global -> hundreds of MB retained on large projects (#mem).
   * Uninstalls the hook, sets the {@link destroyed} guard so a late async
   * callback / sync bails, and nulls the heavy caches. `map.remove()` handles the
   * layer's GL teardown, so a republish here would be wasted work. Idempotent.
   */
  dispose(): void {
    this.destroyed = true;
    if (this.hookInstalled && typeof window !== 'undefined') {
      delete (window as unknown as Record<string, unknown>)[CUSTOM_LABELS_SYNC_HOOK];
      this.hookInstalled = false;
    }
    this.pendingParams = null;
    this.lastSyncedParams = null;
    this.lastData = null;
    this.atlas = null;
  }

  destroy(): void {
    this.destroyed = true;
    if (this.active) this.disable();
    if (this.boundCameraSettle) {
      this.map.off?.('moveend', this.boundCameraSettle);
      this.map.off?.('zoomend', this.boundCameraSettle);
      this.boundCameraSettle = null;
    }
    // Reuse dispose() for the hook removal + cache clearing (DRY); the active-layer
    // teardown above is destroy()'s addition over the unmount-lite dispose() path.
    this.dispose();
  }
}
