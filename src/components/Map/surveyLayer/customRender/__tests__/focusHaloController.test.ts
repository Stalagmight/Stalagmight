import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Map as MaplibreMap } from 'maplibre-gl';
import { FOCUS_HALO_LAYER_ID, FocusHaloController, type FocusHaloLayerLike } from '../focusHaloController';
import type { FocusHaloRenderData } from '../focusHaloLayer';
import { PULSE_COUNT, PULSE_PERIOD_MS, STEADY_FRAME, type PulseFrame } from '../focusHaloPulse';
import { onStyleRestored } from '../styleRestore';
import { buildFocusHaloBuffers } from '../focusHaloTessellate';

function halo(pulses = true, dpr = 2): FocusHaloRenderData {
  const rgb = [0, 0, 0] as const;
  return {
    buffers: buildFocusHaloBuffers([
      {
        segments: [{ a: [0, 0], b: [1, 0], inner: 1, innerA: 0, innerB: 0 }],
        points: [],
        style: { casingPx: 1, rimPx: 1, glowPx: 1, glowAlpha: 1, gap: rgb, casing: rgb, accent: rgb, pulses },
      },
    ]),
    dpr,
    canvas: 'dark',
  };
}

class FakeLayer implements FocusHaloLayerLike {
  data: FocusHaloRenderData | null = null;
  pulse: PulseFrame = STEADY_FRAME;
  offset = [0, 0];
  removed = 0;
  disabledReason: string | null = null;
  constructor(readonly id: string, readonly selfDisable: (reason: string) => void) {}
  isDisabled() { return this.disabledReason !== null; }
  getDisabledReason() { return this.disabledReason; }
  setData(data: FocusHaloRenderData | null) { this.data = data; }
  setPulse(frame: PulseFrame) { this.pulse = frame; }
  setOffset(dx: number, dy: number) { this.offset = [dx, dy]; }
  onRemove() { this.removed++; }
}

const STACK = ['survey-loop-closures', 'survey-custom-render', 'survey-interact-shots'];

function setup({ present = STACK, disabled = false, motion = true } = {}) {
  const layers = new Set(present);
  const added: { id: string; beforeId: string | undefined }[] = [];
  const handlers = new Map<string, () => void>();
  const listen = (event: string, cb: () => void): void => void handlers.set(event, cb);
  const map = {
    style: {} as object | null,
    on: listen,
    once: listen,
    getLayer: (id: string) => {
      if (!map.style) throw new TypeError("Cannot read properties of null (reading 'getLayer')");
      return layers.has(id) ? { id } : undefined;
    },
    addLayer: (layer: { id: string }, beforeId?: string) => {
      layers.add(layer.id);
      added.push({ id: layer.id, beforeId });
    },
    removeLayer: vi.fn((id: string) => void layers.delete(id)),
    triggerRepaint: vi.fn(),
  };
  const made: FakeLayer[] = [];
  const frames: ((now: number) => void)[] = [];
  const deferred: (() => void)[] = [];
  const ctrl = new FocusHaloController(map as unknown as MaplibreMap, {
    makeLayer: (id, cb) => {
      const layer = new FakeLayer(id, cb);
      if (disabled) layer.disabledReason = 'program-link-failed';
      made.push(layer);
      return layer;
    },
    motionAllowed: () => motion,
    requestFrame: (cb) => frames.push(cb),
    cancelFrame: () => void frames.splice(0),
    scheduleRestore: (fn) => deferred.push(fn),
  });
  const tick = (now: number) => {
    for (const cb of frames.splice(0)) cb(now);
  };
  /** What a context loss and restore do to the map (see styleRestore.ts). */
  const loseContext = () => {
    layers.delete(FOCUS_HALO_LAYER_ID);
    handlers.get('webglcontextlost')!();
  };
  const restoreContext = () => {
    handlers.get('webglcontextrestored')!();
    handlers.get('style.load')!();
  };
  const unsubscribe = onStyleRestored(map as unknown as MaplibreMap, () => ctrl.reattach());
  return { ctrl, map, layers, added, made, frames, deferred, tick, loseContext, restoreContext, unsubscribe };
}

describe('FocusHaloController', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it('adds nothing until something is focused, then goes below the closures and the survey', () => {
    const { ctrl, added } = setup();
    ctrl.setHalo(null, '');
    expect(added).toEqual([]);
    ctrl.setHalo(halo(), 'a');
    expect(added).toEqual([{ id: FOCUS_HALO_LAYER_ID, beforeId: 'survey-loop-closures' }]);
  });

  it('falls back to the lowest layer there is', () => {
    for (const present of [STACK.slice(1), STACK.slice(2)]) {
      const { ctrl, added } = setup({ present });
      ctrl.setHalo(halo(), 'a');
      expect(added[0]!.beforeId).toBe(present[0]);
    }
  });

  it('keeps one layer across hovers and draws nothing in between', () => {
    const { ctrl, made, map } = setup();
    for (let i = 0; i < 3; i++) {
      ctrl.setHalo(halo(false), '');
      ctrl.setHalo(null, '');
    }
    expect(made).toHaveLength(1);
    expect(made[0]!.data).toBeNull();
    const repaints = map.triggerRepaint.mock.calls.length;
    ctrl.setHalo(null, '');
    expect(map.triggerRepaint).toHaveBeenCalledTimes(repaints);
  });

  it('pulses for a new selection, then repaints nothing once settled', () => {
    const { ctrl, frames, made, tick, map } = setup();
    ctrl.setHalo(halo(), 'a');
    expect(ctrl.snapshot()).toMatchObject({ pulsing: true, shots: 1, stations: 0 });
    tick(0);
    tick(PULSE_PERIOD_MS / 2);
    expect(made[0]!.pulse.strength).toBeCloseTo(1);
    tick(PULSE_COUNT * PULSE_PERIOD_MS);
    expect(made[0]!.pulse).toEqual(STEADY_FRAME);
    expect(ctrl.snapshot().pulsing).toBe(false);
    expect(frames).toHaveLength(0);
    const repaints = map.triggerRepaint.mock.calls.length;
    tick(100_000);
    expect(map.triggerRepaint).toHaveBeenCalledTimes(repaints);
  });

  it('a hover never animates, nor does an edit that keeps the selection', () => {
    const { ctrl, frames, tick } = setup();
    ctrl.setHalo(halo(false), '');
    expect(frames).toHaveLength(0);
    ctrl.setHalo(halo(), 'a');
    tick(0);
    tick(PULSE_COUNT * PULSE_PERIOD_MS);
    ctrl.setHalo(halo(), 'a');
    expect(frames).toHaveLength(0);
    ctrl.setHalo(halo(), 'b');
    expect(frames).toHaveLength(1);
  });

  it('a selection whose geometry arrives later pulses when it is drawn', () => {
    const { ctrl, frames } = setup();
    ctrl.setHalo(null, 'a');
    expect(frames).toHaveLength(0);
    ctrl.setHalo(halo(), 'a');
    expect(frames).toHaveLength(1);
  });

  it('deselecting mid-pulse cancels the animation', () => {
    const { ctrl, frames, made, tick } = setup();
    ctrl.setHalo(halo(), 'a');
    tick(0);
    tick(200);
    ctrl.setHalo(null, '');
    expect(frames).toHaveLength(0);
    expect(made[0]!.pulse).toEqual(STEADY_FRAME);
  });

  it('shows the steady halo with no frame when motion is not allowed', () => {
    const { ctrl, frames, made } = setup({ motion: false });
    ctrl.setHalo(halo(), 'a');
    expect(frames).toHaveLength(0);
    expect(made[0]!.data).not.toBeNull();
    expect(made[0]!.pulse).toEqual(STEADY_FRAME);
  });

  it('scales the drag offset to device px', () => {
    const { ctrl, made } = setup();
    ctrl.setHalo(halo(), 'a');
    ctrl.setOffset(10, -3);
    expect(made[0]!.offset).toEqual([20, -6]);
    // The window moved to a monitor with another scale mid-drag.
    ctrl.setHalo(halo(true, 1), 'a');
    expect(made[0]!.offset).toEqual([10, -3]);
  });

  it('comes back below the survey layer after a style rebuild dropped it', () => {
    const { ctrl, layers, added, made } = setup();
    ctrl.reattach();
    expect(added).toEqual([]);
    ctrl.setHalo(halo(), 'a');
    layers.delete(FOCUS_HALO_LAYER_ID);
    ctrl.reattach();
    expect(added).toHaveLength(2);
    expect(added[1]!.beforeId).toBe('survey-loop-closures');
    expect(made).toHaveLength(1);
    expect(made[0]!.removed).toBe(1); // the old GL objects were freed first
  });

  it('gives up quietly when the layer cannot start, without retrying per hover', () => {
    const { ctrl, made, layers, frames } = setup({ disabled: true });
    ctrl.setHalo(halo(), 'a');
    ctrl.setHalo(halo(), 'b');
    expect(made).toHaveLength(1);
    expect(layers.has(FOCUS_HALO_LAYER_ID)).toBe(false);
    expect(frames).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a halo that failed comes back with the next style rebuild', () => {
    const { ctrl, made, layers, deferred, frames, loseContext, restoreContext } = setup();
    ctrl.setHalo(halo(), 'a');
    ctrl.setOffset(3, 4);
    made[0]!.selfDisable('gl-error-0x502');
    deferred[0]!();
    expect(layers.has(FOCUS_HALO_LAYER_ID)).toBe(false);
    // The caller does not send the unchanged halo again, so the restore must redraw it.
    loseContext();
    restoreContext();
    expect(made).toHaveLength(2);
    expect(layers.has(FOCUS_HALO_LAYER_ID)).toBe(true);
    expect(made[1]!.data).toBe(made[0]!.data);
    expect(made[1]!.offset).toEqual([6, 8]);
    expect(frames).toHaveLength(0); // the selection already had its pulse
  });

  it('a GL error reported just before the context loss does not count as a failure', () => {
    const { ctrl, made, layers, deferred, loseContext, restoreContext } = setup();
    ctrl.setHalo(halo(), 'a');
    made[0]!.selfDisable('gl-error-0x9242');
    loseContext();
    deferred[0]!();
    expect(warn).not.toHaveBeenCalled();
    restoreContext();
    expect(made).toHaveLength(1);
    expect(layers.has(FOCUS_HALO_LAYER_ID)).toBe(true);
  });

  it('a selection made during a restore pulses once the layer is back', () => {
    const { ctrl, frames, made, layers, loseContext, restoreContext } = setup();
    loseContext();
    ctrl.setHalo(halo(), 'a');
    expect(layers.has(FOCUS_HALO_LAYER_ID)).toBe(false);
    expect(frames).toHaveLength(0);
    restoreContext();
    expect(layers.has(FOCUS_HALO_LAYER_ID)).toBe(true);
    expect(made[0]!.data).not.toBeNull();
    expect(frames).toHaveLength(1);
  });

  it('failing or being destroyed after the style is gone does not throw', () => {
    const failing = setup();
    failing.ctrl.setHalo(halo(), 'a');
    failing.made[0]!.selfDisable('gl-error-0x502');
    failing.map.style = null;
    expect(() => failing.deferred[0]!()).not.toThrow();
    const closing = setup();
    closing.ctrl.setHalo(halo(), 'a');
    closing.map.style = null;
    expect(() => closing.ctrl.destroy()).not.toThrow();
  });

  it('a mid-render GL error removes the layer after the render pass', () => {
    const { ctrl, made, layers, deferred, frames } = setup();
    ctrl.setHalo(halo(), 'a');
    made[0]!.selfDisable('gl-error-0x502');
    expect(layers.has(FOCUS_HALO_LAYER_ID)).toBe(true);
    deferred[0]!();
    expect(layers.has(FOCUS_HALO_LAYER_ID)).toBe(false);
    expect(frames).toHaveLength(0);
  });

  it('dispose() stops the animation; destroy() also removes the layer', () => {
    const { ctrl, frames, map } = setup();
    ctrl.setHalo(halo(), 'a');
    ctrl.dispose();
    expect(frames).toHaveLength(0);
    expect(map.removeLayer).not.toHaveBeenCalled();
    ctrl.destroy();
    expect(map.removeLayer).toHaveBeenCalledWith(FOCUS_HALO_LAYER_ID);
    expect(ctrl.snapshot()).toMatchObject({ shots: 0, stations: 0, pulsing: false });
  });
});
