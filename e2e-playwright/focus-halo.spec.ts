import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  seedProjectWithLines,
  waitForMapReady,
  waitForDrawnStations,
  getDrawnGeometry,
  getFocusHalo,
  readCanvasPixel,
  type LineSeed,
  type PixelRgba,
} from './helpers/app';

/**
 * The focus halo: the outline below the survey geometry around the selected and
 * hovered station, shot or line. It is a custom GL layer, so what it draws is
 * read from `__stalagmight_focus_halo__` and from painted pixels.
 */

const lineSeeds: LineSeed[] = [
  {
    name: 'Halo Main',
    direction: 'in',
    shots: [
      { azimuth_in: 45, azimuth_out: 225, length: 10, depth_in: -1, depth_out: -3 },
      { azimuth_in: 90, azimuth_out: 270, length: 12, depth_in: -3, depth_out: -6 },
      { azimuth_in: 120, azimuth_out: 300, length: 6, depth_in: -6, depth_out: -4, kind: 'Reference' },
    ],
  },
];

interface HaloWindow {
  __stalagmight_map__: {
    getLayersOrder: () => string[];
    getZoom: () => number;
    jumpTo: (o: { center: [number, number]; zoom: number }) => void;
    on: (ev: string, cb: () => void) => void;
    off: (ev: string, cb: () => void) => void;
    once: (ev: string, cb: () => void) => void;
  };
  __stalagmight_geometry__: () => { stations: { lngLat: [number, number] }[] };
  __E2E_TEST__: { uiStore: { getState: () => Record<string, (...args: unknown[]) => void> } };
}

/** Call a uiStore action. */
function ui(page: Page, action: string, ...args: unknown[]): Promise<void> {
  return page.evaluate(
    ([name, params]) => {
      const w = window as unknown as HaloWindow;
      w.__E2E_TEST__.uiStore.getState()[name]!(...params);
    },
    [action, args] as const,
  );
}

async function boot(page: Page): Promise<{ lineId: number; shotId: number }> {
  await setupMockedPage(page);
  await createProject(page, 'Halo');
  await seedProjectWithLines(page, lineSeeds);
  await waitForMapReady(page);
  await waitForDrawnStations(page, 4);
  // The mock puts stations 10 m apart; zoom in until each has pixels of its own.
  await page.evaluate(() => {
    const w = window as unknown as HaloWindow;
    const { stations } = w.__stalagmight_geometry__();
    const lng = stations.reduce((sum, s) => sum + s.lngLat[0], 0) / stations.length;
    const lat = stations.reduce((sum, s) => sum + s.lngLat[1], 0) / stations.length;
    w.__stalagmight_map__.jumpTo({ center: [lng, lat], zoom: w.__stalagmight_map__.getZoom() + 4 });
  });
  await page.getByTestId('toolbar-import-button').hover();
  await ui(page, 'clearSelection');
  const shot = (await getDrawnGeometry(page)).shots[1]!;
  return { lineId: shot.lineId, shotId: shot.shotId };
}

const settled = async (page: Page): Promise<void> => {
  await expect.poll(async () => (await getFocusHalo(page))?.pulsing, { timeout: 10000 }).toBe(false);
};

/** Map repaints during `ms` of leaving the page alone. */
function repaintsDuring(page: Page, ms: number): Promise<number> {
  return page.evaluate(async (wait) => {
    const map = (window as unknown as HaloWindow).__stalagmight_map__;
    let count = 0;
    const onRender = (): void => void count++;
    map.on('render', onRender);
    await new Promise((resolve) => setTimeout(resolve, wait));
    map.off('render', onRender);
    return count;
  }, ms);
}

const distance = (a: PixelRgba, b: PixelRgba): number =>
  Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

test.describe('Focus halo', () => {
  test('outlines the selected station, shot and line below the survey', async ({ page }) => {
    const { lineId, shotId } = await boot(page);
    expect((await getFocusHalo(page))?.groups).toEqual([]);

    await ui(page, 'setSelection', { type: 'station', stationRef: { line_id: lineId, station_index: 1 } });
    await expect.poll(async () => (await getFocusHalo(page))?.groups).toEqual([{ selected: true, shots: 0, stations: 1 }]);
    await ui(page, 'setSelection', { type: 'shot', lineId, shotId });
    await expect.poll(async () => (await getFocusHalo(page))?.groups).toEqual([{ selected: true, shots: 1, stations: 0 }]);
    await ui(page, 'setSelection', { type: 'line', lineId });
    await expect.poll(async () => (await getFocusHalo(page))?.groups).toEqual([{ selected: true, shots: 3, stations: 0 }]);

    const order = await page.evaluate(() => (window as unknown as HaloWindow).__stalagmight_map__.getLayersOrder());
    expect(order.indexOf('survey-focus-halo')).toBeGreaterThan(-1);
    // Below the closure lines as well, which its opaque gap would hide.
    expect(order.indexOf('survey-loop-closures')).toBe(order.indexOf('survey-focus-halo') + 1);
    expect(order.indexOf('survey-custom-render')).toBeGreaterThan(order.indexOf('survey-loop-closures'));

    await ui(page, 'clearSelection');
    await expect.poll(async () => (await getFocusHalo(page))?.groups).toEqual([]);
  });

  test('pulses on selection, then lets the map go idle and stay idle', async ({ page }) => {
    const { lineId } = await boot(page);
    await page.evaluate((id) => {
      const w = window as unknown as HaloWindow & { __haloIdle__?: boolean };
      w.__E2E_TEST__.uiStore.getState().setSelection!({ type: 'line', lineId: id });
      w.__stalagmight_map__.once('idle', () => (w.__haloIdle__ = true));
    }, lineId);
    await expect.poll(async () => (await getFocusHalo(page))?.pulsing).toBe(true);
    await expect.poll(async () => (await getFocusHalo(page))?.strength ?? 0).toBeGreaterThan(0.3);
    await settled(page);
    expect((await getFocusHalo(page))?.strength).toBe(0);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __haloIdle__?: boolean }).__haloIdle__), { timeout: 10000 })
      .toBe(true);
    expect(await repaintsDuring(page, 600)).toBe(0);
  });

  test('a selection made before the map exists is outlined and pulses once it does', async ({ page }) => {
    const { lineId } = await boot(page);
    const hasMap = (): Promise<boolean> =>
      page.evaluate(() => Boolean((window as unknown as Partial<HaloWindow>).__stalagmight_map__));
    await ui(page, 'setView', 'global');
    await expect.poll(hasMap).toBe(false);
    await ui(page, 'setSelection', { type: 'line', lineId });
    await ui(page, 'setView', 'single');
    await expect.poll(async () => (await getFocusHalo(page))?.pulsing, { timeout: 10000 }).toBe(true);
    expect((await getFocusHalo(page))?.groups).toEqual([{ selected: true, shots: 3, stations: 0 }]);
    await settled(page);
  });

  test('a hover is steady from the first frame', async ({ page }) => {
    const { lineId, shotId } = await boot(page);
    await ui(page, 'setHoveredShot', { lineId, shotId });
    await expect
      .poll(() => getFocusHalo(page))
      .toMatchObject({ groups: [{ selected: false, shots: 1, stations: 0 }], pulsing: false, strength: 0 });
    await ui(page, 'setHoveredShot', null);
    await expect.poll(async () => (await getFocusHalo(page))?.groups).toEqual([]);
  });

  test('never animates under reduced motion or on the e-ink theme', async ({ page }) => {
    const { lineId } = await boot(page);
    const steadyFor = async (stationIndex: number): Promise<void> => {
      await ui(page, 'setSelection', { type: 'station', stationRef: { line_id: lineId, station_index: stationIndex } });
      const seen = await page.evaluate(async () => {
        const halo = (window as unknown as { __stalagmight_focus_halo__: () => { pulsing: boolean; stations: number } })
          .__stalagmight_focus_halo__;
        const samples: { pulsing: boolean; stations: number }[] = [];
        for (let i = 0; i < 20; i++) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          samples.push(halo());
        }
        return { drawn: samples[samples.length - 1]!.stations, pulsing: samples.some((s) => s.pulsing) };
      });
      expect(seen).toEqual({ drawn: 1, pulsing: false });
    };
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await steadyFor(1);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => (document.documentElement.dataset.theme = 'kaleido_eink'));
    await steadyFor(2);
  });

  test('paints a gap and a casing around the shot and leaves its color alone', async ({ page }) => {
    const { lineId, shotId } = await boot(page);
    // Imagery off, so the canvas around the shot is the theme's background.
    await ui(page, 'toggleDisplay', 'showSatellite');
    const shot = (await getDrawnGeometry(page)).shots.find((s) => s.shotId === shotId)!;
    const { x, y } = shot.mid;
    const at = (dy: number): Promise<PixelRgba> => readCanvasPixel(page, x, y + dy);
    const background = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--cc-map-background').trim(),
    );
    const canvas = [1, 3, 5].map((i) => parseInt(background.slice(i, i + 2), 16)) as unknown as PixelRgba;
    await expect.poll(async () => distance(await at(7.5), canvas)).toBeLessThan(12);
    const core = await at(0);

    await ui(page, 'setSelection', { type: 'shot', lineId, shotId });
    await expect.poll(async () => (await getFocusHalo(page))?.shots).toBe(1);
    await settled(page);
    expect(distance(await at(0), core)).toBeLessThan(12);
    expect(distance(await at(4), canvas)).toBeLessThan(12); // the gap
    for (const dy of [7.5, -7.5]) expect(distance(await at(dy), canvas)).toBeGreaterThan(80); // the casing
  });

  test('follows the shots, stations and reference toggles', async ({ page }) => {
    const { lineId } = await boot(page);
    await ui(page, 'setSelection', { type: 'line', lineId });
    await expect.poll(async () => (await getFocusHalo(page))?.shots).toBe(3);
    await ui(page, 'toggleDisplay', 'showReferenceShots');
    await expect.poll(async () => (await getFocusHalo(page))?.shots).toBe(2);
    await ui(page, 'toggleDisplay', 'showShots');
    await expect.poll(() => getFocusHalo(page)).toMatchObject({ shots: 0, stations: 3 });
    await ui(page, 'toggleDisplay', 'showStations');
    await expect.poll(async () => (await getFocusHalo(page))?.groups).toEqual([]);
  });
});
