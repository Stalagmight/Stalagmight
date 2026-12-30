/**
 * Owns the {@link FocusHaloLayer}'s lifecycle and the arrival pulse. SurveyLayer
 * hands over what to outline (`surveyLayer/focusHaloTargets.ts`); this adds the
 * layer below the survey geometry and starts the pulse when the selection
 * changes.
 *
 * The layer stays in the style, drawing nothing, while nothing is focused: the
 * hover changes many times a second and must not link shader programs each time.
 * A GL failure only drops the halo. The renderer still widens a focused feature,
 * so there is nothing to tell the user.
 */
import type * as maplibregl from 'maplibre-gl';
import { FocusHaloLayer, type FocusHaloRenderData } from './focusHaloLayer';
import { FocusHaloPulse, STEADY_FRAME, type PulseDeps, type PulseFrame } from './focusHaloPulse';
import { hasLiveStyle } from '../../mapUtils';
import {
  addCustomLayer,
  isStyleRestoring,
  reAddCustomLayer,
  removeCustomLayer,
  type RestorableCustomLayer,
} from './styleRestore';

export const FOCUS_HALO_LAYER_ID = 'survey-focus-halo';

/** Where the halo goes: below the survey geometry and the loop-closure lines
 *  under it, so its opaque casing and gap cover neither. The other ids stand in
 *  for a style without the closures layer. */
const BEFORE_IDS = ['survey-loop-closures', 'survey-custom-render', 'survey-interact-shots'];

/** The surface the controller uses from its GL layer (real or a test fake). */
export interface FocusHaloLayerLike {
  readonly id: string;
  isDisabled(): boolean;
  getDisabledReason(): string | null;
  setData(data: FocusHaloRenderData | null): void;
  setPulse(frame: PulseFrame): void;
  setOffset(dx: number, dy: number): void;
}

export interface FocusHaloDeps extends PulseDeps {
  makeLayer?: (id: string, onSelfDisable: (reason: string) => void) => FocusHaloLayerLike;
  /** Defer a style mutation off MapLibre's render stack. */
  scheduleRestore?: (fn: () => void) => void;
}

/** What the halo layer currently draws (E2E). */
export interface FocusHaloSnapshot {
  shots: number;
  stations: number;
  /** Outlined groups, in draw order: whether each one is the selection. */
  groups: { selected: boolean; shots: number; stations: number }[];
  pulsing: boolean;
  strength: number;
}

export class FocusHaloController {
  private layer: FocusHaloLayerLike | null = null;
  private data: FocusHaloRenderData | null = null;
  private readonly pulse: FocusHaloPulse;
  private frame: PulseFrame = STEADY_FRAME;
  /** Live drag delta in CSS px. */
  private offset: readonly [number, number] = [0, 0];
  private selectionKey = '';
  /** The selection changed but is not drawn yet (its geometry can arrive in a
   *  later survey update); the pulse waits for it. */
  private arrivalPending = false;
  /** The layer failed; do not relink it on every hover. */
  private failed = false;

  constructor(
    private readonly map: maplibregl.Map,
    private readonly deps: FocusHaloDeps = {},
  ) {
    this.pulse = new FocusHaloPulse((frame) => {
      this.frame = frame;
      this.layer?.setPulse(frame);
      this.map.triggerRepaint();
    }, deps);
  }

  /**
   * Draw `data` (null = nothing). `selectionKey` names the selected features
   * ('' = none); the pulse runs once per new key, so an edit that only moves
   * the selection does not replay it.
   */
  setHalo(data: FocusHaloRenderData | null, selectionKey: string): void {
    if (selectionKey !== this.selectionKey) {
      this.selectionKey = selectionKey;
      this.arrivalPending = selectionKey !== '';
      this.pulse.stop();
    }
    const changed = data !== null || this.data !== null;
    this.data = data;
    if (data) this.ensureLayer();
    if (!this.layer) return;
    this.pushData();
    this.syncPulse();
    if (changed) this.map.triggerRepaint();
  }

  /** Follow a move drag: its live delta in CSS px. */
  setOffset(dx: number, dy: number): void {
    this.offset = [dx, dy];
    if (!this.layer) return;
    this.pushOffset();
    if (this.data) this.map.triggerRepaint();
  }

  /** Bring the halo back after MapLibre rebuilt the style without it: re-add the
   *  layer, or build a new one if it had failed. Then run a pulse that waited. */
  reattach(): void {
    this.failed = false;
    if (this.layer) {
      if (!reAddCustomLayer(this.map, this.layer as unknown as RestorableCustomLayer, this.beforeId())) {
        this.fail(this.layer.getDisabledReason());
        return;
      }
    } else if (this.data) {
      this.ensureLayer();
      this.pushData();
    }
    this.syncPulse();
    this.map.triggerRepaint();
  }

  snapshot(): FocusHaloSnapshot {
    const ranges = (this.layer && this.data?.buffers.ranges) || [];
    const groups = ranges.map((r) => ({
      selected: r.style.pulses,
      shots: r.lineCount / 6,
      stations: r.circleCount / 6,
    }));
    return {
      shots: groups.reduce((n, g) => n + g.shots, 0),
      stations: groups.reduce((n, g) => n + g.stations, 0),
      groups,
      pulsing: this.pulse.isRunning(),
      strength: this.frame.strength,
    };
  }

  /** Stop animating; the map, and the layer with it, is about to be removed. */
  dispose(): void {
    this.pulse.stop();
  }

  destroy(): void {
    this.pulse.stop();
    this.data = null;
    this.dropLayer();
  }

  /** Run a waiting arrival pulse once the selection is really on the map, and
   *  stop a running one when it no longer is. */
  private syncPulse(): void {
    const selectionDrawn = this.data?.buffers.ranges.some((r) => r.style.pulses) ?? false;
    if (!selectionDrawn || !this.layer) {
      this.pulse.stop();
    } else if (this.arrivalPending && !isStyleRestoring(this.map)) {
      this.arrivalPending = false;
      this.pulse.start();
    }
  }

  private pushData(): void {
    this.layer?.setData(this.data);
    this.pushOffset(); // its device px depend on the data's dpr
  }

  private pushOffset(): void {
    const dpr = this.data?.dpr ?? 1;
    this.layer?.setOffset(this.offset[0] * dpr, this.offset[1] * dpr);
  }

  /** Remove the layer; a map without a style has none left to remove. */
  private dropLayer(): void {
    const layer = this.layer;
    this.layer = null;
    if (hasLiveStyle(this.map)) removeCustomLayer(this.map, layer as unknown as RestorableCustomLayer | null);
  }

  private beforeId(): string | undefined {
    return BEFORE_IDS.find((id) => this.map.getLayer(id));
  }

  private ensureLayer(): void {
    if (this.layer || this.failed) return;
    const make = this.deps.makeLayer ?? ((id, onSelfDisable) => new FocusHaloLayer(id, onSelfDisable));
    const layer = make(FOCUS_HALO_LAYER_ID, (reason) => this.handleSelfDisable(reason));
    this.layer = layer;
    // Held back during a restore; `reattach` adds it.
    if (isStyleRestoring(this.map)) return;
    try {
      addCustomLayer(this.map, layer as unknown as maplibregl.CustomLayerInterface, this.beforeId());
    } catch (e) {
      this.fail(e instanceof Error ? e.message : 'add-threw');
      return;
    }
    if (layer.isDisabled()) this.fail(layer.getDisabledReason());
  }

  private fail(reason: string | null): void {
    console.warn(`[focusHalo] halo unavailable (${reason ?? 'unknown'})`);
    this.failed = true;
    this.pulse.stop();
    this.dropLayer();
  }

  /** Fired inside MapLibre's render pass, where the style must not change. */
  private handleSelfDisable(reason: string): void {
    // A lost context fails every GL call; the restore's re-add rebuilds the layer.
    if (isStyleRestoring(this.map)) return;
    const layer = this.layer;
    const schedule = this.deps.scheduleRestore ?? ((fn) => requestAnimationFrame(() => fn()));
    schedule(() => {
      // The context can also be lost between that frame and this one.
      if (layer && this.layer === layer && !isStyleRestoring(this.map)) this.fail(reason);
    });
  }
}
