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
import type { FocusHaloRenderData } from './customRender/focusHaloLayer';
import {
  buildFocusHaloBuffers,
  type HaloGroup,
  type HaloPoint,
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

/** Space between the feature's edge and the casing. */
const GAP_PX = 1.5;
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

/**
 * A highlight token as a glow. The tokens are tuned for thin strokes, and a
 * muted one (cave's) turns to mud when spread over a dark canvas, so this keeps
 * the hue and pushes saturation and lightness away from the canvas.
 */
export function haloAccent(token: string, lightCanvas: boolean): HaloRgb {
  const channels = packCssColor(token).slice(0, 3);
  const hsl = hexToHSL(`#${channels.map((c) => c.toString(16).padStart(2, '0')).join('')}`);
  if (!hsl) return rgb(token);
  const s = hsl.s < 0.08 ? hsl.s : Math.max(hsl.s, 0.65);
  const l = lightCanvas ? Math.min(hsl.l, 0.36) : Math.min(Math.max(hsl.l, 0.62), 0.8);
  return rgb(hslToHex(hsl.h, s, l));
}

/** The gap is the canvas color, so a feature keeps the contrast it has without
 *  a halo. The selection's casing is the stroke color, which every theme defines
 *  against its canvas; the hover's is its accent, so the two never look alike
 *  even in a theme whose accents are nearly the same. */
function haloStyles(colors: MapThemeColors): Record<'selected' | 'hover' | 'snap', Omit<HaloStyle, 'innerPx'>> {
  const light = isLightCanvas(colors.background);
  const gap = rgb(colors.background);
  const hover = haloAccent(colors.hoverHighlight, light);
  const quiet = { gap, casingPx: 1.5, glowPx: 5, glowAlpha: 0.45, pulses: false };
  return {
    selected: {
      gap,
      casing: rgb(colors.strokeColor),
      glow: haloAccent(colors.selectHighlight, light),
      casingPx: 2,
      glowPx: 9,
      glowAlpha: 0.6,
      pulses: true,
    },
    hover: { ...quiet, casing: hover, glow: hover },
    snap: { ...quiet, casing: rgb(colors.strokeColor), glow: rgb(colors.snapColor) },
  };
}

function splitId(id: string): { lineId: number; index: number; featureId: number } | null {
  const [lineId, index] = id.split(':').map(Number);
  if (lineId === undefined || index === undefined || Number.isNaN(lineId) || Number.isNaN(index)) return null;
  return { lineId, index, featureId: lineId * FEATURE_ID_STRIDE + index };
}

/** Resolves ids to outlined geometry, skipping whatever the map does not draw. */
class HaloGeometry {
  private readonly kinds: VisibleKinds;

  constructor(
    private readonly inputs: FocusHaloInputs,
    private readonly geo: SurveyGeometryIndex,
  ) {
    this.kinds = { jump: inputs.jumpsVisible, reference: inputs.referencesVisible };
  }

  private segment(id: string, from: [number, number], to: [number, number]): HaloSegment {
    const end = this.inputs.dragId === null ? undefined : this.inputs.dragMovingShots.get(id);
    const both = end === 'both' || end === 'uniform';
    return { a: from, b: to, moveA: both || end === 'from', moveB: both || end === 'to' };
  }

  private point(id: string, center: [number, number]): HaloPoint {
    return { center, move: this.inputs.dragId !== null && this.inputs.dragMovingStations.has(id) };
  }

  shot(id: string | null): HaloSegment[] {
    const ref = id && this.inputs.shotsVisible ? splitId(id) : null;
    const shot = ref && this.geo.shotGeometry(ref.lineId, ref.index);
    if (!id || !shot || !isKindVisible(shot.kindFlags, this.kinds)) return [];
    return [this.segment(id, shot.from, shot.to)];
  }

  station(id: string | null, evenIfHidden = false): HaloPoint[] {
    const ref = id && (this.inputs.stationsVisible || evenIfHidden) ? splitId(id) : null;
    if (!id || !ref) return [];
    const station = { line_id: ref.lineId, station_index: ref.index };
    if (!evenIfHidden && !this.geo.isStationDrawn(station, this.kinds)) return [];
    const center = this.geo.stationCoords(station);
    return center ? [this.point(id, center)] : [];
  }

  /** A whole line: its drawn shots, plus the drawn stations no shot reaches. */
  line(lineId: number): Pick<HaloGroup, 'segments' | 'points'> {
    const { stations, shots } = this.geo.lineGeometry(lineId);
    const reached = new Set<number>();
    const segments: HaloSegment[] = [];
    for (const shot of this.inputs.shotsVisible ? shots : []) {
      if (!isKindVisible(shot.kindFlags, this.kinds)) continue;
      reached.add(shot.index).add(shot.index + 1);
      segments.push(this.segment(`${lineId}:${shot.shotId}`, shot.from, shot.to));
    }
    const points = stations
      .filter((s) => !reached.has(s.stationIndex))
      .flatMap((s) => this.station(`${lineId}:${s.stationIndex}`));
    return { segments, points };
  }
}

/**
 * How far the features really reach on screen (CSS px from their center), so the
 * gap always clears them. The survey layer draws a highlighted line at its hover
 * or selection size INSTEAD of the base size, hover first; the interact overlay
 * then draws a focused shot or station ON TOP of that.
 */
class DrawnExtent {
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

  private byLevel(lineId: number, hover: number, selected: number, plain: number): number {
    if (this.hovered.has(lineId)) return hover;
    return this.selected.has(lineId) ? selected : plain;
  }

  private marker(lineId: number, zeroDatum = false): number {
    if (!this.inputs.stationsVisible) return 0;
    const { stationRadius, stationStroke, stationHover, stationSelected } = this.inputs.sizes;
    const mul = this.byLevel(
      lineId,
      highlightSizeMul(stationRadius, stationHover, DEFAULT_STATION_HOVER_SIZE_MUL),
      highlightSizeMul(stationRadius, stationSelected, DEFAULT_STATION_SELECT_SIZE_MUL),
      zeroDatum ? 2 : 1,
    );
    return (stationRadius + stationStroke) * mul;
  }

  /** A line's path, around its station markers and not just its stroke. */
  line(lineId: number): number {
    const { shotWidth, shotHover, shotSelected } = this.inputs.sizes;
    const mul = this.byLevel(
      lineId,
      highlightSizeMul(shotWidth, shotHover, DEFAULT_SHOT_HOVER_WIDTH_MUL),
      highlightSizeMul(shotWidth, shotSelected, DEFAULT_SHOT_SELECT_WIDTH_MUL),
      1,
    );
    return Math.max((shotWidth * mul) / 2, this.marker(lineId));
  }

  /** A shot the overlay redraws `overlayWidth` wide. */
  shot(id: string | null, overlayWidth: number): number {
    const ref = id ? splitId(id) : null;
    return Math.max(overlayWidth / 2, ref ? this.line(ref.lineId) : 0);
  }

  /** A station the overlay redraws with radius `overlayRadius`. */
  station(id: string | null, overlayRadius: number): number {
    const ref = id ? splitId(id) : null;
    if (!ref) return overlayRadius;
    const zeroDatum = this.geo.isZeroDatum({ line_id: ref.lineId, station_index: ref.index });
    return Math.max(overlayRadius, this.marker(ref.lineId, zeroDatum));
  }
}

/** The halo groups for the current interaction state, bottom to top. */
export function buildHaloGroups(inputs: FocusHaloInputs): HaloGroup[] {
  if (!inputs.geoIndex) return [];
  const geo = new HaloGeometry(inputs, inputs.geoIndex);
  const { sizes, selectedShotId, hoveredShotId, selectedStationId, hoveredStationId } = inputs;
  const styles = haloStyles(inputs.themeColors);
  const groups: HaloGroup[] = [];
  const add = (
    style: Omit<HaloStyle, 'innerPx'>,
    extent: number,
    { segments = [], points = [] }: Partial<Pick<HaloGroup, 'segments' | 'points'>>,
  ): void => {
    if (segments.length + points.length === 0) return;
    groups.push({ segments, points, style: { ...style, innerPx: extent + GAP_PX } });
  };

  const selectedLines = new Set<number>(inputs.previewLineIds);
  if (inputs.selectedLineId !== null) selectedLines.add(Number(inputs.selectedLineId));
  const extent = new DrawnExtent(inputs, inputs.geoIndex, selectedLines);
  const addLines = (style: Omit<HaloStyle, 'innerPx'>, ids: readonly number[]): void => {
    const parts = ids.map((id) => geo.line(id));
    add(style, ids.reduce((max, id) => Math.max(max, extent.line(id)), 0), {
      segments: parts.flatMap((p) => p.segments),
      points: parts.flatMap((p) => p.points),
    });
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

  addLines(styles.selected, [...selectedLines]);
  // Hover: a feature that is already selected keeps the stronger halo. Lines go
  // below the single features, which would otherwise vanish in a line's gap.
  const hoveredLine = inputs.hoveredLineId === null ? null : Number(inputs.hoveredLineId);
  if (hoveredLine !== null && !selectedLines.has(hoveredLine) && !inputs.anchoredLineIds.has(hoveredLine)) {
    addLines(styles.hover, [hoveredLine]);
  }

  const shotWidth = shotHovers && selectedShotId === hoveredShotId ? sizes.shotHover : sizes.shotSelected;
  add(styles.selected, extent.shot(selectedShotId, shotWidth), { segments: geo.shot(selectedShotId) });
  const radius = stationHovers && selectedStationId === hoveredStationId ? hoverRadius : selectedRadius;
  add(
    { ...styles.selected, glowPx: STATION_GLOW_PX },
    extent.station(selectedStationId, radius),
    { points: geo.station(selectedStationId) },
  );
  if (shotHovers && hoveredShotId !== selectedShotId) {
    add(styles.hover, extent.shot(hoveredShotId, sizes.shotHover), { segments: geo.shot(hoveredShotId) });
  }
  if (stationHovers && hoveredStationId !== selectedStationId) {
    add(styles.hover, extent.station(hoveredStationId, hoverRadius), { points: geo.station(hoveredStationId) });
  }

  // Snap targets and dialog previews show even while stations are hidden, like
  // the marker drawn on them.
  const snapIds = new Set(inputs.highlightedStationIds);
  if (inputs.snappedStationId) snapIds.add(inputs.snappedStationId);
  const snapRadius = sizes.stationRadius + SNAP_EXTRA_PX;
  add(styles.snap, [...snapIds].reduce((max, id) => Math.max(max, extent.station(id, snapRadius)), 0), {
    points: [...snapIds].flatMap((id) => geo.station(id, true)),
  });
  return groups;
}

/** Everything the halo layer draws, or null for nothing. */
export function buildFocusHalo(inputs: FocusHaloInputs): FocusHaloRenderData | null {
  const groups = buildHaloGroups(inputs);
  if (groups.length === 0) return null;
  return {
    buffers: buildFocusHaloBuffers(groups),
    dpr: inputs.dpr,
    lightCanvas: isLightCanvas(inputs.themeColors.background),
  };
}
