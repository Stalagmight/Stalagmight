import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Map as MaplibreMap } from 'maplibre-gl';
import {
  emptySurveyData,
  shotKindToFlags,
  STATION_FLAG_IS_ZERO_DATUM,
  type SurveyData,
} from '../../../../../types/survey-data';
import {
  SurveyCustomController,
  buildCustomDimState,
  GAS_DIM_LEVEL,
  type CustomSyncParams,
} from '../controller';
import type { CustomRenderData } from '../surveyCustomLayer';
import { CUSTOM_RENDER_SYNC_HOOK } from '../gate';

/**
 * Controller error-state tests (#customRender). The custom layer is the SOLE
 * survey renderer (no gate, no stock fallback). The GL layer is replaced with a
 * scriptable fake so we can drive the two UNRECOVERABLE failure modes:
 *  - onAdd disabled itself  -> onFatal fires, dead layer removed, no stock restore
 *  - GL error mid-render     -> deferred onFatal, dead layer removed, no restore
 * The pure buffer build (tessellate/mercator/colorPack/features) runs for real.
 */

// Shared, hoisted state so the mocked module + the test body see the same object.
const h = vi.hoisted(() => {
  const layerState = {
    disabledAfterAdd: false,
    disabledReason: 'program-link-failed' as string,
    last: null as FakeLayer | null,
  };

  class FakeLayer {
    readonly id: string;
    data: unknown;
    onSelfDisable: ((reason: string) => void) | null;
    private disabled = false;
    private reason: string | null = null;

    constructor(id: string, data: unknown, onSelfDisable: ((reason: string) => void) | null = null) {
      this.id = id;
      this.data = data;
      this.onSelfDisable = onSelfDisable;
      layerState.last = this;
    }

    /** Modelled after MapLibre calling onAdd inside addLayer(). */
    onAdd(): void {
      if (layerState.disabledAfterAdd) {
        this.disabled = true;
        this.reason = layerState.disabledReason;
      }
    }

    isDisabled(): boolean {
      return this.disabled;
    }

    getDisabledReason(): string | null {
      return this.reason;
    }

    updateCalls = 0;
    update(data: unknown): void {
      this.data = data;
      this.updateCalls++;
    }

    // Display toggles the controller re-applies on enable + on setShow* calls.
    shotsVisible = true;
    stationsVisible = true;
    referenceShotsVisible = true;
    setShotsVisible(v: boolean): void {
      this.shotsVisible = v;
    }
    setStationsVisible(v: boolean): void {
      this.stationsVisible = v;
    }
    setReferenceShotsVisible(v: boolean): void {
      this.referenceShotsVisible = v;
    }
    jumpShotsVisible = true;
    setJumpShotsVisible(v: boolean): void {
      this.jumpShotsVisible = v;
    }

    // Buffer sub-uploads the controller's incremental / color-only fast paths
    // call; the fake just records that they ran (no GL).
    previewCalls = 0;
    updatePreviewColors(): void {
      this.previewCalls++;
    }
    updateColorsCalls = 0;
    updateColors(): void {
      this.updateColorsCalls++;
    }
    updateDim(): void {}
    updateHide(): void {}
    updateHighlight(): void {}
    uploadFlagRange(): void {}
    uploadCalls = 0;
    uploadLineVertexRange(): void {
      this.uploadCalls++;
    }
    uploadCircleVertexRange(): void {
      this.uploadCalls++;
    }
    circleIndexUploads = 0;
    uploadCircleIndices(): void {
      this.uploadCalls++;
      this.circleIndexUploads++;
    }
    lineIndexUploads = 0;
    uploadLineIndices(): void {
      this.uploadCalls++;
      this.lineIndexUploads++;
    }
  }

  return { layerState, FakeLayer };
});

vi.mock('../surveyCustomLayer', () => ({ SurveyCustomLayer: h.FakeLayer }));

const STOCK = ['survey-shots', 'survey-shot-gradients', 'survey-stations'] as const;
const CUSTOM_ID = 'survey-custom-render';

interface FakeMap {
  map: MaplibreMap;
  visibility: Record<string, string>;
  removed: string[];
}

function makeFakeMap(): FakeMap {
  const existing = new Set<string>([...STOCK]);
  const visibility: Record<string, string> = {
    'survey-shots': 'visible',
    'survey-shot-gradients': 'visible',
    'survey-stations': 'visible',
  };
  const removed: string[] = [];
  const map = {
    getStyle: () => ({}),
    getLayer: (id: string) => (existing.has(id) ? { id } : undefined),
    addLayer: (layer: { id: string; onAdd?: (m: unknown, gl: unknown) => void }) => {
      existing.add(layer.id);
      layer.onAdd?.(map, {});
    },
    removeLayer: (id: string) => {
      existing.delete(id);
      removed.push(id);
    },
    setLayoutProperty: (id: string, prop: string, v: string) => {
      if (prop === 'visibility') visibility[id] = v;
    },
    triggerRepaint: () => {},
  } as unknown as MaplibreMap;
  return { map, visibility, removed };
}

/** Two-line fixture identical in shape to the tessellation suite's. */
function makeFixture(): SurveyData {
  const d = emptySurveyData();
  d.lines = [
    { id: 1, name: 'A', color: '#ff0000', direction: 'in' as never, quality: 0, next_shot_id: 2, shotOffset: 0, shotCount: 2 },
    { id: 2, name: 'B', color: '#00ff00', direction: 'in' as never, quality: 0, next_shot_id: 1, shotOffset: 2, shotCount: 1 },
  ];
  d.shotCount = 3;
  d.shotIds = new Uint32Array([0, 1, 0]);
  d.shotLineIds = new Uint32Array([1, 1, 2]);
  d.shotFlags = new Uint8Array([0, 0, 0]);
  d.stationCount = 4;
  d.stationLineIds = new Uint32Array([1, 1, 1, 2]);
  d.stationIndices = new Uint32Array([0, 1, 2, 0]);
  d.stationCoords = new Float64Array([0, 0, 0, 10, 0, -1, 10, 10, -2, 100, 100, 0]);
  d.stationFlags = new Uint8Array([STATION_FLAG_IS_ZERO_DATUM, 0, 0, 0]);
  return d;
}

function makeParams(): CustomSyncParams {
  const themeColors = {
    stationDefault: '#ffffff',
    zeroDatum: '#00ffff',
    strokeColor: '#000000',
    depthShallow: '#0000ff',
    depthDeep: '#ff0000',
    severityError: '#ff0000',
    severityWarning: '#ffff00',
    severityClear: '#00000000',
  };
  const colorCtx = {
    showDepthGradient: false,
    showIssueSeverity: false,
    depthRange: { min: 0, max: 1 },
    themeColors,
  } as unknown as CustomSyncParams['colorCtx'];
  return {
    surveyData: makeFixture(),
    gpsOrigin: null,
    colorCtx,
    shotWidthPx: 2,
    stationRadiusPx: 3,
    stationStrokePx: 1,
  };
}

describe('SurveyCustomController error state (no stock fallback)', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    h.layerState.disabledAfterAdd = false;
    h.layerState.disabledReason = 'program-link-failed';
    h.layerState.last = null;
    vi.spyOn(console, 'info').mockImplementation(() => {});
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it('enables the custom layer on a clean init (sole renderer, no stock to hide)', () => {
    const { map, removed } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.sync(makeParams());
    expect(c.isActive()).toBe(true);
    expect(removed).not.toContain(CUSTOM_ID);
    expect(warn).not.toHaveBeenCalled();
  });

  it('onAdd-disabled: fires onFatal, removes the dead layer, does NOT restore stock', () => {
    h.layerState.disabledAfterAdd = true;
    h.layerState.disabledReason = 'webgl2-unavailable';
    const fatals: string[] = [];
    const { map, visibility, removed } = makeFakeMap();
    const c = new SurveyCustomController(map, undefined, { onFatal: (r) => fatals.push(r) });
    c.sync(makeParams());
    // Error state: dead layer removed, onFatal fired with the reason. There is no
    // stock fallback, so the controller never TOUCHES the stock layers (they stay
    // at their untouched initial visibility - not deliberately restored).
    expect(removed).toContain(CUSTOM_ID);
    expect(fatals).toEqual(['webgl2-unavailable']);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain('webgl2-unavailable');
    expect(warn.mock.calls[0]?.[0]).toContain('survey rendering unavailable');
    // A later sync() is a no-op: the fatal latch keeps the survey blank.
    void visibility;
    c.sync(makeParams());
    expect(removed.filter((id) => id === CUSTOM_ID).length).toBe(1);
    expect(fatals).toEqual(['webgl2-unavailable']); // onFatal fires at most once
  });

  it('render-error self-disable fires onFatal (deferred), removes the layer', () => {
    // Object holder (not a bare `let`) so TS control-flow doesn't narrow away
    // the deferred assignment; also lets us count how often it was scheduled.
    const holder: { fn: (() => void) | null; scheduled: number } = { fn: null, scheduled: 0 };
    const fatals: string[] = [];
    const { map, removed } = makeFakeMap();
    const c = new SurveyCustomController(map, undefined, {
      onFatal: (r) => fatals.push(r),
      scheduleRestore: (fn) => {
        holder.fn = fn;
        holder.scheduled += 1;
      },
    });
    c.sync(makeParams());
    expect(c.isActive()).toBe(true);

    const layer = h.layerState.last;
    expect(layer).not.toBeNull();
    // Simulate the layer self-disabling mid-render.
    layer?.onSelfDisable?.('gl-error-0x502');
    // Deferred: nothing torn down yet (must not mutate style mid-render).
    expect(removed).not.toContain(CUSTOM_ID);
    expect(fatals).toEqual([]);
    const lastWarn = warn.mock.calls[warn.mock.calls.length - 1];
    expect(lastWarn?.[0]).toContain('self-disabled (gl-error-0x502)');

    // A second self-disable before the restore runs is coalesced (re-entrancy).
    layer?.onSelfDisable?.('gl-error-0x502');
    expect(holder.scheduled).toBe(1);

    expect(holder.fn).not.toBeNull();
    holder.fn?.();
    // Error state: dead layer removed, onFatal fired once, stock NOT restored
    // (stays hidden from the clean enable - no fallback).
    expect(removed).toEqual([CUSTOM_ID]); // torn down exactly once
    expect(fatals).toEqual(['gl-error-0x502']);
    // Fatal is latched: a later sync() rebuilds nothing.
    c.sync(makeParams());
    expect(removed).toEqual([CUSTOM_ID]);
  });

  it('sync hook prefers a fresh-geometry resync over the stale snapshot', () => {
    // Regression (#customRender): replaying the cached `lastParams` after a
    // project switch stranded the custom layer on the previous project's
    // geometry (store 502 shots, custom stuck at 420). The hook must call the
    // injected resync (which reads current store geometry) and NOT replay.
    const { map } = makeFakeMap();
    const resync = vi.fn();
    const c = new SurveyCustomController(map, undefined, { resync });
    c.sync(makeParams()); // populates lastParams with this snapshot
    const syncSpy = vi.spyOn(c, 'sync');
    (c as unknown as { runSyncHook(): void }).runSyncHook();
    expect(resync).toHaveBeenCalledOnce();
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('sync hook falls back to the cached snapshot when no resync is wired', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    const params = makeParams();
    c.sync(params);
    const syncSpy = vi.spyOn(c, 'sync');
    (c as unknown as { runSyncHook(): void }).runSyncHook();
    expect(syncSpy).toHaveBeenCalledOnce();
    expect(syncSpy.mock.calls[0]?.[0]).toBe(params);
  });

  it('applies stored visibility toggles to the layer, including on first enable', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    // Toggles set BEFORE the first sync must be applied to the fresh layer so an
    // enable never silently shows geometry the user hid.
    c.setShotsVisible(false);
    c.setStationsVisible(false);
    c.setReferenceShotsVisible(false);
    c.sync(makeParams());
    const layer = h.layerState.last;
    expect(layer).not.toBeNull();
    expect(layer?.shotsVisible).toBe(false);
    expect(layer?.stationsVisible).toBe(false);
    expect(layer?.referenceShotsVisible).toBe(false);

    // Later toggles reach the live layer directly.
    c.setShotsVisible(true);
    expect(layer?.shotsVisible).toBe(true);
  });

  it('is unconditional: stays active across re-syncs (no gate)', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.sync(makeParams());
    expect(c.isActive()).toBe(true);
    // A second sync is a refresh (update()), never a disable - the custom layer
    // is the sole renderer.
    c.sync(makeParams());
    expect(c.isActive()).toBe(true);
  });

  it('destroy() removes the custom layer (no stock to restore)', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { map, removed } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.sync(makeParams());
    expect(c.isActive()).toBe(true);
    c.destroy();
    expect(c.isActive()).toBe(false);
    expect(removed).toContain(CUSTOM_ID);
  });
});

describe('SurveyCustomController dispose (unmount-lite hook + cache release)', () => {
  // The controller installs its window sync hook only when `window` is defined;
  // the node test env has none, so stub a bare window per test and restore it.
  const realWindow = (globalThis as unknown as { window?: unknown }).window;
  beforeEach(() => {
    h.layerState.disabledAfterAdd = false;
    h.layerState.last = null;
    (globalThis as unknown as { window: unknown }).window = {};
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (realWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
    else (globalThis as unknown as { window: unknown }).window = realWindow;
  });

  it('dispose() removes the window sync hook and a later sync() is inert', () => {
    const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.sync(makeParams());
    const layer = h.layerState.last!;
    expect(typeof win[CUSTOM_RENDER_SYNC_HOOK]).toBe('function'); // hook installed
    const updatesBefore = layer.updateCalls;

    c.dispose();
    expect(win[CUSTOM_RENDER_SYNC_HOOK]).toBeUndefined(); // hook removed
    // dispose() must NOT touch the map (map.remove() handles GL teardown), and a
    // later sync() rebuilds nothing.
    c.sync(makeParams());
    expect(layer.updateCalls).toBe(updatesBefore); // inert: disposed guard bails
  });
});

describe('SurveyCustomController onActiveChange (stock-suppression signal)', () => {
  beforeEach(() => {
    h.layerState.disabledAfterAdd = false;
    h.layerState.disabledReason = 'program-link-failed';
    h.layerState.last = null;
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('fires true once when the custom layer starts drawing; a re-sync does not re-fire', () => {
    const calls: boolean[] = [];
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map, undefined, { onActiveChange: (a) => calls.push(a) });
    c.sync(makeParams());
    expect(calls).toEqual([true]);
    // A re-sync is a refresh, not a transition - must NOT re-fire.
    c.sync(makeParams());
    expect(calls).toEqual([true]);
  });

  it('does NOT fire true when the custom layer fails to initialize', () => {
    h.layerState.disabledAfterAdd = true;
    h.layerState.disabledReason = 'webgl2-unavailable';
    const calls: boolean[] = [];
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map, undefined, { onActiveChange: (a) => calls.push(a) });
    c.sync(makeParams());
    // active never became true, so no suppression signal fires.
    expect(calls).toEqual([]);
  });

  it('does NOT fire false on a fatal self-disable (must NOT republish stock)', () => {
    // The fatal path removes the layer WITHOUT firing onActiveChange(false):
    // firing it would drive SurveyLayer to republish the stock bulk sources,
    // exactly the fallback this stage removes. The survey stays blank.
    const holder: { fn: (() => void) | null } = { fn: null };
    const calls: boolean[] = [];
    const fatals: string[] = [];
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map, undefined, {
      onActiveChange: (a) => calls.push(a),
      onFatal: (r) => fatals.push(r),
      scheduleRestore: (fn) => { holder.fn = fn; },
    });
    c.sync(makeParams());
    expect(calls).toEqual([true]);
    h.layerState.last?.onSelfDisable?.('gl-error-0x502');
    holder.fn?.();
    // onFatal fired; onActiveChange stays at [true] (no stock republish).
    expect(fatals).toEqual(['gl-error-0x502']);
    expect(calls).toEqual([true]);
  });

  it('fires false on destroy() when active (non-fatal teardown republishes stock)', () => {
    const calls: boolean[] = [];
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map, undefined, { onActiveChange: (a) => calls.push(a) });
    c.sync(makeParams());
    c.destroy();
    expect(calls).toEqual([true, false]);
  });

  it('a fatal self-disable latches: a later sync() does not re-enable', () => {
    // Under the sole-renderer contract a fatal GL fault is terminal: the layer is
    // removed and the controller latches `fatal`, so any later geometry flush
    // (sync) is a no-op rather than a flip-flop that would re-create the layer
    // that just failed. Ordering guard: the layer is removed exactly once.
    const holder: { fn: (() => void) | null } = { fn: null };
    const calls: boolean[] = [];
    const fatals: string[] = [];
    const { map, removed } = makeFakeMap();
    const c = new SurveyCustomController(map, undefined, {
      onActiveChange: (a) => calls.push(a),
      onFatal: (r) => fatals.push(r),
      scheduleRestore: (fn) => { holder.fn = fn; },
    });
    c.sync(makeParams());
    expect(calls).toEqual([true]);
    h.layerState.last?.onSelfDisable?.('gl-error-0x502');
    holder.fn?.(); // deferred fatal teardown
    expect(fatals).toEqual(['gl-error-0x502']);
    expect(removed).toEqual([CUSTOM_ID]);
    // Re-entrant / later sync is inert (fatal latch), never re-enabling.
    c.sync(makeParams());
    expect(removed).toEqual([CUSTOM_ID]);
    expect(fatals).toEqual(['gl-error-0x502']); // onFatal fires at most once
    expect(calls).toEqual([true]);
  });
});

describe('SurveyCustomController color-only fast path', () => {
  beforeEach(() => {
    h.layerState.disabledAfterAdd = false;
    h.layerState.last = null;
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  // Shared geometry + themeColors refs so only the toggled color global differs
  // (mirrors production, where this.themeColors is a stable instance field).
  const scenario = () => {
    const themeColors = makeParams().colorCtx.themeColors;
    const surveyData = makeFixture();
    const base = { gpsOrigin: null, shotWidthPx: 2, stationRadiusPx: 3, stationStrokePx: 1 };
    const ctx = (over: Record<string, unknown>): CustomSyncParams['colorCtx'] =>
      ({ showDepthGradient: false, showIssueSeverity: false, depthRange: { min: 0, max: 1 }, themeColors, ...over }) as unknown as CustomSyncParams['colorCtx'];
    return { surveyData, base, ctx };
  };

  it('a pure color-global change re-uploads colors, no rebuild or layer re-create', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    const { surveyData, base, ctx } = scenario();
    c.sync({ ...base, surveyData, colorCtx: ctx({}) });
    const layer = h.layerState.last!;
    expect(layer.updateColorsCalls).toBe(0);
    // Toggle depth gradient ON: same geometry + themeColors -> color-only path.
    c.sync({ ...base, surveyData, colorCtx: ctx({ showDepthGradient: true }) });
    expect(h.layerState.last).toBe(layer); // no re-create
    expect(layer.updateColorsCalls).toBe(1); // colors re-uploaded
    expect(layer.updateCalls).toBe(0); // NOT a full rebuild
    expect(layer.uploadCalls).toBe(0); // NOT the geometry-incremental path
  });

  it('a geometry edit with stable colors still takes the incremental path', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    const { surveyData, base, ctx } = scenario();
    const color = ctx({});
    c.sync({ ...base, surveyData, colorCtx: color });
    const layer = h.layerState.last!;
    // Move a station (same colorCtx ref) -> geometry incremental, not color-only.
    const moved = makeFixture();
    moved.stationCoords[3] = 55; // station 1's x
    c.sync({ ...base, surveyData: moved, colorCtx: color });
    expect(layer.updateColorsCalls).toBe(0);
    expect(layer.updateCalls).toBe(0);
    expect(layer.uploadCalls).toBeGreaterThan(0);
  });

  it('a colour-scale preview re-uploads colours only, and the next sync replaces it exactly', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    const { surveyData, base, ctx } = scenario();
    const committed = ctx({ showDepthGradient: true });
    c.sync({ ...base, surveyData, colorCtx: committed });
    const layer = h.layerState.last!;
    // Preview: colours only - no rebuild, no geometry upload.
    expect(c.previewColors(ctx({ showDepthGradient: true }))).toBe(true);
    expect(layer.previewCalls).toBe(1);
    expect(layer.updateColorsCalls).toBe(0);
    expect(layer.updateCalls).toBe(0);
    expect(layer.uploadCalls).toBe(0);
    // The user reverts (hover, then Escape): the committed context comes back
    // unchanged, which would normally be a no-op - but the buffers hold the
    // preview's approximate colours, so the controller recolours exactly.
    c.sync({ ...base, surveyData, colorCtx: committed });
    expect(layer.updateColorsCalls).toBe(1);
    expect(layer.updateCalls).toBe(0);
    // ...and only once: a further identical sync is a no-op again.
    c.sync({ ...base, surveyData, colorCtx: committed });
    expect(layer.updateColorsCalls).toBe(1);
  });

  it('drops preview order on a structural rebuild and on dispose', () => {
    const c = new SurveyCustomController(makeFakeMap().map);
    const p = makeParams();
    const cache = c as unknown as { previewOrder: Uint32Array | null };
    c.sync(p);
    c.previewColors(p.colorCtx);
    expect(cache.previewOrder).toBeInstanceOf(Uint32Array);
    c.sync({ ...p, gpsOrigin: { latitude: 21, longitude: -89 } });
    expect(cache.previewOrder).toBeNull();
    c.previewColors(p.colorCtx);
    expect(cache.previewOrder).toBeInstanceOf(Uint32Array);
    c.dispose();
    expect(cache.previewOrder).toBeNull();
  });

  it('a preview before the layer is live is refused (the caller syncs instead)', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    const { ctx } = scenario();
    expect(c.previewColors(ctx({ showDepthGradient: true }))).toBe(false);
  });

  it('a combined geometry + color change falls back to a full rebuild', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    const { surveyData, base, ctx } = scenario();
    c.sync({ ...base, surveyData, colorCtx: ctx({}) });
    const layer = h.layerState.last!;
    const moved = makeFixture();
    moved.stationCoords[3] = 55;
    c.sync({ ...base, surveyData: moved, colorCtx: ctx({ showDepthGradient: true }) });
    expect(layer.updateColorsCalls).toBe(0);
    expect(layer.uploadCalls).toBe(0);
    expect(layer.updateCalls).toBe(1); // full rebuild via update()
  });
});

describe('SurveyCustomController highlight width/radius resolution (C2)', () => {
  beforeEach(() => {
    h.layerState.disabledAfterAdd = false;
    h.layerState.last = null;
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const dataOf = (): CustomRenderData => h.layerState.last!.data as CustomRenderData;

  it('falls back to the baked stock ratios when no config sizes are passed', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.sync(makeParams()); // shotWidthPx 2, stationRadiusPx 3, no hover/selection px
    const d = dataOf();
    expect(d.lineHoverWidthMul).toBe(2); // default 4/2
    expect(d.lineSelectWidthMul).toBe(2.5); // default 5/2
    expect(d.circleHoverSizeMul).toBe(1.5); // default 6/4
    expect(d.circleSelectSizeMul).toBe(1.25); // default 5/4
  });

  it('derives the ratios from configured absolute px (independent of base)', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.sync({
      ...makeParams(),
      shotWidthPx: 2,
      shotHoverWidthPx: 5, // 5/2 = 2.5x
      shotSelectionWidthPx: 3, // 3/2 = 1.5x
      stationRadiusPx: 4,
      stationHoverRadiusPx: 10, // 10/4 = 2.5x
      stationSelectionRadiusPx: 6, // 6/4 = 1.5x
    });
    const d = dataOf();
    expect(d.lineHoverWidthMul).toBeCloseTo(2.5);
    expect(d.lineSelectWidthMul).toBeCloseTo(1.5);
    expect(d.circleHoverSizeMul).toBeCloseTo(2.5);
    expect(d.circleSelectSizeMul).toBeCloseTo(1.5);
  });

  // The station pick sizes a marker's drawn disc with this, so it must follow
  // the circle shader: highlight size wins over the zero-datum 2x.
  it('stationSizeMul follows the shader: hover, then selection, then zero-datum 2x', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.sync({ ...makeParams(), stationRadiusPx: 4, stationHoverRadiusPx: 10, stationSelectionRadiusPx: 6 });
    expect(c.stationSizeMul(1, false)).toBe(1);
    expect(c.stationSizeMul(1, true)).toBe(2);
    c.setLineSelect([1]);
    expect(c.stationSizeMul(1, false)).toBeCloseTo(1.5);
    expect(c.stationSizeMul(1, true)).toBeCloseTo(1.5); // not 2, not 3
    expect(c.stationSizeMul(2, true)).toBe(2); // another line: unaffected
    c.setLineHover([1]);
    expect(c.stationSizeMul(1, false)).toBeCloseTo(2.5); // hover wins over selection
    c.clearHighlights();
    expect(c.stationSizeMul(1, true)).toBe(2);
  });

  it('shotWidthMul never thins a selected line that is hovered', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.sync({ ...makeParams(), shotWidthPx: 2, shotHoverWidthPx: 4, shotSelectionWidthPx: 5 });
    c.setLineHover([1]);
    expect(c.shotWidthMul(1)).toBeCloseTo(2);
    c.setLineSelect([1]);
    expect(c.shotWidthMul(1)).toBeCloseTo(2.5);
    c.setLineHover([]);
    expect(c.shotWidthMul(1)).toBeCloseTo(2.5);
  });

  it('shotWidthMul follows the line shader: hover, then selection, else 1', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.sync({ ...makeParams(), shotWidthPx: 2, shotHoverWidthPx: 5, shotSelectionWidthPx: 3 });
    expect(c.shotWidthMul(1)).toBe(1);
    c.setLineSelect([1]);
    expect(c.shotWidthMul(1)).toBeCloseTo(1.5);
    expect(c.shotWidthMul(2)).toBe(1);
    c.setLineHover([1]);
    expect(c.shotWidthMul(1)).toBeCloseTo(2.5);
    c.clearHighlights();
    expect(c.shotWidthMul(1)).toBe(1);
  });
});

/**
 * The selection's line draws above every rank (#700 review):
 * `setRaisedLine` reorders only the two index buffers, and every build keeps
 * the raise. Fixture: line 1 is a Normal then a Reference shot (stations 0-1
 * real, 2 reference-only), line 2 one Jump shot (stations 3-4), line 3 a
 * lone station with no leg (5, ranks as a jump). Segments: 0 and 1 in line
 * 1, 2 in line 2.
 */
describe('SurveyCustomController raised line', () => {
  beforeEach(() => {
    h.layerState.disabledAfterAdd = false;
    h.layerState.last = null;
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const params = (): CustomSyncParams => {
    const d = emptySurveyData();
    const sec = (id: number, shotOffset: number, shotCount: number) => ({
      id, name: `S${id}`, surveyor: null, date: null, color: '#ff0000', direction: 'in' as never, quality: 0,
      next_shot_id: shotCount, shotOffset, shotCount,
    });
    d.lines = [sec(1, 0, 2), sec(2, 2, 1), sec(3, 3, 0)];
    d.shotCount = 3;
    d.shotIds = new Uint32Array([0, 1, 0]);
    d.shotLineIds = new Uint32Array([1, 1, 2]);
    d.shotFlags = new Uint8Array([0, shotKindToFlags('Reference'), shotKindToFlags('Jump')]);
    d.stationCount = 6;
    d.stationLineIds = new Uint32Array([1, 1, 1, 2, 2, 3]);
    d.stationIndices = new Uint32Array([0, 1, 2, 0, 1, 0]);
    d.stationCoords = new Float64Array([0, 0, 0, 10, 0, -1, 10, 10, -2, 0, 5, 0, 10, 5, 0, 20, 20, 0]);
    d.stationFlags = new Uint8Array(6);
    return { ...makeParams(), surveyData: d };
  };
  const layer = () => h.layerState.last!;
  const data = (): CustomRenderData => layer().data as CustomRenderData;
  const drawnSegments = () => Array.from({ length: data().line.segmentCount }, (_, k) => data().line.indices[k * 6]! / 4);
  const drawnCircles = () =>
    Array.from({ length: data().circle.stationCount }, (_, k) => data().circle.indices[k * 6]! / 4);
  const REF_JUMP_REAL = { segments: [1, 2, 0], circles: [2, 3, 4, 5, 0, 1] };
  // Line 1 raised: above the rest, its own reference still under its real line.
  const RAISED_1 = { segments: [2, 1, 0], circles: [3, 4, 5, 2, 0, 1] };

  it('draws the raised line on top, re-uploading only the index buffers that moved', () => {
    const { map } = makeFakeMap();
    let repaints = 0;
    (map as unknown as { triggerRepaint: () => void }).triggerRepaint = () => {
      repaints++;
    };
    const c = new SurveyCustomController(map);
    c.sync(params());
    expect({ segments: drawnSegments(), circles: drawnCircles() }).toEqual(REF_JUMP_REAL);
    const updates = layer().updateCalls;
    const r0 = repaints;

    c.setRaisedLine(1);
    expect({ segments: drawnSegments(), circles: drawnCircles() }).toEqual(RAISED_1);
    expect([layer().lineIndexUploads, layer().circleIndexUploads]).toEqual([1, 1]);
    expect(repaints).toBe(r0 + 1);

    c.setRaisedLine(1); // unchanged: nothing to do
    expect([layer().lineIndexUploads, layer().circleIndexUploads]).toEqual([1, 1]);
    expect(repaints).toBe(r0 + 1);

    // Line 3 has no shot: the segments fall back to rank, its station goes last.
    c.setRaisedLine(3);
    expect({ segments: drawnSegments(), circles: drawnCircles() }).toEqual({
      segments: REF_JUMP_REAL.segments, circles: [2, 3, 4, 0, 1, 5],
    });
    expect([layer().lineIndexUploads, layer().circleIndexUploads]).toEqual([2, 2]);

    c.setRaisedLine(null); // only the circle order moves back
    expect({ segments: drawnSegments(), circles: drawnCircles() }).toEqual(REF_JUMP_REAL);
    expect([layer().lineIndexUploads, layer().circleIndexUploads]).toEqual([2, 3]);
    expect(repaints).toBe(r0 + 3);
    expect(layer().updateCalls).toBe(updates); // never a rebuild
  });

  it('a build keeps the raise, including one set before the first build', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.setRaisedLine(1);
    c.sync(params());
    expect({ segments: drawnSegments(), circles: drawnCircles() }).toEqual(RAISED_1);
    // A full rebuild (new geometry) re-applies it.
    const first = layer();
    const updates = first.updateCalls;
    const p = params();
    p.surveyData.stationCoords[0] = 5;
    c.sync({ ...p, shotWidthPx: 3 });
    expect(layer()).toBe(first);
    expect(first.updateCalls).toBe(updates + 1);
    expect({ segments: drawnSegments(), circles: drawnCircles() }).toEqual(RAISED_1);
  });

  it('draws higher-severity stations on top in Survey Issues mode across build, color-only, raise, and overlay transitions (#843 U6)', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    const base = params();
    const baseScores = {
      shotScore: new Float32Array(base.surveyData.shotCount),
      // Station 2 (reference-only on line 1) has a warning (1), station 3
      // (jump on line 2) has an error (3); real stations 0, 1 and lone 5 are 0.
      stationScore: Float32Array.from([0, 0, 1, 3, 0, 0]),
    };

    // 1. Start in plain line-color mode -> standard rank order.
    c.sync(base);
    expect(drawnCircles()).toEqual(REF_JUMP_REAL.circles);
    const updates0 = layer().updateCalls;

    // 2. Toggle Survey Issues ON (color-only fast path) -> circle indices
    //    reorder and upload without a full rebuild; warning (2) and error (3)
    //    paint last (on top of healthy real stations 0, 1).
    const issueParams: CustomSyncParams = {
      ...base,
      colorCtx: { ...base.colorCtx, showIssueSeverity: true, issueScores: baseScores },
    };
    c.sync(issueParams);
    expect(layer().updateCalls).toBe(updates0); // color-only, not a full rebuild
    expect(layer().circleIndexUploads).toBe(1);
    expect(drawnCircles()).toEqual([4, 5, 0, 1, 2, 3]);

    // Parity against a fresh from-scratch build with the same Survey Issues input.
    const fresh = new SurveyCustomController(makeFakeMap().map);
    fresh.sync(issueParams);
    expect(drawnCircles()).toEqual([4, 5, 0, 1, 2, 3]);
    fresh.destroy();
    c.destroy();

    const c2 = new SurveyCustomController(makeFakeMap().map);
    c2.sync(issueParams);
    expect(drawnCircles()).toEqual([4, 5, 0, 1, 2, 3]);
    const u2 = layer().updateCalls;

    // 3. Selecting a healthy line (line 3 -> station 5) raises it among equal
    //    (score 0) stations, but NEVER lets green station 5 paint over warning
    //    station 2 or error station 3.
    c2.setRaisedLine(3);
    expect(drawnCircles()).toEqual([4, 0, 1, 5, 2, 3]);
    expect(layer().circleIndexUploads).toBe(1);

    // 4. Updating scores (e.g. ignoring the warning on station 2 -> score 0)
    //    moves station 2 back beneath healthy real/raised stations via color-only.
    const resolvedScores = {
      shotScore: new Float32Array(base.surveyData.shotCount),
      stationScore: Float32Array.from([0, 0, 0, 3, 0, 0]),
    };
    const resolvedParams: CustomSyncParams = {
      ...base,
      colorCtx: { ...base.colorCtx, showIssueSeverity: true, issueScores: resolvedScores },
    };
    c2.sync(resolvedParams);
    expect(layer().updateCalls).toBe(u2);
    expect(drawnCircles()).toEqual([2, 4, 0, 1, 5, 3]);
    expect(layer().circleIndexUploads).toBe(2);

    // 5. Entering Plan idle tint, an analytical overlay, or Move Comment tint
    //    overrides Survey Issues and restores standard rank + raised draw order;
    //    exiting each restores severity draw order.
    c2.sync({ ...resolvedParams, colorCtx: { ...resolvedParams.colorCtx, planIdleTint: true } });
    expect(drawnCircles()).toEqual([2, 3, 4, 0, 1, 5]);
    c2.sync(resolvedParams);
    expect(drawnCircles()).toEqual([2, 4, 0, 1, 5, 3]);
    c2.sync({
      ...resolvedParams,
      colorCtx: {
        ...resolvedParams.colorCtx,
        themeColors: { ...resolvedParams.colorCtx.themeColors, grayLine: '#808080' },
        overlay: { mode: 'distance', shots: new Map(), stations: new Map(), max: 10 },
      },
    });
    expect(drawnCircles()).toEqual([2, 3, 4, 0, 1, 5]);
    c2.sync(resolvedParams);
    expect(drawnCircles()).toEqual([2, 4, 0, 1, 5, 3]);
    c2.sync({ ...resolvedParams, colorCtx: { ...resolvedParams.colorCtx, commentTint: true } });
    expect(drawnCircles()).toEqual([2, 3, 4, 0, 1, 5]);
    c2.sync(resolvedParams);
    expect(drawnCircles()).toEqual([2, 4, 0, 1, 5, 3]);

    // 6. Turning Survey Issues OFF restores normal rank + raised draw order.
    c2.sync(base);
    expect(layer().updateCalls).toBe(u2);
    expect(drawnCircles()).toEqual([2, 3, 4, 0, 1, 5]);
    c2.destroy();
  });
});

/**
 * Plan-mode idle tint (#395 revision): `buildCustomDimState`'s `planIdleDim`
 * output. The per-vertex GAS_DIM_LEVEL/anchored-wins-over-idle precedence itself
 * is exercised through `colorResolvers.test.ts` (color) and the gas-planning e2e
 * spec (the full renderer, incl. this dim path).
 */
describe('buildCustomDimState plan-idle tint (#395 revision)', () => {
  const noSets = new Set<number>();

  it('carries planIdleDim through untouched when no gas-reach mode is active', () => {
    const off = buildCustomDimState(noSets, noSets, noSets, false, null, false);
    expect(off.planIdleDim).toBe(false);
    const on = buildCustomDimState(noSets, noSets, noSets, false, null, true);
    expect(on.planIdleDim).toBe(true);
  });

  it('defaults planIdleDim to false when the caller omits it', () => {
    const state = buildCustomDimState(noSets, noSets, noSets, false, null);
    expect(state.planIdleDim).toBe(false);
  });
});

/**
 * The per-vertex dim VALUES the plan-idle tint actually produces
 * (controller.ts `dimForStation`/`dimForShot`: `gasDim || planIdleDim ?
 * GAS_DIM_LEVEL : 0`). The `buildCustomDimState` suite above only pins the flag
 * pass-through; this drives a real `sync()` + `setDimming()` so removing the
 * `|| planIdleDim` read fails on the built `circle.dim` buffer, not just on the
 * state object.
 */
describe('SurveyCustomController plan-idle tint dim buffer (#395 revision)', () => {
  beforeEach(() => {
    h.layerState.disabledAfterAdd = false;
    h.layerState.last = null;
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const dataOf = (): CustomRenderData => h.layerState.last!.data as CustomRenderData;
  const noSets = new Set<number>();

  it('dims an anchored line fully (1) and everything else at GAS_DIM_LEVEL when idle', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.sync(makeParams());
    // Fixture: line 1 owns stations 0-2 (rows 0-2), line 2 owns station 0
    // (row 3). Anchor line 1; the idle tint should still reach line 2's
    // un-anchored station.
    c.setDimming(buildCustomDimState(new Set([1]), noSets, noSets, false, null, true));
    const dim = dataOf().circle.dim;
    // 4 vertices (corners) per station.
    for (let i = 0; i < 3 * 4; i++) expect(dim[i]).toBe(1);
    for (let i = 3 * 4; i < 4 * 4; i++) expect(dim[i]).toBe(GAS_DIM_LEVEL);
  });

  it('dims nothing when planIdleDim is false and no other dim source is set', () => {
    const { map } = makeFakeMap();
    const c = new SurveyCustomController(map);
    c.sync(makeParams());
    c.setDimming(buildCustomDimState(noSets, noSets, noSets, false, null, false));
    const dim = dataOf().circle.dim;
    for (let i = 0; i < dim.length; i++) expect(dim[i]).toBe(0);
  });
});
