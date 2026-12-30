// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FocusHaloPulse,
  PULSE_COUNT,
  PULSE_PERIOD_MS,
  STEADY_FRAME,
  haloMotionAllowed,
  pulseFrameAt,
  type PulseFrame,
} from '../focusHaloPulse';

const TOTAL = PULSE_COUNT * PULSE_PERIOD_MS;

/** A manual frame clock: `run(ms)` fires the pending callback at that time. */
function makeClock() {
  let next = 1;
  let requested = 0;
  const pending = new Map<number, (now: number) => void>();
  return {
    deps: {
      requestFrame: (cb: (now: number) => void) => {
        requested++;
        pending.set(next, cb);
        return next++;
      },
      cancelFrame: (id: number) => void pending.delete(id),
    },
    run(now: number) {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const cb of callbacks) cb(now);
    },
    pending: () => pending.size,
    requested: () => requested,
  };
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
}

afterEach(() => {
  setHidden(false);
  delete document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
});

describe('pulseFrameAt', () => {
  it('beats exactly PULSE_COUNT times, from rest to rest', () => {
    expect(pulseFrameAt(0)).toEqual({ strength: 0, ring: 0 });
    let peaks = 0;
    for (let beat = 0; beat < PULSE_COUNT; beat++) {
      if (pulseFrameAt((beat + 0.5) * PULSE_PERIOD_MS)!.strength > 0.999) peaks++;
      expect(pulseFrameAt(beat * PULSE_PERIOD_MS)!.strength).toBeCloseTo(0);
    }
    expect(peaks).toBe(3);
    expect(pulseFrameAt(TOTAL - 1)!.strength).toBeLessThan(0.001); // no jump on settling
    expect(pulseFrameAt(TOTAL)).toBeNull();
  });
});

describe('FocusHaloPulse', () => {
  it('stops requesting frames once settled', () => {
    const clock = makeClock();
    const frames: PulseFrame[] = [];
    const pulse = new FocusHaloPulse((f) => frames.push(f), { ...clock.deps, motionAllowed: () => true });
    pulse.start();
    // The first frame sets the origin, so a late one does not eat the beat.
    for (let t = 5000; t <= 5000 + TOTAL + 100; t += 16) clock.run(t);
    expect(Math.max(...frames.map((f) => f.strength))).toBeGreaterThan(0.99);
    expect(frames[frames.length - 1]).toEqual(STEADY_FRAME);
    expect(pulse.isRunning()).toBe(false);
    expect(clock.pending()).toBe(0);
    const requested = clock.requested();
    clock.run(60_000);
    expect(clock.requested()).toBe(requested);
  });

  it('stop() cancels the pending frame and settles; idle stop() draws nothing', () => {
    const clock = makeClock();
    const onFrame = vi.fn();
    const pulse = new FocusHaloPulse(onFrame, { ...clock.deps, motionAllowed: () => true });
    pulse.stop();
    expect(onFrame).not.toHaveBeenCalled();
    pulse.start();
    clock.run(0);
    clock.run(200);
    pulse.stop();
    expect(clock.pending()).toBe(0);
    expect(onFrame).toHaveBeenLastCalledWith(STEADY_FRAME);
  });

  it('a restart begins again at the first beat', () => {
    const clock = makeClock();
    const frames: PulseFrame[] = [];
    const pulse = new FocusHaloPulse((f) => frames.push(f), { ...clock.deps, motionAllowed: () => true });
    pulse.start();
    clock.run(0);
    clock.run(TOTAL - 50);
    pulse.start();
    clock.run(TOTAL);
    expect(clock.pending()).toBe(1);
    clock.run(TOTAL + PULSE_PERIOD_MS / 2);
    expect(frames[frames.length - 1]!.strength).toBeCloseTo(1);
  });

  it('never requests a frame when motion is not allowed', () => {
    const clock = makeClock();
    const pulse = new FocusHaloPulse(vi.fn(), { ...clock.deps, motionAllowed: () => false });
    pulse.start();
    expect(pulse.isRunning()).toBe(false);
    expect(clock.requested()).toBe(0);
  });

  it('settles when motion is switched off mid-pulse', () => {
    const clock = makeClock();
    let allowed = true;
    const onFrame = vi.fn();
    const pulse = new FocusHaloPulse(onFrame, { ...clock.deps, motionAllowed: () => allowed });
    pulse.start();
    clock.run(0);
    allowed = false;
    clock.run(300);
    expect(pulse.isRunning()).toBe(false);
    expect(clock.pending()).toBe(0);
    expect(onFrame).toHaveBeenLastCalledWith(STEADY_FRAME);
  });

  it('settles when the window is hidden, and drops its listener', () => {
    const clock = makeClock();
    const remove = vi.spyOn(document, 'removeEventListener');
    const pulse = new FocusHaloPulse(vi.fn(), clock.deps);
    pulse.start();
    clock.run(0);
    expect(pulse.isRunning()).toBe(true);
    setHidden(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(pulse.isRunning()).toBe(false);
    expect(clock.pending()).toBe(0);
    expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    remove.mockRestore();
  });
});

describe('haloMotionAllowed', () => {
  const reducedMotion = (matches: boolean) =>
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: matches && query.includes('reduced-motion') }));

  it('allows motion by default', () => {
    reducedMotion(false);
    document.documentElement.dataset.theme = 'cave';
    expect(haloMotionAllowed()).toBe(true);
  });

  it('is off under prefers-reduced-motion, on e-ink and in a hidden window', () => {
    reducedMotion(true);
    expect(haloMotionAllowed()).toBe(false);
    reducedMotion(false);
    document.documentElement.dataset.theme = 'kaleido_eink';
    expect(haloMotionAllowed()).toBe(false);
    document.documentElement.dataset.theme = 'light';
    expect(haloMotionAllowed()).toBe(true);
    setHidden(true);
    expect(haloMotionAllowed()).toBe(false);
  });
});
