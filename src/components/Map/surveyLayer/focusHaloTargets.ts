/**
 * What the focus halo outlines: SurveyLayer's interaction state -> the halo
 * groups of `customRender/focusHaloTessellate.ts`, with their sizes and theme
 * colors. Pure, so the rules (which feature, which visibility and dim state
 * suppress it, what follows a drag) are testable without a map.
 */
import type { LineId } from '../../../types/project';
import type { MapThemeColors } from '../../../utils/themeColors';
import { hexToHSL, hslToHex } from '../../../utils/colors';
import { FEATURE_ID_STRIDE } from '../../../utils/ids';
import type { MovingEnd } from './dragPreviewSource';
import { isKindVisible, type SurveyGeometryIndex, type VisibleKinds } from './geometryIndex';
import {
  DEFAULT_SHOT_HOVER_WIDTH_MUL,
  DEFAULT_SHOT_SELECT_WIDTH_MUL,
  DEFAULT_STATION_HOVER_SIZE_MUL,
  DEFAULT_STATION_SELECT_SIZE_MUL,
  highlightSizeMul,
} from './customRender/shaders';
import { packCssColor } from './customRender/colorPack';
import type { FocusHaloRenderData, HaloCanvas } from './customRender/focusHaloLayer';
import {
  buildFocusHaloBuffers,
  type HaloGroup,
  type HaloRgb,
  type HaloSegment,
  type HaloStyle,
} from './customRender/focusHaloTessellate';

/** Drawn sizes of the features (CSS px), from `map.shot` / `map.station`. */
export interface HaloFeatureSizes {
  shotWidth: number;
  shotHover: number;
  shotSelected: number;
  stationRadius: number;
  stationStroke: number;
  stationHover: number;
  stationSelected: number;
}

/**
 * Everything the halo depends on. Ids are SurveyLayer's: a line id, or
 * `"<lineId>:<stationIndex>"` / `"<lineId>:<shotId>"`. Compared field by field
 * ({@link sameHaloInputs}), so state that is mutated in place needs a companion
 * that changes with it: `hiddenLines` for the index, `dragId` for the drag sets.
 */
export interface FocusHaloInputs {
  geoIndex: SurveyGeometryIndex | null;
  hiddenLines: ReadonlySet<number>;
  themeColors: MapThemeColors;
  dpr: number;
  /** Satellite imagery is on under the survey. */
  imagery: boolean;
  selectedLineId: string | null;
  selectedShotId: string | null;
  selectedStationId: string | null;
  previewLineIds: readonly LineId[];
  hoveredLineId: string | null;
  /** The connected lines Move Segment hovers: drawn wider, but not outlined. */
  hoveredSegmentLineIds: readonly string[];
  hoveredShotId: string | null;
  hoveredStationId: string | null;
  snappedStationId: string | null;
  highlightedStationIds: readonly string[];
  shotsVisible: boolean;
  stationsVisible: boolean;
  jumpsVisible: boolean;
  referencesVisible: boolean;
  /** Dimmed by a move tool: such a feature gives no hover feedback. */
  anchoredLineIds: ReadonlySet<number>;
  immovableStationIds: ReadonlySet<number>;
  immovableShotIds: ReadonlySet<number>;
  /** The active move drag, or null. */
  dragId: number | null;
  dragMovingShots: ReadonlyMap<string, MovingEnd>;
  dragMovingStations: ReadonlySet<string>;
  sizes: HaloFeatureSizes;
}

/** Space between the edge of a stroke / a station marker and the casing. The
 *  marker has a ring of its own, so it needs less. */
const STROKE_GAP_PX = 1.25;
const MARKER_GAP_PX = 0.75;
/** Steady glow of a selected station: a lone dot needs more of it than a path
 *  to be found from across the map. */
const STATION_GLOW_PX = 12;
/** Stroke rings the interact overlay draws around a focused station
 *  (`stationOverlayFeature`) and the size of the snap marker. */
const SELECTED_RING_PX = 2.5;
const HOVER_RING_PX = 4;
const SNAP_EXTRA_PX = 7;

/** Shallow equality; `sizes` is a fresh object on every read. */
export function sameHaloInputs(a: FocusHaloInputs | null, b: FocusHaloInputs): boolean {
  if (!a) return false;
  const same = <T extends object>(x: T, y: T): boolean =>
    (Object.keys(y) as (keyof T)[]).every((k) => k === 'sizes' || Object.is(x[k], y[k]));
  return same(a, b) && same(a.sizes, b.sizes);
}

/** Names the selected features; the arrival pulse runs when it changes. */
export function haloSelectionKey(inputs: FocusHaloInputs): string {
  const { selectedLineId, selectedShotId, selectedStationId, previewLineIds } = inputs;
  if (!selectedLineId && !selectedShotId && !selectedStationId && previewLineIds.length === 0) return '';
  return [selectedLineId, selectedShotId, selectedStationId, previewLineIds.join(',')].join('|');
}

const rgb = (css: string): HaloRgb => {
  const [r, g, b] = packCssColor(css);
  return [r / 255, g / 255, b / 255];
};

/** Whether the map canvas is light, by relative luminance. */
export function isLightCanvas(background: string): boolean {
  const [r, g, b] = rgb(background);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.5;
}

/** What the halo is drawn on: the theme's canvas, or imagery over it. */
export function haloCanvas(colors: MapThemeColors, imagery: boolean): HaloCanvas {
  if (imagery) return 'imagery';
  return isLightCanvas(colors.background) ? 'light' : 'dark';
}

/**
 * A highlight token as a glow. The tokens are tuned for thin strokes, and a
 * muted one (cave's) turns to mud when spread over a dark canvas, so this keeps
 * the hue and pushes saturation and lightness away from the canvas.
 */
export function haloAccent(token: string, canvas: HaloCanvas): HaloRgb {
  const channels = packCssColor(token).slice(0, 3);
  const hsl = hexToHSL(`#${channels.map((c) => c.toString(16).padStart(2, '0')).join('')}`);
  if (!hsl) return rgb(token);
  const s = hsl.s < 0.08 ? hsl.s : Math.max(hsl.s, 0.65);
  const l = canvas === 'light' ? Math.min(hsl.l, 0.36) : Math.min(Math.max(hsl.l, 0.62), 0.8);
  return rgb(hslToHex(hsl.h, s, l));
}

/** Gap and casing over imagery, whatever the theme: a theme's canvas color says
 *  nothing about a photo, and a dark and a light band next to each other show on
 *  any terrain. */
const IMAGERY_GAP: HaloRgb = [0.05, 0.05, 0.06];
const IMAGERY_CASING: HaloRgb = [1, 1, 1];

/** Off imagery the gap is the canvas color, so a feature keeps the contrast it
 *  has without a halo, and the selection's casing is the stroke color, which
 *  every theme defines against its canvas. The hover's casing is its accent, so
 *  the two never look alike even in a theme whose accents are nearly the same. */
function haloStyles(colors: MapThemeColors, canvas: HaloCanvas): Record<'selected' | 'hover' | 'snap', HaloStyle> {
  const imagery = canvas === 'imagery';
  const gap = imagery ? IMAGERY_GAP : rgb(colors.background);
  const casing = imagery ? IMAGERY_CASING : rgb(colors.strokeColor);
  const hover = haloAccent(colors.hoverHighlight, canvas);
  const quiet = { gap, casingPx: 1.5, rimPx: 0, glowPx: 5, glowAlpha: 0.45, pulses: false };
  return {
    selected: {
      gap,
      casing,
      accent: haloAccent(colors.selectHighlight, canvas),
      casingPx: 1.75,
      // A photo is busier than a flat canvas, so the accent has to be stronger there.
      rimPx: imagery ? 1.75 : 1.25,
      glowPx: 8,
      glowAlpha: imagery ? 0.95 : 0.55,
      pulses: true,
    },
    hover: { ...quiet, casing: hover, accent: hover },
    snap: { ...quiet, casing, accent: imagery ? haloAccent(colors.snapColor, canvas) : rgb(colors.snapColor) },
  };
}

function splitId(id: string): { lineId: number; index: number; featureId: number } | null {
  const [lineId, index] = id.split(':').map(Number);
  if (lineId === undefined || index === undefined || Number.isNaN(lineId) || Number.isNaN(index)) return null;
  return { lineId, index, featureId: lineId * FEATURE_ID_STRIDE + index };
}

/**
 * How wide the features really are on screen (CSS px), so each gap hugs what it
 * surrounds and never cuts into it. The survey layer draws a highlighted line at
 * its hover or selection size INSTEAD of the base size, hover first but never
 * thinner than the selection; the interact overlay then draws a focused shot or
 * station ON TOP of that.
 */
class DrawnSizes {
  private readonly hovered: ReadonlySet<number>;

  constructor(
    private readonly inputs: FocusHaloInputs,
    private readonly geo: SurveyGeometryIndex,
    private readonly selected: ReadonlySet<number>,
  ) {
    const hovered = new Set(inputs.hoveredSegmentLineIds.map(Number));
    if (inputs.hoveredLineId !== null) hovered.add(Number(inputs.hoveredLineId));
    this.hovered = hovered;
  }

  /** Gap radius around a line's stroke; `overlayWidth` = the overlay redraws it. */
  stroke(lineId: number, overlayWidth = 0): number {
    const { shotWidth, shotHover, shotSelected } = this.inputs.sizes;
    const hover = this.hovered.has(lineId) ? highlightSizeMul(shotWidth, shotHover, DEFAULT_SHOT_HOVER_WIDTH_MUL) : 0;
    const selected = this.selected.has(lineId)
      ? highlightSizeMul(shotWidth, shotSelected, DEFAULT_SHOT_SELECT_WIDTH_MUL)
      : 0;
    const drawn = shotWidth * (Math.max(hover, selected) || 1);
    return Math.max(drawn, overlayWidth) / 2 + STROKE_GAP_PX;
  }

  /** Gap radius around a station's marker; `overlayRadius` as above. 0 = the
   *  station is not drawn. */
  marker(lineId: number, stationIndex: number, overlayRadius = 0): number {
    const ref = { line_id: lineId, station_index: stationIndex };
    if (!this.inputs.stationsVisible) return overlayRadius > 0 ? overlayRadius + MARKER_GAP_PX : 0;
    const { stationRadius, stationStroke, stationHover, stationSelected } = this.inputs.sizes;
    let mul = this.geo.isZeroDatum(ref) ? 2 : 1;
    if (this.hovered.has(lineId)) {
      mul = highlightSizeMul(stationRadius, stationHover, DEFAULT_STATION_HOVER_SIZE_MUL);
    } else if (this.selected.has(lineId)) {
      mul = highlightSizeMul(stationRadius, stationSelected, DEFAULT_STATION_SELECT_SIZE_MUL);
    }
    return Math.max((stationRadius + stationStroke) * mul, overlayRadius) + MARKER_GAP_PX;
  }
}

type HaloShape = Pick<HaloGroup, 'segments' | 'points'>;

/** Resolves ids to outlined geometry, skipping whatever the map does not draw. */
class HaloGeometry {
  private readonly kinds: VisibleKinds;

  constructor(
    private readonly inputs: FocusHaloInputs,
    private readonly geo: SurveyGeometryIndex,
    private readonly sizes: DrawnSizes,
  ) {
    this.kinds = { jump: inputs.jumpsVisible, reference: inputs.referencesVisible };
  }

  private segment(
    lineId: number,
    shot: { shotId: number; index: number; from: [number, number]; to: [number, number] },
    overlayWidth?: number,
  ): HaloSegment {
    const { dragId, dragMovingShots } = this.inputs;
    const end = dragId === null ? undefined : dragMovingShots.get(`${lineId}:${shot.shotId}`);
    const both = end === 'both' || end === 'uniform';
    return {
      a: shot.from,
      b: shot.to,
      inner: this.sizes.stroke(lineId, overlayWidth),
      innerA: this.sizes.marker(lineId, shot.index),
      innerB: this.sizes.marker(lineId, shot.index + 1),
      moveA: both || end === 'from',
      moveB: both || end === 'to',
    };
  }

  /** A shot the overlay redraws `overlayWidth` wide. */
  shot(id: string | null, overlayWidth: number): HaloShape {
    const ref = id && this.inputs.shotsVisible ? splitId(id) : null;
    const shot = ref && this.geo.shotGeometry(ref.lineId, ref.index);
    if (!shot || !isKindVisible(shot.kindFlags, this.kinds)) return { segments: [], points: [] };
    return { segments: [this.segment(ref.lineId, { ...shot, shotId: ref.index }, overlayWidth)], points: [] };
  }

  /** A station, redrawn by the overlay with radius `overlayRadius` if given. */
  station(id: string | null, overlayRadius?: number, evenIfHidden = false): HaloShape {
    const none = { segments: [], points: [] };
    const ref = id && (this.inputs.stationsVisible || evenIfHidden) ? splitId(id) : null;
    if (!id || !ref) return none;
    const station = { line_id: ref.lineId, station_index: ref.index };
    if (!evenIfHidden && !this.geo.isStationDrawn(station, this.kinds)) return none;
    const center = this.geo.stationCoords(station);
    if (!center) return none;
    const inner = this.sizes.marker(ref.lineId, ref.index, overlayRadius);
    const move = this.inputs.dragId !== null && this.inputs.dragMovingStations.has(id);
    return { segments: [], points: [{ center, inner, move }] };
  }

  /** A whole line: its drawn shots, plus the drawn stations no shot reaches. */
  line(lineId: number): HaloShape {
    const { stations, shots } = this.geo.lineGeometry(lineId);
    const reached = new Set<number>();
    const segments: HaloSegment[] = [];
    for (const shot of this.inputs.shotsVisible ? shots : []) {
      if (!isKindVisible(shot.kindFlags, this.kinds)) continue;
      reached.add(shot.index).add(shot.index + 1);
      segments.push(this.segment(lineId, shot));
    }
    const points = stations
      .filter((s) => !reached.has(s.stationIndex))
      .flatMap((s) => this.station(`${lineId}:${s.stationIndex}`).points);
    return { segments, points };
  }
}

/** The halo groups for the current interaction state, bottom to top. */
export function buildHaloGroups(inputs: FocusHaloInputs): HaloGroup[] {
  if (!inputs.geoIndex) return [];
  const { sizes, selectedShotId, hoveredShotId, selectedStationId, hoveredStationId } = inputs;
  const selectedLines = new Set<number>(inputs.previewLineIds);
  if (inputs.selectedLineId !== null) selectedLines.add(Number(inputs.selectedLineId));
  const geo = new HaloGeometry(inputs, inputs.geoIndex, new DrawnSizes(inputs, inputs.geoIndex, selectedLines));
  const styles = haloStyles(inputs.themeColors, haloCanvas(inputs.themeColors, inputs.imagery));
  const groups: HaloGroup[] = [];
  const add = (style: HaloStyle, shapes: readonly HaloShape[]): void => {
    const segments = shapes.flatMap((s) => s.segments);
    const points = shapes.flatMap((s) => s.points);
    if (segments.length + points.length > 0) groups.push({ segments, points, style });
  };
  /** Hover feedback of a shot / station, which a feature a move tool locked does not give. */
  const showsHover = (id: string | null, immovable: ReadonlySet<number>): boolean => {
    const ref = id ? splitId(id) : null;
    return ref !== null && !inputs.anchoredLineIds.has(ref.lineId) && !immovable.has(ref.featureId);
  };
  const shotHovers = showsHover(hoveredShotId, inputs.immovableShotIds);
  const stationHovers = showsHover(hoveredStationId, inputs.immovableStationIds);
  const selectedRadius = sizes.stationSelected + SELECTED_RING_PX;
  const hoverRadius = sizes.stationHover + HOVER_RING_PX;

  add(styles.selected, [...selectedLines].map((id) => geo.line(id)));
  // Hover: a feature that is already selected keeps the stronger halo. Lines go
  // below the single features, which would otherwise vanish in a line's gap.
  const hoveredLine = inputs.hoveredLineId === null ? null : Number(inputs.hoveredLineId);
  if (hoveredLine !== null && !selectedLines.has(hoveredLine) && !inputs.anchoredLineIds.has(hoveredLine)) {
    add(styles.hover, [geo.line(hoveredLine)]);
  }

  const bothShot = shotHovers && selectedShotId === hoveredShotId;
  add(styles.selected, [geo.shot(selectedShotId, Math.max(sizes.shotSelected, bothShot ? sizes.shotHover : 0))]);
  const bothStation = stationHovers && selectedStationId === hoveredStationId;
  add({ ...styles.selected, glowPx: STATION_GLOW_PX }, [
    geo.station(selectedStationId, bothStation ? hoverRadius : selectedRadius),
  ]);
  if (shotHovers && !bothShot) add(styles.hover, [geo.shot(hoveredShotId, sizes.shotHover)]);
  if (stationHovers && !bothStation) add(styles.hover, [geo.station(hoveredStationId, hoverRadius)]);

  // Snap targets and dialog previews show even while stations are hidden, like
  // the marker drawn on them.
  const snapIds = new Set(inputs.highlightedStationIds);
  if (inputs.snappedStationId) snapIds.add(inputs.snappedStationId);
  add(styles.snap, [...snapIds].map((id) => geo.station(id, sizes.stationRadius + SNAP_EXTRA_PX, true)));
  return groups;
}

/** Everything the halo layer draws, or null for nothing. */
export function buildFocusHalo(inputs: FocusHaloInputs): FocusHaloRenderData | null {
  const groups = buildHaloGroups(inputs);
  if (groups.length === 0) return null;
  return {
    buffers: buildFocusHaloBuffers(groups),
    dpr: inputs.dpr,
    canvas: haloCanvas(inputs.themeColors, inputs.imagery),
  };
}
