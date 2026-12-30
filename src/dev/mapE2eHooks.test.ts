// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { installMapE2eHooks, type MapE2eSurveyLayer, type SemanticMapTarget } from './mapE2eHooks';

type HookWindow = Window & {
  __stalagmight_map_interaction__?: () => number;
  __stalagmight_set_map_target__?: (target: SemanticMapTarget) => boolean;
  __stalagmight_clear_map_target__?: () => void;
  __stalagmight_focus_halo__?: () => unknown;
};

afterEach(() => {
  delete (window as HookWindow).__stalagmight_map_interaction__;
  delete (window as HookWindow).__stalagmight_set_map_target__;
  delete (window as HookWindow).__stalagmight_clear_map_target__;
});

describe('map E2E controls', () => {
  it('exposes semantic controls only when the caller enables them', () => {
    const setSemanticTargetPreference = vi.fn();
    const dispose = installMapE2eHooks({
      surveyLayer: () => ({
        enumerateGeometry: () => null,
        measuredPathDrawnCounts: () => ({ shots: 0, stations: 0 }),
        dragGhostOffset: () => null,
        focusHaloSnapshot: () => null,
        setSemanticTargetPreference,
        labelSnapshot: () => [],
      }),
      toMeters: () => ({ x: 0, y: 0 }),
    });

    expect((window as HookWindow).__stalagmight_map_interaction__).toBeUndefined();
    expect((window as HookWindow).__stalagmight_set_map_target__).toBeUndefined();
    expect((window as HookWindow).__stalagmight_clear_map_target__).toBeUndefined();
    dispose();
  });

  it('reads the focus halo off the live layer, and nothing without one', () => {
    const halo = { shots: 1, stations: 0, groups: [], pulsing: true, strength: 0.5 };
    const layer = { focusHaloSnapshot: () => halo } as unknown as MapE2eSurveyLayer;
    let current: MapE2eSurveyLayer | null = null;
    const dispose = installMapE2eHooks({ surveyLayer: () => current, toMeters: () => ({ x: 0, y: 0 }) });
    const hook = (): unknown => (window as HookWindow).__stalagmight_focus_halo__?.();
    expect(hook()).toBeNull();
    current = layer;
    expect(hook()).toBe(halo);
    dispose();
    expect((window as HookWindow).__stalagmight_focus_halo__).toBeUndefined();
  });

  it('forwards one-use targets and the interaction sequence when enabled', () => {
    const target = { featureType: 'station', lineId: 4, stationIndex: 9 } as const;
    const setSemanticTarget = vi.fn(() => true);
    const clearSemanticTarget = vi.fn();
    const dispose = installMapE2eHooks({
      surveyLayer: () => null,
      toMeters: () => ({ x: 0, y: 0 }),
      controls: {
        interactionSequence: () => 17,
        setSemanticTarget,
        clearSemanticTarget,
      },
    });

    expect((window as HookWindow).__stalagmight_map_interaction__?.()).toBe(17);
    expect((window as HookWindow).__stalagmight_set_map_target__?.(target)).toBe(true);
    expect(setSemanticTarget).toHaveBeenCalledWith(target);
    (window as HookWindow).__stalagmight_clear_map_target__?.();
    expect(clearSemanticTarget).toHaveBeenCalledOnce();

    dispose();
    expect((window as HookWindow).__stalagmight_map_interaction__).toBeUndefined();
    expect((window as HookWindow).__stalagmight_set_map_target__).toBeUndefined();
    expect((window as HookWindow).__stalagmight_clear_map_target__).toBeUndefined();
  });
});
