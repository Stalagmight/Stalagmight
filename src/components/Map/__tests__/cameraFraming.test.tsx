/**
 * CameraFraming against a fake map with MapLibre's resize behaviour: the canvas
 * learns its container's size only from `resize()`, an ease keeps aiming at the
 * pixel that was the centre when it started, and a resize leaves the centre of a
 * resting map alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as maplibregl from 'maplibre-gl';
import { CameraFraming, EDGE_ROOM_PX, nearestToCentre, shiftToKeep, type KeptOnScreen, type LngLatPair } from '../cameraFraming';

type Listener = () => void;

/** World units are pixels at zoom 0: `project` is `(p - centre) * 2^zoom + size / 2`. */
class FakeMap {
  box = { clientWidth: 1162, clientHeight: 814 };
  canvas = { clientWidth: 1162, clientHeight: 814 };
  center = { lng: 0, lat: 0 };
  zoom = 0;
  eases = 0;
  private ease: { finish: () => void } | null = null;
  private listeners = new Map<string, Listener[]>();

  on(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  private fire(type: string) {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
  getContainer = () => this.box;
  getCanvas = () => this.canvas;
  getCenter = () => ({ ...this.center });
  getZoom = () => this.zoom;
  isMoving = () => this.ease !== null;
  setPadding = vi.fn();
  project = ([lng, lat]: LngLatPair) => ({
    x: (lng - this.center.lng) * 2 ** this.zoom + this.canvas.clientWidth / 2,
    y: (lat - this.center.lat) * 2 ** this.zoom + this.canvas.clientHeight / 2,
  });
  unproject = ([x, y]: [number, number]) => ({
    lng: this.center.lng + (x - this.canvas.clientWidth / 2) / 2 ** this.zoom,
    lat: this.center.lat + (y - this.canvas.clientHeight / 2) / 2 ** this.zoom,
  });
  stop() {
    if (!this.ease) return;
    this.ease = null;
    this.fire('moveend');
  }
  easeTo({ center, zoom, duration }: { center: LngLatPair | { lng: number; lat: number }; zoom?: number; duration: number }) {
    this.stop();
    this.eases++;
    const [lng, lat] = Array.isArray(center) ? center : [center.lng, center.lat];
    const aimedAt = { x: this.canvas.clientWidth / 2, y: this.canvas.clientHeight / 2 };
    const finish = () => {
      this.zoom = zoom ?? this.zoom;
      this.center = {
        lng: lng - (aimedAt.x - this.canvas.clientWidth / 2) / 2 ** this.zoom,
        lat: lat - (aimedAt.y - this.canvas.clientHeight / 2) / 2 ** this.zoom,
      };
    };
    if (duration === 0) {
      finish();
      this.fire('moveend');
      return;
    }
    this.ease = { finish };
  }
  panBy([x, y]: [number, number]) {
    this.easeTo({ center: this.unproject([this.canvas.clientWidth / 2 + x, this.canvas.clientHeight / 2 + y]), duration: 0 });
  }
  resize() {
    this.canvas = { ...this.box };
    this.fire('resize');
    if (!this.ease) this.fire('moveend');
  }
  /** The running ease reaches its end. */
  finishEase() {
    const ease = this.ease;
    this.ease = null;
    ease?.finish();
    this.fire('moveend');
  }
  /** The pane takes a new size; MapLibre hears of it when `observed`. */
  layOut(clientWidth: number, clientHeight = 782, observed = true) {
    this.box = { clientWidth, clientHeight };
    if (observed) this.resize();
  }
}

let map: FakeMap;
let framing: CameraFraming;
let kept: KeptOnScreen | null;
let hidden: boolean;

const HERE: LngLatPair = [5000, 40];
const frameHere = (ms = 300) =>
  framing.frame(ms, (duration) => (map as unknown as maplibregl.Map).easeTo({ center: HERE, zoom: 0, duration }));
const centreOf = () => [map.canvas.clientWidth / 2, map.canvas.clientHeight / 2];
const at = (p: LngLatPair) => {
  const { x, y } = map.project(p);
  return [x, y];
};
const wait = (ms: number) => vi.advanceTimersByTime(ms);
const press = () => window.dispatchEvent(new Event('pointerdown'));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  map = new FakeMap();
  kept = null;
  hidden = false;
  framing = new CameraFraming(map as unknown as maplibregl.Map, { kept: () => kept, hidden: () => hidden });
});
afterEach(() => {
  framing.dispose();
  vi.useRealTimers();
});

describe('frame', () => {
  it('aims at the size the pane has now, not the one the map last heard of', () => {
    map.layOut(480, 782, false);
    frameHere();
    wait(300);
    map.finishEase();
    expect(map.canvas.clientWidth).toBe(480);
    expect(at(HERE)).toEqual([240, 391]);
  });

  it('aims again, in the time left, when the pane changes size under the move', () => {
    map.layOut(360, 650, false);
    const durations: number[] = [];
    framing.frame(300, (duration) => {
      durations.push(duration);
      map.easeTo({ center: HERE, duration });
    });
    wait(100);
    map.layOut(420, 650);
    wait(50);
    map.layOut(480, 650);
    wait(150);
    map.finishEase();
    expect(durations).toEqual([300, 200, 150]);
    expect(at(HERE)).toEqual([240, 325]);
  });

  it('runs the move again when the layout settles after it ended', () => {
    const widths: number[] = [];
    framing.frame(0, (duration) => {
      widths.push(map.canvas.clientWidth);
      map.easeTo({ center: HERE, duration });
    });
    map.layOut(480);
    expect(widths).toEqual([1162, 480]);
  });

  it('ignores a resize event that changes nothing', () => {
    frameHere();
    wait(300);
    map.finishEase();
    map.resize();
    expect(map.eases).toBe(1);
  });

  it('lets go of the move once the user presses something, but not before it has landed', () => {
    map.layOut(360, 782, false);
    frameHere();
    press();
    map.layOut(480);
    wait(300);
    map.finishEase();
    expect(at(HERE)).toEqual(centreOf());
    const eases = map.eases;
    map.layOut(600);
    expect(map.eases).toBe(eases);
  });

  it('lets go when something else takes the camera, during the move or after it', () => {
    frameHere();
    wait(100);
    map.stop();
    map.layOut(480);
    expect(map.eases).toBe(1);

    frameHere(0);
    map.center = { lng: 0, lat: 0 };
    map.layOut(600);
    expect(map.center).toEqual({ lng: 0, lat: 0 });
  });

  it('does not size the map to a container that has no box', () => {
    map.box = { clientWidth: 0, clientHeight: 0 };
    frameHere(0);
    expect(map.canvas.clientWidth).toBe(1162);
  });

  it('stops listening for input when disposed', () => {
    const remove = vi.spyOn(window, 'removeEventListener');
    framing.dispose();
    expect(remove.mock.calls.map(([type]) => type)).toEqual(['pointerdown', 'keydown']);
  });
});

describe('a resize nothing is being framed for', () => {
  it('pans just enough to keep the selection on the map', () => {
    kept = { path: [[[500, 0]]] };
    map.layOut(480);
    expect(at([500, 0])).toEqual([480 - EDGE_ROOM_PX, 391]);
  });

  it('leaves a selection that was off the map there', () => {
    kept = { path: [[[2000, 0]]] };
    map.layOut(480);
    expect(map.center).toEqual({ lng: 0, lat: 0 });
  });

  it('re-frames a line that no longer fits, and keeps part of a shot that does not', () => {
    const refit = vi.fn();
    const path: LngLatPair[][] = [[[-300, 0], [300, 0]]];
    kept = { path, refit };
    map.layOut(480);
    expect(refit).toHaveBeenCalledOnce();

    map.layOut(1162, 814);
    kept = { path };
    map.layOut(480);
    expect(refit).toHaveBeenCalledOnce();
    expect(map.center).toEqual({ lng: 0, lat: 0 });
  });

  it('goes by what the user last saw, not by the size of a hidden map', () => {
    // The pane, seen at 480 px; closed, which gives the hidden map its full width; reopened.
    map.layOut(480);
    kept = { path: [[[400, 0]]] };
    hidden = true;
    map.layOut(1162, 814);
    hidden = false;
    map.layOut(480);
    expect(map.center).toEqual({ lng: 0, lat: 0 });

    // Seen in a wide map, hidden, and then shown in a pane it would be off.
    map.layOut(1162, 814);
    hidden = true;
    map.layOut(1400, 814);
    hidden = false;
    map.layOut(480);
    expect(at([400, 0])).toEqual([480 - EDGE_ROOM_PX, 391]);
  });

  it('stays out of the way of a camera that is moving', () => {
    kept = { path: [[[500, 0]]] };
    map.easeTo({ center: [10, 0], duration: 300 });
    map.layOut(480);
    expect(map.eases).toBe(1);
  });
});

describe('reveal', () => {
  it('does not move for a path that shows', () => {
    framing.reveal([[[-5000, 0], [5000, 0]]], 0);
    expect(map.eases).toBe(0);
  });

  it('is not taken in by the gap between two runs', () => {
    framing.reveal([[[-5000, 0], [-4000, 0]], [[3000, 0], [5000, 0]]], 0);
    expect(map.center).toEqual({ lng: 3000, lat: 0 });
  });

  it('centres a path that fits, and the nearest part of one that does not, at the same zoom', () => {
    framing.reveal([[[2000, 100], [2200, 300]]], 0);
    expect(map.center).toEqual({ lng: 2100, lat: 200 });
    framing.reveal([[[9000, 200], [6000, 200]]], 0);
    expect(map.center).toEqual({ lng: 6000, lat: 200 });
    expect(map.zoom).toBe(0);
  });

  it('judges what shows by the size the pane has now', () => {
    map.layOut(480, 782, false);
    framing.reveal([[[400, 0]]], 0);
    expect(at([400, 0])).toEqual([240, 391]);
  });

  it('waits for a move that is under way, which may be leaving the path', () => {
    frameHere();
    wait(100);
    framing.reveal([[[0, 0]]], 0);
    expect(map.eases).toBe(1);
    wait(200);
    map.finishEase();
    expect(map.center).toEqual({ lng: 0, lat: 0 });
    // Once: a later landing does not bring it back.
    frameHere(0);
    expect(at(HERE)).toEqual(centreOf());
  });

  it('gives up when the user stops the move it waits for', () => {
    frameHere();
    wait(100);
    framing.reveal([[[-9000, 0]]], 0);
    map.stop();
    expect(map.eases).toBe(1);
  });

  it('ignores a path with nothing in it', () => {
    framing.reveal([], 0);
    framing.reveal([[]], 0);
    expect(map.eases).toBe(0);
  });
});

describe('shiftToKeep', () => {
  const FROM = [1000, 800] as const;
  const TO = [480, 768] as const;

  it('needs no shift for what stays inside', () => {
    expect(shiftToKeep([[{ x: 100, y: -200 }]], FROM, TO)).toEqual({ x: 0, y: 0 });
    expect(shiftToKeep([], FROM, TO)).toEqual({ x: 0, y: 0 });
  });

  it('moves either way, on either axis', () => {
    const lim = 240 - EDGE_ROOM_PX;
    expect(shiftToKeep([[{ x: 300, y: 0 }]], FROM, TO)).toEqual({ x: 300 - lim, y: 0 });
    expect(shiftToKeep([[{ x: -300, y: 0 }]], FROM, TO)).toEqual({ x: lim - 300, y: 0 });
    expect(shiftToKeep([[{ x: 0, y: 330 }]], FROM, [1000, 600])).toEqual({ x: 0, y: 330 - (300 - EDGE_ROOM_PX) });
  });

  it('asks for no more room than there was', () => {
    // 10 px from the edge before, 10 px after: a drag pushes it along, without a jump.
    expect(shiftToKeep([[{ x: 490, y: 0 }]], FROM, [990, 800])).toEqual({ x: 5, y: 0 });
  });

  it('keeps a whole path whole, by a refit when it must and can', () => {
    const path = [[{ x: 0, y: 0 }, { x: 300, y: 0 }]];
    expect(shiftToKeep(path, FROM, TO)).toEqual({ x: 300 - (240 - EDGE_ROOM_PX), y: 0 });
    const long = [[{ x: -300, y: 0 }, { x: 300, y: 0 }]];
    expect(shiftToKeep(long, FROM, TO, true)).toBe('refit');
    expect(shiftToKeep(long, FROM, TO)).toEqual({ x: 0, y: 0 });
  });

  it('keeps the part of a long path that was on screen', () => {
    // Crosses the old map near its right edge; both ends are far off it.
    const path = [[{ x: 400, y: -5000 }, { x: 400, y: 5000 }]];
    expect(shiftToKeep(path, FROM, TO)).toEqual({ x: 400 - (240 - EDGE_ROOM_PX), y: 0 });
  });

  it('centres a point in a pane too small for any room', () => {
    expect(shiftToKeep([[{ x: 60, y: 0 }]], FROM, [80, 768])).toEqual({ x: 60, y: 0 });
  });
});

describe('nearestToCentre', () => {
  it('is on screen exactly when some of the path is', () => {
    // 250 px to the side is off a 480 px wide map; 300 px below is on a 782 px high one.
    const size = [480, 782] as const;
    expect(nearestToCentre([[{ x: 250, y: 0 }, { x: 250, y: 300 }, { x: 0, y: 300 }]], size)).toMatchObject({ y: 300 });
    // A diagonal that cuts the corner without either end, or its Euclidean foot, being the best.
    const p = nearestToCentre([[{ x: -100, y: 900 }, { x: 560, y: -100 }]], size);
    expect(Math.abs(p.x)).toBeLessThanOrEqual(240);
    expect(Math.abs(p.y)).toBeLessThanOrEqual(391);
  });
});
