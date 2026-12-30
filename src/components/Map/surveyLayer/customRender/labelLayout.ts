/**
 * Per-string text shaping + em-based anchor/offset layout (#customRender labels,
 * Phase 1).
 *
 * PURE (no GL, no DOM beyond the injected {@link GlyphAtlas}): turns one label
 * string into a set of per-glyph quads whose corner offsets are expressed in EM
 * relative to the label's geographic anchor. The GL layer later multiplies these
 * em offsets by the per-kind rendered text size to get screen px (so one shaping
 * pass at 1 em is correct across all zooms - max-width, anchoring and offsets are
 * all size-independent em constants, matching MapLibre semantics, §2 of design).
 *
 * SHAPING: left-to-right, per-character advance summation (no kerning, no
 * contextual shaping) - exactly how MapLibre lays out its own glyph runs, so
 * matching it is both simpler and closer to current behavior than a real shaper.
 * Advances/bearings come from the atlas glyph metrics (24 px raster space),
 * divided by the raster em to get em.
 *
 * WRAP: comments (the two kinds with `text-max-width: 12`) greedily break on
 * whitespace at 12 em; a single word longer than the max gets its own line (no
 * mid-word break - a close-enough approximation of MapLibre's ideal-break, §2).
 * All other kinds are single-line.
 *
 * ANCHOR / OFFSET: each kind has a MapLibre `text-anchor` + `text-offset` (em).
 * We reproduce them in an em coordinate frame with +x RIGHT, +y DOWN (MapLibre's
 * text convention), then negate y when emitting so the shader sees +y UP (its
 * screen-offset convention). The block's top-left is placed from the anchor's
 * horizontal/vertical alignment + the offset; each line is aligned within the
 * block per the horizontal anchor.
 */
import { LABEL_KIND, LABEL_KIND_COUNT, type LabelKind } from './labelShaders';
import { SDF_FONT_SIZE, type GlyphAtlas } from './glyphAtlas';

/** MapLibre default text line height, in em. */
export const LINE_HEIGHT_EM = 1.2;
/** Baseline position within a line box, in em from the line top. ~0.9 places the
 *  baseline near the bottom of the 1.2 em box (leaving room for descenders), so
 *  cap/digit ink tops sit near the block top. An approximation (the design
 *  reserves pixel-exact vertical placement for visual QA), tuned to read right
 *  for the digit/caps-heavy label charset. */
export const ASCENT_EM = 0.9;
/** Comment wrap width, in em (`text-max-width: 12`). */
export const COMMENT_MAX_WIDTH_EM = 12;

/** Horizontal / vertical anchor alignment (the two axes of MapLibre `text-anchor`). */
type HAlign = 'left' | 'center' | 'right';
type VAlign = 'top' | 'center' | 'bottom';

/** Per-kind layout: MapLibre `text-anchor` (split into the two axes),
 *  `text-offset` (em, +x right / +y down), and wrap width (Infinity = no wrap). */
export interface KindLayout {
  h: HAlign;
  v: VAlign;
  offsetEm: readonly [number, number];
  maxWidthEm: number;
}

/**
 * Per-kind anchor + offset + wrap, mirroring the 5 stock symbol layers exactly
 * (see the parity inventory):
 *   - shot label:     anchor 'top',         offset [0, 0.5]
 *   - station label:  anchor 'bottom-left',  offset [0.8, -0.8]
 *   - line name:   anchor 'bottom',       offset [0, -1.2]
 *   - comments:       anchor 'top',          offset [0, 1.5], max-width 12
 *   - errors:         anchor 'bottom',       offset [0, -0.4]
 */
export const LABEL_KIND_LAYOUT: Record<LabelKind, KindLayout> = {
  [LABEL_KIND.SHOT_LABEL]: { h: 'center', v: 'top', offsetEm: [0, 0.5], maxWidthEm: Infinity },
  [LABEL_KIND.STATION_LABEL]: { h: 'left', v: 'bottom', offsetEm: [0.8, -0.8], maxWidthEm: Infinity },
  [LABEL_KIND.LINE_NAME]: { h: 'center', v: 'bottom', offsetEm: [0, -1.2], maxWidthEm: Infinity },
  [LABEL_KIND.STATION_COMMENT]: { h: 'center', v: 'top', offsetEm: [0, 1.5], maxWidthEm: COMMENT_MAX_WIDTH_EM },
  [LABEL_KIND.SHOT_COMMENT]: { h: 'center', v: 'top', offsetEm: [0, 1.5], maxWidthEm: COMMENT_MAX_WIDTH_EM },
  // Errors labels sit ABOVE their point, so a shot's Errors label and its
  // Shot data label (below) can both show. One line, never wrapped: a wrap
  // would split "Δaz" from its value.
  [LABEL_KIND.SHOT_ERROR]: { h: 'center', v: 'bottom', offsetEm: [0, -0.4], maxWidthEm: Infinity },
  [LABEL_KIND.CLOSURE_ERROR]: { h: 'center', v: 'bottom', offsetEm: [0, -0.4], maxWidthEm: Infinity },
};

/**
 * One shaped glyph quad. Corner offsets are in EM relative to the label anchor,
 * with +x right and +y UP (the shader convention). `xL < xR`, `yTop > yBot`.
 * `ax,ay,aw,ah` are the glyph's atlas PIXEL rect; whitespace produces no
 * {@link ShapedGlyph} at all (it only advances the pen).
 */
export interface ShapedGlyph {
  xL: number;
  xR: number;
  yTop: number;
  yBot: number;
  ax: number;
  ay: number;
  aw: number;
  ah: number;
}

/** A fully shaped label: its glyph quads (possibly across several wrapped lines)
 *  in anchored em. `glyphCount === glyphs.length` (a convenience for buffer
 *  sizing). Empty text -> zero glyphs. */
export interface ShapedLabel {
  glyphCount: number;
  glyphs: ShapedGlyph[];
}

/** Axis-aligned em extent of a shaped label, anchor-relative, +x right / +y UP
 *  (the shader convention): the tight bounding box over every glyph quad corner.
 *  Consumed by collision (`labelCollide.ts`) to size a label's screen AABB -
 *  `extent * text-size-px (+ halo)` is the placed box. `null` for an empty /
 *  whitespace-only label (no ink → no box → never a collision candidate). */
export interface ExtentEm {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** Tight em bounding box over a shaped label's glyph corners (see {@link ExtentEm}).
 *  Returns `null` when the label produced no glyph quads. */
export function shapedExtent(shaped: ShapedLabel): ExtentEm | null {
  const { glyphs } = shaped;
  if (glyphs.length === 0) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const g of glyphs) {
    if (g.xL < minX) minX = g.xL;
    if (g.xR > maxX) maxX = g.xR;
    if (g.yBot < minY) minY = g.yBot;
    if (g.yTop > maxY) maxY = g.yTop;
  }
  return { minX, maxX, minY, maxY };
}

/** Split text into wrapped lines. Non-wrapping kinds return a single line; the
 *  wrapping (comment) kinds honor authored `\n` as HARD line breaks (comments are
 *  edited in textareas), then greedily width-wrap each hard line independently at
 *  `maxWidthEm`, so a multi-line comment renders on separate lines like the stock
 *  MapLibre label instead of collapsing to one. Within a hard line, words break on
 *  whitespace runs, measured by glyph-advance sum; a word wider than the max gets
 *  its own line (no mid-word break).
 *
 *  An INTERIOR blank hard line (an authored empty line, e.g. `heading\n\nbody`)
 *  contributes one empty visual line, preserving the paragraph break's height the
 *  way stock MapLibre does. The exception is a WHOLLY empty / whitespace-only
 *  comment (a single blank hard line): it produces no lines at all, matching the
 *  empty-label contract (`shapeLabel` -> zero glyphs, `shapedExtent` -> null). */
export function wrapIntoLines(text: string, maxWidthEm: number, atlas: GlyphAtlas): string[] {
  if (!Number.isFinite(maxWidthEm)) return [text];
  const hardLines = text.split('\n');
  const lines: string[] = [];
  for (const hardLine of hardLines) {
    const before = lines.length;
    wrapHardLine(hardLine, maxWidthEm, atlas, lines);
    // A hard line that emitted nothing is an authored blank line. Keep it as one
    // empty visual line so the blank row's height survives -- UNLESS the entire
    // comment is that single blank line, which must stay ink-free (no lines).
    if (lines.length === before && hardLines.length > 1) lines.push('');
  }
  return lines;
}

/** Greedily width-wrap ONE hard line (no embedded `\n`), appending each visual
 *  line to `out`. A blank / whitespace-only hard line contributes nothing (it has
 *  no ink), matching the pre-hard-break behavior for empty input. */
function wrapHardLine(text: string, maxWidthEm: number, atlas: GlyphAtlas, out: string[]): void {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) return;
  const spaceEm = advanceEm(' ', atlas);
  let current = words[0]!;
  let currentWidth = lineWidthEm(current, atlas);
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    const wordWidth = lineWidthEm(word, atlas);
    if (currentWidth + spaceEm + wordWidth <= maxWidthEm) {
      current += ' ' + word;
      currentWidth += spaceEm + wordWidth;
    } else {
      out.push(current);
      current = word;
      currentWidth = wordWidth;
    }
  }
  out.push(current);
}

/** Em advance of a single character (its glyph advance / raster em). */
function advanceEm(char: string, atlas: GlyphAtlas): number {
  return atlas.getGlyph(char).advance / SDF_FONT_SIZE;
}

/** Total em width of a line = sum of its glyph advances. */
export function lineWidthEm(line: string, atlas: GlyphAtlas): number {
  let w = 0;
  for (const ch of line) w += advanceEm(ch, atlas);
  return w;
}

/** Left edge (em) of a line given its width + the block's horizontal anchor +
 *  the x offset. Independent of the block width: for center/right the line is
 *  aligned on the offset x directly. */
function lineLeftEm(h: HAlign, lineWidth: number, offsetX: number): number {
  if (h === 'left') return offsetX;
  if (h === 'center') return offsetX - lineWidth / 2;
  return offsetX - lineWidth; // right
}

/** Top edge (em, +down) of the whole text block given its height + the block's
 *  vertical anchor + the y offset. */
function blockTopEm(v: VAlign, blockHeight: number, offsetY: number): number {
  if (v === 'top') return offsetY;
  if (v === 'center') return offsetY - blockHeight / 2;
  return offsetY - blockHeight; // bottom
}

/**
 * Shape one label string of a given kind into per-glyph quads. Reads glyph
 * metrics from `atlas` (rasterizing + caching lazily). Empty / whitespace-only
 * text yields an empty {@link ShapedLabel}.
 */
export function shapeLabel(text: string, kind: LabelKind, atlas: GlyphAtlas): ShapedLabel {
  const layout = LABEL_KIND_LAYOUT[kind];
  const lines = wrapIntoLines(text, layout.maxWidthEm, atlas);
  const glyphs: ShapedGlyph[] = [];
  if (lines.length === 0) return { glyphCount: 0, glyphs };

  const [offsetX, offsetY] = layout.offsetEm;
  const blockHeight = lines.length * LINE_HEIGHT_EM;
  const top = blockTopEm(layout.v, blockHeight, offsetY);

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    const lineW = lineWidthEm(line, atlas);
    const left = lineLeftEm(layout.h, lineW, offsetX);
    // Baseline of this line, in em (+down from the anchor).
    const baseY = top + ASCENT_EM + li * LINE_HEIGHT_EM;
    let penEm = left;
    for (const ch of line) {
      const g = atlas.getGlyph(ch);
      if (g.width > 0 && g.height > 0) {
        const xL = penEm + g.left / SDF_FONT_SIZE;
        const xR = xL + g.width / SDF_FONT_SIZE;
        // Bitmap top is `g.top` em ABOVE the baseline; convert +down -> +up (negate).
        const yTopDown = baseY - g.top / SDF_FONT_SIZE;
        const yBotDown = yTopDown + g.height / SDF_FONT_SIZE;
        glyphs.push({
          xL,
          xR,
          yTop: -yTopDown,
          yBot: -yBotDown,
          ax: g.ax,
          ay: g.ay,
          aw: g.aw,
          ah: g.ah,
        });
      }
      penEm += g.advance / SDF_FONT_SIZE;
    }
  }
  return { glyphCount: glyphs.length, glyphs };
}

/** Bound retained shapes independently of the size of the current view. */
export const SHAPE_CACHE_CEILING = 100_000;

interface MemoEntry {
  shape: ShapedLabel;
  pass: number;
}

/** Repeated large builds can reuse the same shapes without touching LRU
 *  order. Each pass gets the full budget even if the viewport changes. */
class OversizedShapeCache {
  private readonly byKind = Array.from({ length: LABEL_KIND_COUNT }, () => new Map<string, MemoEntry>());
  private pass = 0;
  private used = 0;
  size = 0;

  beginPass(): void {
    this.pass++;
    this.used = 0;
  }

  get(kind: LabelKind, text: string, atlas: GlyphAtlas): ShapedLabel {
    const hit = this.byKind[kind]!.get(text);
    if (hit) {
      if (hit.pass !== this.pass) {
        hit.pass = this.pass;
        this.used++;
      }
      return hit.shape;
    }
    const shape = shapeLabel(text, kind, atlas);
    if (this.used === SHAPE_CACHE_CEILING) return shape;
    if (this.size === SHAPE_CACHE_CEILING) this.discardUnused();
    this.byKind[kind]!.set(text, { shape, pass: this.pass });
    this.size++;
    this.used++;
    return shape;
  }

  /** At most once per pass, reclaim slots still held by earlier passes.
   *  Once all slots belong to this pass, misses bypass the cache. */
  private discardUnused(): void {
    for (let k = 0; k < this.byKind.length; k++) {
      const keep = new Map<string, MemoEntry>();
      if (this.used > 0) {
        for (const [text, entry] of this.byKind[k]!) {
          if (entry.pass === this.pass) keep.set(text, entry);
        }
      }
      this.byKind[k] = keep;
    }
    this.size = this.used;
  }
}

/**
 * LRU of immutable shapes keyed by (kind, text). Glyph atlas pixel origins
 * stay fixed when the atlas grows. Oversized builds share repeated shapes
 * within a pass, stopping inserts at the ceiling to avoid eviction churn.
 */
export class ShapeCache {
  private readonly entries = new Map<string, ShapedLabel>();
  private readonly floor: number;
  private max: number;
  private oversized: OversizedShapeCache | null = null;
  private oldest: IterableIterator<string> | null = null;

  /** @param max Cap on cached labels, and the least {@link fit} sets. */
  constructor(max = 20000) {
    this.floor = Math.max(1, Math.min(max, SHAPE_CACHE_CEILING));
    this.max = this.floor;
  }

  /** Give each oversized pass the full capacity for its own working set. */
  fit(count: number): void {
    this.oldest = null;
    this.max = Math.max(this.floor, Math.min(count, SHAPE_CACHE_CEILING));
    if (count > SHAPE_CACHE_CEILING) {
      this.entries.clear();
      this.oversized ??= new OversizedShapeCache();
      this.oversized.beginPass();
      return;
    }
    this.oversized = null;
    for (const key of this.entries.keys()) {
      if (this.entries.size <= this.max) break;
      this.entries.delete(key);
    }
  }

  /** Shaped label for `(kind, text)` - cached across builds, shaping on a miss. */
  get(kind: LabelKind, text: string, atlas: GlyphAtlas): ShapedLabel {
    if (this.oversized) return this.oversized.get(kind, text, atlas);
    const key = `${kind}\0${text}`;
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      // LRU touch: re-insert so it becomes the newest (Map keeps insertion order).
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit;
    }
    const shaped = shapeLabel(text, kind, atlas);
    this.entries.set(key, shaped);
    if (this.entries.size > this.max) {
      // A pan can replace the whole working set even below the ceiling.
      // A live iterator skips deleted keys once and follows LRU touches.
      this.oldest ??= this.entries.keys();
      const oldest = this.oldest.next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return shaped;
  }

  /** Drop all cached shapes (e.g. after an atlas reset). */
  clear(): void {
    this.oldest = null;
    if (this.oversized) this.oversized = new OversizedShapeCache();
    this.entries.clear();
  }

  /** Current cached entry count (for tests / diagnostics). */
  get size(): number {
    return this.oversized?.size ?? this.entries.size;
  }
}
