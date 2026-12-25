/**
 * SurveyData -> label descriptors -> per-glyph WebGL vertex buffers
 * (#customRender labels, Phase 1).
 *
 * Pure (no GL, no DOM beyond the injected {@link GlyphAtlas}), so the whole
 * label-buffer story is unit-testable in the `node` env - the GL layer (Phase 2)
 * only uploads what {@link buildLabelBuffers} returns. Sibling of `tessellate.ts`
 * (lines/circles): the same anchor-relative-mercator float32 positions +
 * per-glyph-quad-as-4-verts + `UNSIGNED_INT` indices, and the same single-writer
 * discipline ({@link emitLabel} is the one function that stamps a label's glyph
 * quads, mirroring `emitLineShots` / `emitStation`).
 *
 * TWO STAGES:
 *  1. {@link buildLabelDescriptors} walks the SoA once and emits a
 *     {@link LabelDescriptor} per label (5 kinds), computing the anchor
 *     (anchor-relative mercator, exactly the projection `features.ts` uses), the
 *     text + color (via the shared `labelText.ts` helpers -> parity), the
 *     decimation ordinal, and the static flag bits (reference / all-reference /
 *     first-in-line). Interaction flags (DIM / HIDE) default 0 here and are a
 *     later phase's concern.
 *  2. {@link buildLabelBuffers} shapes each descriptor's text (`labelLayout.ts`)
 *     and stamps its glyph quads into one set of typed arrays.
 *
 * Viewport scoping + collision (which labels to include) are a later phase; this
 * module builds whatever descriptor set it is given, so a Phase-4 viewport filter
 * simply pre-filters the descriptor list.
 */
import type { GpsOrigin, DecimalPrecision } from '../../../../types/config';
import { type SurveyData, shotKindFromFlags } from '../../../../types/survey-data';
import { metersToMapCoords } from '../../../../utils/coordinates';
import { lngLatToMercator } from '../mercatorCoords';
import { packCssColor, type Rgba8 } from './colorPack';
import { buildStationLookup, computeStationAllReference, projectStationsRel, type StationRel } from './tessellate';
import {
  canonicalStationCommentReps,
  commentOwnerKeyForStation,
  junctionSlots,
  mergedStationLabels,
  shownStationIdAt,
} from './labelMergeGroups';
import { LABEL_KIND, LABEL_FLAG, type LabelKind } from './labelShaders';
import { shapeLabel, type ShapedLabel, type ShapeCache } from './labelLayout';
import type { GlyphAtlas } from './glyphAtlas';
import type { MapThemeColors } from '../../../../utils/themeColors';
import type { ErrorLabelInput } from '../issueScore';
import {
  closureErrorLabelStyle,
  closureErrorLabelsOn,
  formatClosureErrorLabel,
  formatShotErrorLabel,
  shotErrorLabelColor,
} from './errorLabelText';

/**
 * Padded viewport rectangle in ANCHOR-RELATIVE mercator (`mercator - anchor`),
 * the same space descriptor anchors live in (§4 of the design). When passed to
 * {@link buildLabelDescriptors}, a label whose anchor falls outside is not
 * emitted at all - the viewport-scoped build that bounds the live glyph set to
 * what is near the screen. Absent = whole-survey (every anchor kept), preserving
 * the pre-Phase-4 behavior for callers / tests that pass no viewport.
 */
export interface ViewportRel {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}
import {
  formatShotLabel,
  formatStationLabel,
  formatStationNameLabel,
  formatLineLabel,
  formatCommentLabel,
  resolveShotLabelColor,
  resolveStationLabelColor,
  resolveLineLabelColor,
  type LabelColorContext,
  type StationLabelText,
} from './labelText';

/**
 * One label to render: kind (indexes every per-kind uniform + `labelLayout`
 * anchor/offset), its text, its anchor in anchor-relative mercator, its packed
 * data color, its decimation ordinal, and its static {@link LABEL_FLAG} bits.
 */
export interface LabelDescriptor {
  kind: LabelKind;
  text: string;
  /** Anchor in anchor-relative mercator (`mercator - anchor`), shared by every
   *  glyph of this label. */
  anchorX: number;
  anchorY: number;
  color: Rgba8;
  /** Decimation key: shot running index (shot labels) / station global ordinal
   *  (station labels); 0 for kinds without decimation. */
  ordinal: number;
  /** STATIC {@link LABEL_FLAG} bits only (FIRST_IN_LINE / REFERENCE /
   *  ALL_REFERENCE). Interaction bits (DIM / DRAG_HIDE) are NOT stored here -
   *  they are computed per build / per flag-refresh from the controller's
   *  dim/hide state so a cheap flags-only re-upload can flip them without
   *  disturbing the reveal zoom (which the reveal-only path owns). */
  flags: number;
  /** Owning line id - keys anchored-dim + drag-line-hide for every kind. */
  lineId?: number;
  /** Global station index (station label + station comment) - keys station
   *  drag-hide + (with {@link stationIndex}) immovable-station dim. */
  stationGlobal?: number;
  /** Station index within its line (station label + station comment) - the
   *  immovable feature id is `lineId * FEATURE_ID_STRIDE + stationIndex`. */
  stationIndex?: number;
  /** Owning station's shown Station ID (station label + station comment). All
   *  slots of a junction share one ID, and a loop end's `stationShown.id`
   *  points to its kept station's ID, so comment pickup from any member or
   *  loop end matches the one emitted comment. */
  stationId?: number;
  /** Station label or station comment of a merge group's representative: every
   *  visible member's global index (the representative's own included), so
   *  dragging any member or picking up its comment hides the one label the
   *  group draws. Absent for a station that is not merged. */
  stationGroup?: readonly number[];
  /** Global shot index (shot label + shot comment) - keys shot drag-hide. */
  shotGlobal?: number;
  /** Shot id within its line (shot label + shot comment) - the immovable
   *  feature id is `lineId * FEATURE_ID_STRIDE + shotId`. */
  shotId?: number;
  /** Errors labels: the severity score (0-3) that ranks them in the declutter. */
  score?: number;
  /** Closure error label: the OTHER end's line + global station (the first
   *  end is `lineId` / `stationGlobal`), for drag-hide and dim. */
  pairLineId?: number;
  pairStationGlobal?: number;
}

/** Inputs `buildLabelDescriptors` needs beyond the survey geometry: the shared
 *  label color context + the number-format precision. */
export interface LabelBuildContext {
  colorCtx: LabelColorContext;
  precision?: DecimalPrecision | undefined;
  /**
   * Comment-label text color resolver for the `move_comment` palette tint (#52).
   * Given a comment's OWNER key (`${lineId}:s${shotId}` for shot comments,
   * `${lineId}:st${stationIndex}` for station comments - the exact keys
   * `features.ts` / `colorResolvers.ts` use), returns the packed tint color.
   * ABSENT (the common case) = comments use the flat `labelColor`, matching the
   * stock `commentTextColor()` when the tool is not active. Injected (never
   * imported here) so this pure module never depends on `features.ts`
   * (`commentColorForKey`) - no import cycle.
   */
  commentColor?: ((ownerKey: string) => Rgba8) | undefined;
  /** The Errors labels' input (`issueScore.resolveIssueRender`); absent = none. */
  errors?: ErrorLabelInput | null | undefined;
  /** Theme for the Errors labels' severity colours (required with `errors`). */
  themeColors?: MapThemeColors | undefined;
  /**
   * What station labels say. ABSENT = `'id'` (the Station ID, `stationIds`).
   * `'name'` labels each station with its name and skips one whose name shows
   * as nothing - every other
   * field of the descriptor (ordinal, flags, owner) is the same as for the ID,
   * so names declutter, decimate, dim and hide exactly like the IDs do.
   */
  stationLabelText?: StationLabelText | undefined;
  /** Lines hidden by hidden Sections: skipped from all label
   *  kinds (including closure error labels touching a hidden line and merge-
   *  group representative election) so hidden sections never emit labels or
   *  occupy declutter space. */
  hiddenLines?: ReadonlySet<number> | undefined;
  /** Precomputed geometry products from `SurveyCustomController` when built
   *  against the same `(data, gpsOrigin, anchor)`, avoiding a full-survey
   *  lookup / all-reference / projection pass on label rebuilds. */
  precomputed?: {
    anchorX: number;
    anchorY: number;
    stationRel: StationRel;
    lookup: Map<number, Map<number, number>>;
    allReference: Float32Array;
    lineBounds?: Float32Array | undefined;
    lineRanges?: Uint32Array | undefined;
  } | null | undefined;
}

/**
 * Per-glyph-vertex label buffers (§3 of the design). One label's glyphs share
 * `anchor` / `color` / `kind` / `revealZoom` / `flags`; `offsetEm` (em, +y up)
 * and `uv` (atlas px) vary per glyph corner. `kind` / `flags` are integer
 * attributes (bind with `vertexAttribIPointer`, UNSIGNED_BYTE); the rest are
 * FLOAT except `color` (UNSIGNED_BYTE, normalized).
 */
export interface LabelBuffers {
  glyphCount: number;
  vertexCount: number;
  /** Label anchor (anchor-relative mercator), `vertexCount*2`. */
  anchor: Float32Array;
  /** Glyph-corner offset from the anchor, in em (+x right, +y up), `vertexCount*2`. */
  offsetEm: Float32Array;
  /** Atlas PIXEL coords (normalized in the shader), `vertexCount*2`. */
  uv: Float32Array;
  /** Per-vertex text color RGBA8, `vertexCount*4`. */
  color: Uint8Array;
  /** Per-vertex label kind (0..4), `vertexCount`. */
  kind: Uint8Array;
  /** Per-vertex reveal zoom - the min live zoom at which the label draws
   *  (`labelReveal.ts`); the shader shows it iff `u_zoom >= revealZoom`. Folds in
   *  both collision declutter and decimation. `vertexCount`. */
  revealZoom: Float32Array;
  /** Per-vertex {@link LABEL_FLAG} bitfield, `vertexCount`. */
  flags: Uint8Array;
  /** Two triangles per glyph, `glyphCount*6`, `UNSIGNED_INT`. */
  indices: Uint32Array;
  /** Total attribute + index bytes (for cost logging). */
  byteLength: number;
}

/** Project a meters (x, y) point to anchor-relative mercator, the exact pass
 *  `features.ts` / `tessellate.ts` use. */
function projectMeters(
  x: number,
  y: number,
  gpsOrigin: GpsOrigin | null,
  anchorX: number,
  anchorY: number,
): [number, number] {
  const ll = metersToMapCoords(x, y, gpsOrigin);
  const [mx, my] = lngLatToMercator(ll[0], ll[1]);
  return [mx - anchorX, my - anchorY];
}

/**
 * Whether an anchor lies inside `viewport`, or inside any rect of a list. A list
 * is bucketed by a grid as coarse as its widest rect, so each anchor checks only
 * the few rects around it, however many there are.
 */
function anchorFilter(viewport: ViewportRel | readonly ViewportRel[]): (x: number, y: number) => boolean {
  const within = (r: ViewportRel, x: number, y: number): boolean =>
    x >= r.minX && x <= r.maxX && y >= r.minY && y <= r.maxY;
  if (!Array.isArray(viewport)) {
    const r = viewport as ViewportRel;
    return (x, y) => within(r, x, y);
  }
  const rects = viewport as readonly ViewportRel[];
  if (rects.length === 0) return () => false;
  let cell = 0;
  for (const r of rects) cell = Math.max(cell, r.maxX - r.minX, r.maxY - r.minY);
  if (!(cell > 0)) return (x, y) => rects.some((r) => within(r, x, y));
  const buckets = new Map<string, ViewportRel[]>();
  for (const r of rects) {
    for (let cx = Math.floor(r.minX / cell); cx <= Math.floor(r.maxX / cell); cx++) {
      for (let cy = Math.floor(r.minY / cell); cy <= Math.floor(r.maxY / cell); cy++) {
        const key = `${cx},${cy}`;
        const list = buckets.get(key);
        if (list) list.push(r);
        else buckets.set(key, [r]);
      }
    }
  }
  return (x, y) => {
    const list = buckets.get(`${Math.floor(x / cell)},${Math.floor(y / cell)}`);
    return list !== undefined && list.some((r) => within(r, x, y));
  };
}

/**
 * Walk the SoA once and emit a {@link LabelDescriptor} for every label the stock
 * layers would build: shot labels (+ shot comments), station labels (+ station
 * comments), and line names. Reproduces `features.ts`' anchor placement,
 * ordinals, all-reference / first-in-line predicates, and (via `labelText.ts`)
 * text + color exactly. `anchorX` / `anchorY` is the survey mercator anchor
 * (`computeMercatorAnchor`); all descriptor anchors are relative to it.
 */
export function buildLabelDescriptors(
  data: SurveyData,
  gpsOrigin: GpsOrigin | null,
  anchorX: number,
  anchorY: number,
  ctx: LabelBuildContext,
  kinds?: ReadonlySet<LabelKind>,
  viewport?: ViewportRel | readonly ViewportRel[],
): LabelDescriptor[] {
  const descriptors: LabelDescriptor[] = [];
  // Kind filter (Phase 2 builds station labels only; Phase 3 drops the arg to
  // build all five). Absent = every kind, so existing callers are unchanged.
  const wants = (k: LabelKind): boolean => kinds === undefined || kinds.has(k);
  // Viewport filter (§4): keep only anchors inside the padded viewport. Absent =
  // whole-survey. Note the ORDINAL loops still run in full below (a shot's global
  // running index / a station's global ordinal must stay stable regardless of
  // what is on screen, so decimation parity holds) - only the `push` is gated.
  // A list of rects keeps anchors inside ANY of them (the reservations around
  // each jump / reference line name, see labelReveal's `reserved`).
  const inView = viewport === undefined ? () => true : anchorFilter(viewport);
  const singleViewport =
    viewport !== undefined && !Array.isArray(viewport) ? (viewport as ViewportRel) : null;
  const hidden = ctx.hiddenLines && ctx.hiddenLines.size > 0 ? ctx.hiddenLines : null;
  const pre =
    ctx.precomputed &&
    ctx.precomputed.anchorX === anchorX &&
    ctx.precomputed.anchorY === anchorY
      ? ctx.precomputed
      : null;
  const lookup = pre ? pre.lookup : buildStationLookup(data);
  // allRef[g] is the per-station kind mask (#27): 0 = a Normal shot touches it,
  // 1 = only Jumps, 2 = only References, 3 = both / no legs. Carried into the
  // label flags per-kind rather than collapsed, so a station label cannot
  // outlive the station marker it sits on.
  const allRef = pre ? pre.allReference : computeStationAllReference(data, lookup);
  const kindFlagsOfMask = (mask: number): number => {
    if (mask === 0) return 0;
    return (
      ((mask & 1) !== 0 ? LABEL_FLAG.ALL_JUMP : 0) |
      ((mask & 2) !== 0 ? LABEL_FLAG.ALL_REFERENCE : 0)
    );
  };
  const stationKindFlags = (g: number): number => kindFlagsOfMask(allRef[g]!);
  const stationRel = pre ? pre.stationRel : projectStationsRel(data, gpsOrigin, anchorX, anchorY);
  const lineBounds = pre?.lineBounds ?? null;
  const lineRanges = pre?.lineRanges ?? null;
  // Conservative mercator margin (~4 km at equator) so line-AABB rejection can
  // never drop a shot midpoint or station inside `singleViewport`.
  const VP_MARGIN = 1e-4;
  const lineOverlapsViewport = (si: number): boolean => {
    if (singleViewport === null || lineBounds === null) return true;
    const o = si * 4;
    return (
      lineBounds[o + 2]! >= singleViewport.minX - VP_MARGIN &&
      lineBounds[o]! <= singleViewport.maxX + VP_MARGIN &&
      lineBounds[o + 3]! >= singleViewport.minY - VP_MARGIN &&
      lineBounds[o + 1]! <= singleViewport.maxY + VP_MARGIN
    );
  };
  const { colorCtx } = ctx;

  // ─── Shot labels (+ shot comments, shot error labels) ─────────
  const wantShotLabel = wants(LABEL_KIND.SHOT_LABEL);
  const wantShotComment = wants(LABEL_KIND.SHOT_COMMENT);
  const errors = ctx.errors && ctx.themeColors ? ctx.errors : null;
  const wantShotError = errors !== null && wants(LABEL_KIND.SHOT_ERROR);
  let globalShotOrdinal = 0;
  if (wantShotLabel || wantShotComment || wantShotError) for (let si = 0; si < data.lines.length; si++) {
    const line = data.lines[si]!;
    if (hidden?.has(line.id)) {
      globalShotOrdinal += lineRanges ? lineRanges[si * 2 + 1]! : line.shotCount;
      continue;
    }
    if (lineRanges !== null && !lineOverlapsViewport(si)) {
      globalShotOrdinal += lineRanges[si * 2 + 1]!;
      continue;
    }
    const inner = lookup.get(line.id);
    if (!inner) continue;
    for (let i = 0; i < line.shotCount; i++) {
      const shotGlobalIdx = line.shotOffset + i;
      const fromG = inner.get(i);
      const toG = inner.get(i + 1);
      if (fromG === undefined || toG === undefined) continue;
      if (singleViewport !== null) {
        const fxRel = stationRel[fromG * 2]!;
        const fyRel = stationRel[fromG * 2 + 1]!;
        const txRel = stationRel[toG * 2]!;
        const tyRel = stationRel[toG * 2 + 1]!;
        if (
          (fxRel < singleViewport.minX - VP_MARGIN && txRel < singleViewport.minX - VP_MARGIN) ||
          (fxRel > singleViewport.maxX + VP_MARGIN && txRel > singleViewport.maxX + VP_MARGIN) ||
          (fyRel < singleViewport.minY - VP_MARGIN && tyRel < singleViewport.minY - VP_MARGIN) ||
          (fyRel > singleViewport.maxY + VP_MARGIN && tyRel > singleViewport.maxY + VP_MARGIN)
        ) {
          globalShotOrdinal++;
          continue;
        }
      }
      const shotKind = shotKindFromFlags(data.shotFlags[shotGlobalIdx]!);
      // Carry WHICH virtual kind, not just "virtual": the two hide independently
      // (#27), so a single shared bit orphans one kind's labels over collapsed
      // geometry whenever only the other kind is hidden.
      const virtualFlag =
        shotKind === 'Jump' ? LABEL_FLAG.JUMP : shotKind === 'Reference' ? LABEL_FLAG.REFERENCE : 0;
      const fx = data.stationCoords[fromG * 3]!;
      const fy = data.stationCoords[fromG * 3 + 1]!;
      const fz = data.stationCoords[fromG * 3 + 2]!;
      const tx = data.stationCoords[toG * 3]!;
      const ty = data.stationCoords[toG * 3 + 1]!;
      const tz = data.stationCoords[toG * 3 + 2]!;
      // Text uses the station-z average (labelDepth); color uses the shot
      // depth_in/out average (avgDepth) - two different depths, per features.ts.
      const labelDepth = (fz + tz) / 2;
      const avgDepth = (data.shotDepthIn[shotGlobalIdx]! + data.shotDepthOut[shotGlobalIdx]!) / 2;
      const azimuthIn = data.shotAzimuthIn[shotGlobalIdx]!;
      const length = data.shotLength[shotGlobalIdx]!;
      const [ax, ay] = projectMeters((fx + tx) / 2, (fy + ty) / 2, gpsOrigin, anchorX, anchorY);
      const shotInView = inView(ax, ay);
      const shotId = data.shotIds[shotGlobalIdx]!;
      if (wantShotLabel && shotInView) descriptors.push({
        kind: LABEL_KIND.SHOT_LABEL,
        text: formatShotLabel(azimuthIn, length, labelDepth, ctx.precision),
        anchorX: ax,
        anchorY: ay,
        color: packCssColor(resolveShotLabelColor(avgDepth, colorCtx)),
        ordinal: globalShotOrdinal,
        flags: virtualFlag,
        lineId: line.id,
        shotGlobal: shotGlobalIdx,
        shotId,
      });
      const errorText = wantShotError && shotInView ? formatShotErrorLabel(errors, shotGlobalIdx) : null;
      if (errorText !== null) descriptors.push({
        kind: LABEL_KIND.SHOT_ERROR,
        text: errorText,
        anchorX: ax,
        anchorY: ay,
        color: packCssColor(shotErrorLabelColor(errors!, shotGlobalIdx, ctx.themeColors!)),
        ordinal: 0,
        flags: virtualFlag,
        lineId: line.id,
        shotGlobal: shotGlobalIdx,
        shotId,
        score: errors!.scores.labelScore[shotGlobalIdx] ?? 0,
      });
      const shotComment = wantShotComment && shotInView ? data.shotComments.get(shotGlobalIdx) : undefined;
      if (shotComment !== undefined) {
        descriptors.push({
          kind: LABEL_KIND.SHOT_COMMENT,
          text: formatCommentLabel(shotComment),
          anchorX: ax,
          anchorY: ay,
          color: ctx.commentColor
            ? ctx.commentColor(`${line.id}:s${shotId}`)
            : packCssColor(colorCtx.labelColor),
          ordinal: 0,
          // Mirror the shot label: a virtual shot's comment carries its own
          // kind bit so the matching hide uniform collapses it with its
          // geometry. Without it the comment orphans (stays visible) when that
          // kind is hidden, since flags:0 never matches the hide mask.
          flags: virtualFlag,
          lineId: line.id,
          shotGlobal: shotGlobalIdx,
          shotId,
        });
      }
      globalShotOrdinal++;
    }
  }

  // ─── Station labels (+ station comments) ───────────────────────
  const wantStationLabel = wants(LABEL_KIND.STATION_LABEL);
  const wantStationComment = wants(LABEL_KIND.STATION_COMMENT);
  const namesMode = ctx.stationLabelText === 'name';
  if (wantStationLabel || wantStationComment) {
    // Per-line min/max station index computed lazily via `lookup` when scoping
    // by `lineBounds`, so an on-screen label rebuild on a 100k-station survey
    // never scans all 100k stations just to populate endpoints for off-screen
    // lines.
    const lineMinIndex = new Map<number, number>();
    const lineMaxIndex = new Map<number, number>();
    const ensureLineExtrema = (sid: number): void => {
      if (lineMinIndex.has(sid)) return;
      const inner = lookup.get(sid);
      if (!inner) return;
      let min = Infinity;
      let max = -Infinity;
      for (const idx of inner.keys()) {
        if (idx < min) min = idx;
        if (idx > max) max = idx;
      }
      if (min <= max) {
        lineMinIndex.set(sid, min);
        lineMaxIndex.set(sid, max);
      }
    };
    const scopedByLine = singleViewport !== null && lineBounds !== null;
    if (!scopedByLine) {
      for (let g = 0; g < data.stationCount; g++) {
        const sid = data.stationLineIds[g]!;
        const idx = data.stationIndices[g]!;
        const cur = lineMinIndex.get(sid);
        if (cur === undefined || idx < cur) lineMinIndex.set(sid, idx);
        const top = lineMaxIndex.get(sid);
        if (top === undefined || idx > top) lineMaxIndex.set(sid, idx);
      }
    }
    const shownSlots = data.stationShown;
    const loopEnd = (g: number): boolean => shownSlots?.get(g)?.loop_end === true;
    const labelText = (g: number): string | null => {
      if (loopEnd(g)) return null;
      if (namesMode) return formatStationNameLabel(data.stationNames.get(g));
      const stationId = shownSlots?.get(g)?.id ?? data.stationIds[g];
      return stationId === undefined ? null : formatStationLabel(stationId);
    };
    // A junction is one station: ONE station label and ONE station comment per
    // Station ID, drawn for its representative slot (`labelMergeGroups.ts`);
    // the other slots draw none. Station comments elect their representative
    // independently of `wantStationLabel` and `namesMode` so unnamed junctions
    // in Station Names mode (or comment-only builds) still emit one comment.
    // When scoped by line, lazily populate min/max for any line touched by a
    // junction before electing representatives.
    if (scopedByLine && (wantStationLabel || wantStationComment)) {
      for (const g of junctionSlots(data, hidden ?? undefined)) {
        ensureLineExtrema(data.stationLineIds[g]!);
      }
    }
    const merged = wantStationLabel
      ? mergedStationLabels(data, lineMinIndex, lineMaxIndex, (m) => labelText(m) !== null, hidden ?? undefined)
      : null;
    const mergedComments = wantStationComment
      ? mergedStationLabels(
          data,
          lineMinIndex,
          lineMaxIndex,
          (m) => !loopEnd(m) && data.stationComments.has(m),
          hidden ?? undefined,
        )
      : null;
    const canonicalCommentReps =
      wantStationComment && ctx.commentColor && data.stationComments.size > 0
        ? canonicalStationCommentReps(data, lineMinIndex, lineMaxIndex)
        : null;

    const visitStation = (g: number): void => {
      const sid = data.stationLineIds[g]!;
      if (hidden?.has(sid)) return;
      const ax = stationRel[g * 2]!;
      const ay = stationRel[g * 2 + 1]!;
      if (!inView(ax, ay)) return;
      ensureLineExtrema(sid);
      const stationIndex = data.stationIndices[g]!;
      const shownStationId = shownStationIdAt(data, g);
      const z = data.stationCoords[g * 3 + 2]!;
      const group = merged?.members.get(g);
      let flags = 0;
      if (group === undefined) {
        if (stationIndex === lineMinIndex.get(sid)) flags |= LABEL_FLAG.FIRST_IN_LINE;
        flags |= stationKindFlags(g);
      } else {
        let mask = 0;
        let normal = false;
        for (const m of group) {
          const mSid = data.stationLineIds[m]!;
          ensureLineExtrema(mSid);
          if (data.stationIndices[m] === lineMinIndex.get(mSid)) {
            flags |= LABEL_FLAG.FIRST_IN_LINE;
          }
          if (allRef[m] === 0) normal = true;
          mask |= allRef[m]!;
        }
        flags |= kindFlagsOfMask(normal ? 0 : mask);
      }
      const represents = merged === null || merged.representative[g] === g;
      const stationText = wantStationLabel && represents ? labelText(g) : null;
      if (stationText !== null) descriptors.push({
        kind: LABEL_KIND.STATION_LABEL,
        text: stationText,
        anchorX: ax,
        anchorY: ay,
        color: packCssColor(resolveStationLabelColor(z, colorCtx)),
        ordinal: g,
        flags,
        lineId: sid,
        stationGlobal: g,
        stationIndex,
        ...(shownStationId !== undefined ? { stationId: shownStationId } : {}),
        ...(group !== undefined ? { stationGroup: group } : {}),
      });
      const representsComment = mergedComments === null || mergedComments.representative[g] === g;
      const stationComment =
        wantStationComment && representsComment && !loopEnd(g) ? data.stationComments.get(g) : undefined;
      if (stationComment !== undefined) {
        const commentGroup = mergedComments?.members.get(g);
        let commentFlags = 0;
        if (commentGroup === undefined) {
          commentFlags = stationKindFlags(g);
        } else {
          let mask = 0;
          let normal = false;
          for (const m of commentGroup) {
            if (allRef[m] === 0) normal = true;
            mask |= allRef[m]!;
          }
          commentFlags = kindFlagsOfMask(normal ? 0 : mask);
        }
        descriptors.push({
          kind: LABEL_KIND.STATION_COMMENT,
          text: formatCommentLabel(stationComment),
          anchorX: ax,
          anchorY: ay,
          color: ctx.commentColor
            ? ctx.commentColor(commentOwnerKeyForStation(data, g, canonicalCommentReps))
            : packCssColor(colorCtx.labelColor),
          ordinal: 0,
          flags: commentFlags,
          lineId: sid,
          stationGlobal: g,
          stationIndex,
          ...(shownStationId !== undefined ? { stationId: shownStationId } : {}),
          ...(commentGroup !== undefined ? { stationGroup: commentGroup } : {}),
        });
      }
    };

    if (scopedByLine) {
      for (let si = 0; si < data.lines.length; si++) {
        const line = data.lines[si]!;
        if (hidden?.has(line.id) || !lineOverlapsViewport(si)) continue;
        const inner = lookup.get(line.id);
        if (!inner) continue;
        for (const g of inner.values()) visitStation(g);
      }
    } else {
      for (let g = 0; g < data.stationCount; g++) visitStation(g);
    }
  }

  // ─── Loop closure error labels ─────────────────────────────────
  // One per closure, at the midpoint of its two stations (a single point in
  // the Closures Computed View, where a closed loop's ends coincide).
  if (errors !== null && closureErrorLabelsOn(errors) && wants(LABEL_KIND.CLOSURE_ERROR)) for (const closure of errors.closures) {
    if (hidden && (hidden.has(closure.station_a.line_id) || hidden.has(closure.station_b.line_id))) continue;
    const gA = lookup.get(closure.station_a.line_id)?.get(closure.station_a.station_index);
    const gB = lookup.get(closure.station_b.line_id)?.get(closure.station_b.station_index);
    if (gA === undefined || gB === undefined) continue;
    const ax = (stationRel[gA * 2]! + stationRel[gB * 2]!) / 2;
    const ay = (stationRel[gA * 2 + 1]! + stationRel[gB * 2 + 1]!) / 2;
    if (!inView(ax, ay)) continue;
    const text = formatClosureErrorLabel(
      closure, errors.format.abbrev.loop, errors.format.lengthUnit, errors.format.precision?.length,
    );
    if (text === null) continue;
    const style = closureErrorLabelStyle(closure, errors, ctx.themeColors!);
    descriptors.push({
      kind: LABEL_KIND.CLOSURE_ERROR,
      text,
      anchorX: ax,
      anchorY: ay,
      color: packCssColor(style.color),
      ordinal: 0,
      flags: 0,
      lineId: closure.station_a.line_id,
      stationGlobal: gA,
      pairLineId: closure.station_b.line_id,
      pairStationGlobal: gB,
      score: style.score,
    });
  }

  // ─── Line names ─────────────────────────────────────────────
  // A line name anchors on one of its line's OWN stations: not a junction
  // slot (where the junction's station label is: a branch starting on a kept
  // station would otherwise take that label's spot at every zoom, since both
  // labels are offset in em from one point, RS-FX8 N1) and not a loop end
  // (which sits on, or beside, its kept end's label).
  const shared = wants(LABEL_KIND.LINE_NAME) ? junctionSlots(data, hidden ?? undefined) : null;
  const sharedPoint = (g: number): boolean =>
    shared?.has(g) === true || data.stationShown?.get(g)?.loop_end === true;
  if (wants(LABEL_KIND.LINE_NAME)) for (let si = 0; si < data.lines.length; si++) {
    const line = data.lines[si]!;
    if (hidden?.has(line.id) || !lineOverlapsViewport(si)) continue;
    const inner = lookup.get(line.id);
    if (!inner || inner.size === 0) continue;
    // Prefer a NON-reference station (so the name doesn't float when
    // reference shots are hidden), then an own station (above), then the
    // lowest station index; fall back to the first station overall.
    let anchorGlobal: number | undefined;
    let anchorStationIdx = Infinity;
    let anchorNonRef = false;
    let anchorOwn = false;
    // Union of the kinds touching this line's stations, for the case where
    // NONE of them has a Normal shot: the line name then hides on the same
    // per-kind rule its stations do, not on a both-off rule (#27).
    let lineKindFlags = 0;
    for (const [stIdx, gIdx] of inner.entries()) {
      lineKindFlags |= stationKindFlags(gIdx);
      const nonRef = allRef[gIdx] === 0;
      const own = !sharedPoint(gIdx);
      const better =
        anchorGlobal === undefined ||
        (nonRef !== anchorNonRef
          ? nonRef
          : own !== anchorOwn
            ? own
            : stIdx < anchorStationIdx);
      if (better) {
        anchorGlobal = gIdx;
        anchorStationIdx = stIdx;
        anchorNonRef = nonRef;
        anchorOwn = own;
      }
    }
    if (anchorGlobal === undefined) continue;
    const foundNonRef = anchorNonRef;
    let secX = stationRel[anchorGlobal * 2]!;
    let secY = stationRel[anchorGlobal * 2 + 1]!;
    if (!anchorOwn) {
      // Every station of the line is shared (a one-shot tie between two
      // lines): the middle of the shot next to the anchor, so the name is
      // not on either end's label.
      const next = inner.get(anchorStationIdx + 1) ?? inner.get(anchorStationIdx - 1);
      if (next !== undefined) {
        secX = (secX + stationRel[next * 2]!) / 2;
        secY = (secY + stationRel[next * 2 + 1]!) / 2;
      }
    }
    if (!inView(secX, secY)) continue;
    descriptors.push({
      kind: LABEL_KIND.LINE_NAME,
      text: formatLineLabel(line.name),
      anchorX: secX,
      anchorY: secY,
      color: packCssColor(resolveLineLabelColor(line.color)),
      ordinal: 0,
      flags: foundNonRef ? 0 : lineKindFlags,
      lineId: line.id,
    });
  }

  return descriptors;
}

// Per-glyph corner template: v0 top-left, v1 top-right, v2 bottom-left,
// v3 bottom-right. `useR` picks xR over xL; `useB` picks yBot over yTop.
const CORNER_USE_R = [0, 1, 0, 1];
const CORNER_USE_B = [0, 0, 1, 1];

/**
 * Stamp one shaped label's glyph quads into `b` starting at glyph `startGlyph`,
 * returning the next free glyph index. The single writer (mirrors
 * `emitLineShots` / `emitStation`): all 4 verts of a glyph share the label's
 * anchor / color / kind / revealZoom / flags; `offsetEm` + `uv` come from the
 * shaped glyph corners. `revealZoom` (min live zoom at which the label draws)
 * defaults to 0 (visible from any zoom - the whole-survey / no-projector
 * fallback). Two-triangle winding `0,1,2, 2,1,3` matches the geometry layer.
 */
export function emitLabel(
  b: LabelBuffers,
  startGlyph: number,
  shaped: ShapedLabel,
  desc: LabelDescriptor,
  flagByte: number = desc.flags,
  revealZoom = 0,
): number {
  const { anchor, offsetEm, uv, color, kind, revealZoom: reveal, flags, indices } = b;
  const [cr, cg, cb, ca] = desc.color;
  let glyph = startGlyph;
  for (const g of shaped.glyphs) {
    const base = glyph * 4;
    for (let c = 0; c < 4; c++) {
      const v = base + c;
      const useR = CORNER_USE_R[c]!;
      const useB = CORNER_USE_B[c]!;
      anchor[v * 2] = desc.anchorX;
      anchor[v * 2 + 1] = desc.anchorY;
      offsetEm[v * 2] = useR ? g.xR : g.xL;
      offsetEm[v * 2 + 1] = useB ? g.yBot : g.yTop;
      uv[v * 2] = useR ? g.ax + g.aw : g.ax;
      uv[v * 2 + 1] = useB ? g.ay + g.ah : g.ay;
      color[v * 4] = cr;
      color[v * 4 + 1] = cg;
      color[v * 4 + 2] = cb;
      color[v * 4 + 3] = ca;
      kind[v] = desc.kind;
      reveal[v] = revealZoom;
      flags[v] = flagByte;
    }
    const io = glyph * 6;
    indices[io] = base;
    indices[io + 1] = base + 1;
    indices[io + 2] = base + 2;
    indices[io + 3] = base + 2;
    indices[io + 4] = base + 1;
    indices[io + 5] = base + 3;
    glyph++;
  }
  return glyph;
}

/**
 * Shape every descriptor's text once (one {@link ShapedLabel} per descriptor,
 * index-aligned). Split from {@link buildLabelBuffers} so Phase 4 can shape ONCE
 * and feed the same shaped set to both collision (which needs each label's em
 * extent, `labelLayout.ts::shapedExtent`) and the buffer emit
 * ({@link buildLabelBuffersFromShaped}) - no double shaping.
 */
export function shapeDescriptors(
  descriptors: LabelDescriptor[],
  atlas: GlyphAtlas,
  cache?: ShapeCache,
): ShapedLabel[] {
  const shaped: ShapedLabel[] = new Array(descriptors.length);
  for (let i = 0; i < descriptors.length; i++) {
    const d = descriptors[i]!;
    shaped[i] = cache ? cache.get(d.kind, d.text, atlas) : shapeLabel(d.text, d.kind, atlas);
  }
  return shaped;
}

/**
 * Shape every descriptor and build the per-glyph label buffers. Allocates once
 * to the exact total glyph count, then stamps each label via {@link emitLabel}.
 */
export function buildLabelBuffers(descriptors: LabelDescriptor[], atlas: GlyphAtlas): LabelBuffers {
  return buildLabelBuffersFromShaped(descriptors, shapeDescriptors(descriptors, atlas));
}

/**
 * Build the per-glyph label buffers from a PRE-SHAPED label set (index-aligned
 * with `descriptors`). The single allocation + emit half of {@link buildLabelBuffers}.
 * `flagFor(i)` supplies the per-label flag byte (default: the descriptor's static
 * `flags`); the controller passes a resolver that folds in the dynamic DIM /
 * DRAG_HIDE bits so they land in the fresh buffer with no separate upload - the
 * same bytes {@link buildLabelFlags} would produce for a later flags-only
 * refresh. `revealFor(i)` supplies the per-label reveal zoom (default 0 = visible
 * from any zoom), the same values {@link buildLabelRevealZooms} would produce.
 */
export function buildLabelBuffersFromShaped(
  descriptors: LabelDescriptor[],
  shaped: ShapedLabel[],
  flagFor?: (index: number) => number,
  revealFor?: (index: number) => number,
): LabelBuffers {
  let glyphCount = 0;
  for (let i = 0; i < shaped.length; i++) glyphCount += shaped[i]!.glyphCount;

  const vertexCount = glyphCount * 4;
  const anchor = new Float32Array(vertexCount * 2);
  const offsetEm = new Float32Array(vertexCount * 2);
  const uv = new Float32Array(vertexCount * 2);
  const color = new Uint8Array(vertexCount * 4);
  const kind = new Uint8Array(vertexCount);
  const revealZoom = new Float32Array(vertexCount);
  const flags = new Uint8Array(vertexCount);
  const indices = new Uint32Array(glyphCount * 6);
  const byteLength =
    anchor.byteLength +
    offsetEm.byteLength +
    uv.byteLength +
    color.byteLength +
    kind.byteLength +
    revealZoom.byteLength +
    flags.byteLength +
    indices.byteLength;
  const b: LabelBuffers = {
    glyphCount,
    vertexCount,
    anchor,
    offsetEm,
    uv,
    color,
    kind,
    revealZoom,
    flags,
    indices,
    byteLength,
  };

  let cursor = 0;
  for (let i = 0; i < descriptors.length; i++) {
    const flagByte = flagFor ? flagFor(i) : descriptors[i]!.flags;
    const reveal = revealFor ? revealFor(i) : 0;
    cursor = emitLabel(b, cursor, shaped[i]!, descriptors[i]!, flagByte, reveal);
  }
  return b;
}

/**
 * Build ONLY the per-vertex flags array (length `vertexCount`) from a pre-shaped
 * label set, stamping `flagFor(i)` across every vertex of descriptor `i`. The
 * cheap flags-only refresh path: the controller recomputes DIM / DRAG_HIDE from
 * its interaction state and re-uploads just this array
 * (`SurveyCustomLabelLayer.updateFlags`) - no reshape, reproject, or re-emit of
 * positions / uv / color. `flagFor` is indexed the same as the shaped array (==
 * the descriptor array), so a byte written here lands on exactly the vertices
 * `buildLabelBuffersFromShaped` would have stamped for that label.
 */
export function buildLabelFlags(shaped: ShapedLabel[], flagFor: (index: number) => number): Uint8Array {
  let vertexCount = 0;
  for (let i = 0; i < shaped.length; i++) vertexCount += shaped[i]!.glyphCount * 4;
  const flags = new Uint8Array(vertexCount);
  let v = 0;
  for (let i = 0; i < shaped.length; i++) {
    const byte = flagFor(i);
    const verts = shaped[i]!.glyphCount * 4;
    for (let k = 0; k < verts; k++) flags[v++] = byte;
  }
  return flags;
}

/**
 * Build ONLY the per-vertex reveal-zoom array (length `vertexCount`) from a
 * pre-shaped label set, stamping `revealFor(i)` across every vertex of
 * descriptor `i`. The cheap reveal-only refresh path (sibling of
 * {@link buildLabelFlags}): a kind / reference toggle reruns the reveal pass off
 * the render loop and re-uploads just this array
 * (`SurveyCustomLabelLayer.updateReveal`) - no reshape, reproject, or re-emit -
 * so decluttering updates immediately without a buffer rebuild. Index-aligned
 * with the shaped array exactly like {@link buildLabelFlags}.
 */
export function buildLabelRevealZooms(shaped: ShapedLabel[], revealFor: (index: number) => number): Float32Array {
  let vertexCount = 0;
  for (let i = 0; i < shaped.length; i++) vertexCount += shaped[i]!.glyphCount * 4;
  const reveal = new Float32Array(vertexCount);
  let v = 0;
  for (let i = 0; i < shaped.length; i++) {
    const value = revealFor(i);
    const verts = shaped[i]!.glyphCount * 4;
    for (let k = 0; k < verts; k++) reveal[v++] = value;
  }
  return reveal;
}
