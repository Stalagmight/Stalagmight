/**
 * The arrival pulse of the focus halo: {@link PULSE_COUNT} beats after the
 * selection changes, then rest. The animation is bounded because every frame of
 * it repaints the whole map and holds back MapLibre's `idle` event.
 *
 * WebGL ignores the CSS motion rules, so the gate is here: no frame is ever
 * requested under `prefers-reduced-motion`, on the e-ink theme (which cannot
 * show motion) or in a hidden window.
 */

export const PULSE_COUNT = 3;
export const PULSE_PERIOD_MS = 750;

export interface PulseFrame {
  /** 0 = the steady halo, 1 = the peak of a beat. */
  strength: number;
  /** Progress (0..1) of the ring that leaves a station on each beat. */
  ring: number;
}

/** What the halo looks like whenever nothing is animating. */
export const STEADY_FRAME: PulseFrame = { strength: 0, ring: 0 };

/** The frame `elapsedMs` into the pulse, or null once it is over. Every beat
 *  starts and ends at strength 0, so settling never jumps. */
export function pulseFrameAt(elapsedMs: number): PulseFrame | null {
  if (elapsedMs >= PULSE_COUNT * PULSE_PERIOD_MS) return null;
  const t = Math.max(0, elapsedMs) / PULSE_PERIOD_MS;
  return { strength: (1 - Math.cos(2 * Math.PI * t)) / 2, ring: t % 1 };
}

/** Whether the halo may move at all right now. */
export function haloMotionAllowed(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false;
  if (document.hidden || document.documentElement.dataset.theme === 'kaleido_eink') return false;
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches !== true;
}

export interface PulseDeps {
  motionAllowed?: () => boolean;
  requestFrame?: (cb: (now: number) => void) => number;
  cancelFrame?: (id: number) => void;
}

export class FocusHaloPulse {
  private frame: number | null = null;
  /** Timestamp of the first animated frame: a selection that blocks the main
   *  thread (a large detail panel) must not eat the first beat. */
  private origin: number | null = null;
  private readonly motionAllowed: () => boolean;
  private readonly requestFrame: (cb: (now: number) => void) => number;
  private readonly cancelFrame: (id: number) => void;

  constructor(
    private readonly onFrame: (frame: PulseFrame) => void,
    deps: PulseDeps = {},
  ) {
    this.motionAllowed = deps.motionAllowed ?? haloMotionAllowed;
    this.requestFrame = deps.requestFrame ?? ((cb) => requestAnimationFrame(cb));
    this.cancelFrame = deps.cancelFrame ?? ((id) => cancelAnimationFrame(id));
  }

  isRunning(): boolean {
    return this.frame !== null;
  }

  /** (Re)start from the first beat; a no-op leaving the steady halo when motion
   *  is not allowed. */
  start(): void {
    this.stop();
    if (!this.motionAllowed()) return;
    globalThis.document?.addEventListener('visibilitychange', this.onVisibility);
    this.frame = this.requestFrame(this.tick);
  }

  /** Settle on the steady halo and drop the pending frame. */
  stop(): void {
    if (this.frame === null) return;
    this.cancelFrame(this.frame);
    this.settle();
  }

  private readonly onVisibility = (): void => {
    if (document.hidden) this.stop();
  };

  private readonly tick = (now: number): void => {
    this.origin ??= now;
    const frame = this.motionAllowed() ? pulseFrameAt(now - this.origin) : null;
    if (!frame) {
      this.settle();
      return;
    }
    this.frame = this.requestFrame(this.tick);
    this.onFrame(frame);
  };

  private settle(): void {
    this.frame = null;
    this.origin = null;
    globalThis.document?.removeEventListener('visibilitychange', this.onVisibility);
    this.onFrame(STEADY_FRAME);
  }
}
