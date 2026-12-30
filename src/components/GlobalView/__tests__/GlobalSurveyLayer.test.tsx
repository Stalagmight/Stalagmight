import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Map as MaplibreMap, MapMouseEvent } from 'maplibre-gl';
import GlobalSurveyLayer from '../GlobalSurveyLayer';

const { pick, metadata } = vi.hoisted(() => ({
  pick: vi.fn((_project: unknown, x: number) => ({ systemId: x < 50 ? 'A' : 'B' })),
  metadata: vi.fn((id: string) => ({ name: id, total_length: 300, station_count: 7 })),
}));

vi.mock('../customRender/globalController', () => ({
  GlobalCustomController: class {
    pick = pick;
    getSystemMetadata = metadata;
    setHover() {}
    sync() {}
    destroy() {}
  },
}));

function setup() {
  const canvas = document.createElement('canvas');
  const container = document.createElement('div');
  const handlers = new Map<string, (event: MapMouseEvent) => void>();
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    frames.set(++next, fn);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const map = {
    on: (key: string, fn: (event: MapMouseEvent) => void) => handlers.set(key, fn),
    off: (key: string) => handlers.delete(key),
    getCanvas: () => canvas,
    getContainer: () => container,
    getCenter: () => ({ lng: 0, lat: 0 }),
    getZoom: () => 10,
    getBearing: () => 0,
    getPitch: () => 0,
  } as unknown as MaplibreMap;
  const onSystemHover = vi.fn();
  const onSystemContextMenu = vi.fn();
  const layer = new GlobalSurveyLayer(map, { onSystemHover, onSystemContextMenu });
  const tooltip = container.querySelector('.globalview-survey-tooltip')!;
  const move = (x: number) => handlers.get('mousemove')!({
    point: { x, y: 1 }, originalEvent: new MouseEvent('mousemove', { clientX: x }),
  } as MapMouseEvent);
  const flush = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const fn of callbacks) fn(0);
  };
  return { layer, canvas, tooltip, onSystemHover, move, flush, frames };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('GlobalSurveyLayer hover', () => {
  it('picks the latest move once a frame and reuses tooltip rows and measurements', () => {
    const { layer, tooltip, move, flush, frames, onSystemHover } = setup();
    const measure = vi.spyOn(tooltip, 'getBoundingClientRect');
    move(1);
    move(51);
    expect(frames.size).toBe(1);
    expect(pick).not.toHaveBeenCalled();
    flush();
    expect(pick).toHaveBeenCalledTimes(1);
    expect(onSystemHover).toHaveBeenCalledWith('B');
    const nameRow = tooltip.firstElementChild;
    expect(nameRow?.textContent).toBe('B');
    move(60);
    flush();
    expect(tooltip.firstElementChild).toBe(nameRow);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(metadata).toHaveBeenCalledTimes(1);
    layer.update([]);
    move(60);
    flush();
    expect(metadata).toHaveBeenCalledTimes(2);
    move(1);
    flush();
    expect(nameRow?.textContent).toBe('A');
    layer.destroy();
  });

  it('cancels a pending pick on leave, contextmenu, and teardown', () => {
    const { layer, canvas, frames, move, flush, onSystemHover } = setup();
    move(30);
    canvas.dispatchEvent(new MouseEvent('mouseleave'));
    expect(frames.size).toBe(0);
    move(51);
    canvas.dispatchEvent(new MouseEvent('contextmenu', { clientX: 51, clientY: 10 }));
    expect(frames.size).toBe(0);
    flush();
    expect(onSystemHover).not.toHaveBeenCalled();
    move(50);
    layer.destroy();
    expect(frames.size).toBe(0);
    flush();
    expect(pick).toHaveBeenCalledTimes(1); // contextmenu pick only
  });
});
