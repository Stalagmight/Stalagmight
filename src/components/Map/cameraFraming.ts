/**
 * Camera moves that end where they were aimed, in a map pane that changes size.
 *
 * MapLibre aims an animated move at the pixel that is the map's centre when the
 * move starts, and learns of a new container size later, from its own throttled
 * ResizeObserver. A move started as a pane opens would therefore end on the
 * centre of the old size, often outside the new one. `frame` sizes the map
 * first, then repeats the move for as long as the layout it was started with is
 * still settling. Every other resize goes through `shiftToKeep`, so it cannot
 * push the selection off the map. See docs/map-renderer.md, "Camera moves".
 */
import type * as maplibregl from 'maplibre-gl';

export type LngLatPair = [number, number];
/** Something on the map, as runs of connected points: one point for a station, one
 *  run for a shot, and for a line one run per stretch drawn without a gap. */
export type MapPath = readonly (readonly LngLatPair[])[];
type Size = readonly [width: number, height: number];
interface Px {
  x: number;
  y: number;
}
type PxPath = readonly (readonly Px[])[];

/** Room (px) kept between something shown on the map and the map's edge: enough
 *  for a station's ring and an endpoint label, even in the narrow Data pane. */
export const EDGE_ROOM_PX = 56;

/** A camera move, run again with the time it has left when the map is resized
 *  under it. Anything read from the live camera must be read before `frame`. */
export type FramedMove = (durationMs: number) => void;

/** What a resize must not push off the map. */
export interface KeptOnScreen {
  path: MapPath;
  /** Frames all of `path` again, for a path the new size is too small for at
   *  this zoom. Without it, the part nearest the centre is kept. */
  refit?: () => void;
}

/** How far out a point is, as a fraction of the way from the centre to the edge. */
const spread = (p: Px, [w, h]: Size) => Math.max(Math.abs(p.x) / (w / 2), Math.abs(p.y) / (h / 2));

const inside = (p: Px, [w, h]: Size, room = 0) => Math.abs(p.x) <= w / 2 - room && Math.abs(p.y) <= h / 2 - room;

function boxOf(path: PxPath): { min: Px; max: Px } {
  const min = { x: Infinity, y: Infinity };
  const max = { x: -Infinity, y: -Infinity };
  for (const run of path) {
    for (const { x, y } of run) {
      min.x = Math.min(min.x, x);
      min.y = Math.min(min.y, y);
      max.x = Math.max(max.x, x);
      max.y = Math.max(max.y, y);
    }
  }
  return { min, max };
}

/** The point of the path that shows first in a map of `size` growing from its
 *  centre (the origin): the path is on screen exactly when this point is. */
export function nearestToCentre(path: PxPath, size: Size): Px {
  let best = { x: Infinity, y: Infinity };
  const consider = (p: Px) => {
    if (spread(p, size) < spread(best, size)) best = p;
  };
  const [w, h] = size;
  for (const run of path) {
    run.forEach((b, i) => {
      consider(b);
      const a = run[i - 1];
      if (!a) return;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      // `spread` is convex along a segment, and turns only on an axis or a diagonal.
      for (const t of [
        -a.x / dx,
        -a.y / dy,
        (a.y * w - a.x * h) / (dx * h - dy * w),
        -(a.y * w + a.x * h) / (dx * h + dy * w),
      ]) {
        if (t > 0 && t < 1) consider({ x: a.x + t * dx, y: a.y + t * dy });
      }
    });
  }
  return best;
}

/** One axis of `shiftToKeep` for the span `lo`..`hi`; null when it does not fit. */
function axisShift(lo: number, hi: number, from: number, to: number): number | null {
  // Never ask for more room than the span had before the resize.
  const max = to / 2 - Math.min(EDGE_ROOM_PX, from / 2 - hi);
  const min = -(to / 2 - Math.min(EDGE_ROOM_PX, from / 2 + lo));
  if (hi - lo > max - min) return null;
  if (hi > max) return hi - max;
  return lo < min ? lo - min : 0;
}

/**
 * How far (px) to pan so that a resize of the map `from` -> `to` crops nothing
 * of `path` that was on screen. `path` is relative to the map's centre, which a
 * resize leaves where it is. A path that was all on screen stays so; when it is
 * too big for that, it is 'refit' if it can be, and keeps the part nearest the
 * centre if not, like a path that was only partly on screen. One that was off
 * screen is left alone.
 */
export function shiftToKeep(path: PxPath, from: Size, to: Size, canRefit = false): Px | 'refit' {
  if (path.length > 0 && path.every((run) => run.every((p) => inside(p, from)))) {
    const { min, max } = boxOf(path);
    const x = axisShift(min.x, max.x, from[0], to[0]);
    const y = axisShift(min.y, max.y, from[1], to[1]);
    if (x !== null && y !== null) return { x, y };
    if (canRefit) return 'refit';
  }
  const p = nearestToCentre(path, from);
  if (!inside(p, from)) return { x: 0, y: 0 };
  return { x: axisShift(p.x, p.x, from[0], to[0]) ?? p.x, y: axisShift(p.y, p.y, from[1], to[1]) ?? p.y };
}

interface Held {
  move: FramedMove;
  /** When the move's animation ends (`performance.now()`). */
  endsAt: number;
  /** The camera the move ended on; null while it is still running. */
  landed: { lng: number; lat: number; zoom: number } | null;
  /** The user has pressed something since: let go once the move has ended. */
  letGo: boolean;
  /** What to do once the move has ended, if nothing takes the camera first. */
  next?: (() => void) | undefined;
}

/** Asked at each resize. */
interface FramingSources {
  /** What must stay on screen (null: nothing). */
  kept: () => KeptOnScreen | null;
  /** The map is laid out but covered, at a size the user does not see. */
  hidden: () => boolean;
}

export class CameraFraming {
  private held: Held | null = null;
  private size: Size;
  /** The size the user last saw the map at. */
  private seen: Size;
  /** Set while this class drives the map itself, whose events it then ignores. */
  private driving = false;

  constructor(
    private readonly map: maplibregl.Map,
    private readonly sources: FramingSources,
  ) {
    this.size = this.containerSize();
    this.seen = this.size;
    map.on('resize', this.onResize);
    map.on('moveend', this.onMoveEnd);
    window.addEventListener('pointerdown', this.onInput, true);
    window.addEventListener('keydown', this.onInput, true);
  }

  /** The map's own listeners go with the map. */
  dispose(): void {
    this.held = null;
    window.removeEventListener('pointerdown', this.onInput, true);
    window.removeEventListener('keydown', this.onInput, true);
  }

  /**
   * Run `move` in the map's real size, and keep its result framed until the
   * user does something else or another move takes the camera: a pane or dock
   * that is still sliding belongs to the action that asked for the move.
   */
  frame(durationMs: number, move: FramedMove): void {
    this.drive(() => {
      this.syncSize();
      this.map.stop();
      // Padding left by an earlier fit would offset this move.
      this.map.setPadding({ top: 0, right: 0, bottom: 0, left: 0 });
    });
    this.takeSize(this.containerSize());
    const held: Held = { move, endsAt: performance.now() + durationMs, landed: null, letGo: false };
    this.held = held;
    this.run(held, durationMs);
  }

  /** Pan to `path`, keeping the zoom, unless part of it already shows. */
  reveal(path: MapPath, durationMs: number): void {
    if (!path.some((run) => run.length > 0)) return;
    if (this.held && !this.held.landed) {
      // What shows now says nothing about where the move under way will end.
      this.held.next = () => this.reveal(path, durationMs);
      return;
    }
    // Not `drive`: a resize found here must keep the selection like any other.
    this.syncSize();
    const px = this.toPx(path);
    const nearest = nearestToCentre(px, this.size);
    if (inside(nearest, this.size, EDGE_ROOM_PX)) return;
    const { min, max } = boxOf(px);
    const middle = { x: (min.x + max.x) / 2, y: (min.y + max.y) / 2 };
    const fits = inside({ x: max.x - middle.x, y: max.y - middle.y }, this.size, EDGE_ROOM_PX);
    const aim = fits ? middle : nearest;
    const center = this.map.unproject([aim.x + this.size[0] / 2, aim.y + this.size[1] / 2]);
    this.frame(durationMs, (duration) => this.map.easeTo({ center, duration }));
  }

  /** Record the size laid out now; returns the size the user saw before it. */
  private takeSize(size: Size): Size {
    const before = this.seen;
    this.size = size;
    if (!this.sources.hidden()) this.seen = size;
    return before;
  }

  private containerSize(): Size {
    const { clientWidth, clientHeight } = this.map.getContainer();
    return [clientWidth, clientHeight];
  }

  /** Give the map its container's size now rather than at the observer's next tick. */
  private syncSize(): void {
    const [w, h] = this.containerSize();
    const canvas = this.map.getCanvas();
    // A container with no box yet would size the map to MapLibre's fallback.
    if (w > 0 && h > 0 && (canvas.clientWidth !== w || canvas.clientHeight !== h)) this.map.resize();
  }

  private toPx(path: MapPath): PxPath {
    const [w, h] = this.size;
    return path.map((run) =>
      run.map((p) => {
        const s = this.map.project(p);
        return { x: s.x - w / 2, y: s.y - h / 2 };
      }),
    );
  }

  private drive(fn: () => void): void {
    const outer = this.driving;
    this.driving = true;
    try {
      fn();
    } finally {
      this.driving = outer;
    }
  }

  private run(held: Held, durationMs: number): void {
    held.landed = null;
    this.drive(() => held.move(durationMs));
    // Animation off, or reduced motion: the move is already over.
    if (!this.map.isMoving()) this.land(held);
  }

  private land(held: Held): void {
    held.landed = this.camera();
    if (held.letGo) this.held = null;
    const { next } = held;
    held.next = undefined;
    next?.();
  }

  private camera(): { lng: number; lat: number; zoom: number } {
    const { lng, lat } = this.map.getCenter();
    return { lng, lat, zoom: this.map.getZoom() };
  }

  /** Nothing else has moved the camera since the held move ended. */
  private stillWhereItLanded(landed: NonNullable<Held['landed']>): boolean {
    const now = this.camera();
    return (
      Math.abs(now.lng - landed.lng) < 1e-9 && Math.abs(now.lat - landed.lat) < 1e-9 && Math.abs(now.zoom - landed.zoom) < 1e-9
    );
  }

  private readonly onMoveEnd = (): void => {
    const held = this.held;
    if (this.driving || !held || held.landed) return;
    // Ended early: the user, or another move, took the camera.
    if (performance.now() < held.endsAt - 1) this.held = null;
    else this.land(held);
  };

  private readonly onInput = (): void => {
    if (this.held?.landed) this.held = null;
    else if (this.held) this.held.letGo = true;
  };

  private readonly onResize = (): void => {
    if (this.driving) return;
    const to = this.containerSize();
    if (this.size[0] === to[0] && this.size[1] === to[1]) return;
    const from = this.takeSize(to);
    const held = this.held;
    if (held && (!held.landed || this.stillWhereItLanded(held.landed))) {
      this.run(held, Math.max(0, held.endsAt - performance.now()));
      return;
    }
    this.held = null;
    // A move or a gesture under way decides for itself what is on screen, and
    // nobody sees a covered map.
    if (!this.map.isMoving() && !this.sources.hidden()) this.keepOnScreen(from, to);
  };

  private keepOnScreen(from: Size, to: Size): void {
    const kept = this.sources.kept();
    if (!kept) return;
    const shift = shiftToKeep(this.toPx(kept.path), from, to, kept.refit !== undefined);
    if (shift === 'refit') kept.refit?.();
    else if (shift.x !== 0 || shift.y !== 0) this.drive(() => this.map.panBy([shift.x, shift.y], { animate: false }));
  }
}
