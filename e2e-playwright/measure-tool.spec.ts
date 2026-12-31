import { test, expect, Page } from './fixtures/coverage';
import { setupTauriMocks } from './mocks/tauri-ipc';
import {
  seedProjectWithLines,
  waitForMapReady,
  getStationScreenPositions,
  getMeasuredPathCounts,
  type LineSeed,
} from './helpers/app';

/**
 * E2E for the dual-distance ruler/measure tool (#26): direct + along-cave-line
 * distance, the drawn path and its band length, and reset behavior. The mock returns a deterministic
 * along-line distance (12.34) and a path over the first shots of the line.
 */

async function createProject(page: Page, name: string): Promise<void> {
  const newProjectBtn = page.locator('button:has-text("New Project"), h3:has-text("New Project")').first();
  await newProjectBtn.click();
  await page.waitForSelector('.fixed.inset-0');
  await page.locator('.fixed.inset-0 input').first().fill(name);
  await page.click('.fixed.inset-0 button:has-text("Create")');
  await page.waitForSelector('canvas', { timeout: 10000 });
}

const lineSeeds: LineSeed[] = [
  {
    name: 'Ruler Main',
    direction: 'in',
    shots: [
      { azimuth_in: 90, azimuth_out: 90, length: 10, depth_in: -1, depth_out: -2, left: 1, right: 1, up: 1, down: 1 },
      { azimuth_in: 90, azimuth_out: 90, length: 10, depth_in: -2, depth_out: -3, left: 1, right: 1, up: 1, down: 1 },
      { azimuth_in: 90, azimuth_out: 90, length: 10, depth_in: -3, depth_out: -4, left: 1, right: 1, up: 1, down: 1 },
    ],
  },
];

// The survey is drawn by the custom WebGL renderer, so there is no stock
// `survey-stations` layer for `queryRenderedFeatures` to read. Screen positions
// come from the app's drawn-geometry hook instead (see helpers/app.ts).

async function activeTool(page: Page): Promise<string | undefined> {
  return page.evaluate(() => {
    const stores = (window as unknown as { __E2E_TEST__?: { uiStore: { getState: () => { activeTool: string } } } }).__E2E_TEST__;
    return stores?.uiStore?.getState()?.activeTool;
  });
}

// The ruler path is drawn by a custom WebGL layer (no MapLibre
// feature-state and no vector-tile source to query), so "is the path drawn" is
// answered by how many segments/discs the layer was given.
async function countMeasuredShots(page: Page): Promise<number> {
  return (await getMeasuredPathCounts(page)).shots;
}

async function countMeasuredStations(page: Page): Promise<number> {
  return (await getMeasuredPathCounts(page)).stations;
}

async function clickStation(page: Page, index: number): Promise<void> {
  const stations = await getStationScreenPositions(page);
  const target = stations[index];
  const canvas = page.locator('canvas').first();
  const box = await canvas.boundingBox();
  if (!box || !target) throw new Error('no canvas/station');
  await page.mouse.move(box.x + target.x, box.y + target.y);
  await page.mouse.click(box.x + target.x, box.y + target.y);
}

test.describe('Measure tool - dual distance + path (#26)', () => {
  test.beforeEach(async ({ page }) => {
    await setupTauriMocks(page);
    await page.goto('/');
    await createProject(page, 'Ruler Test');
    await seedProjectWithLines(page, lineSeeds);
    await waitForMapReady(page);
    await expect.poll(async () => (await getStationScreenPositions(page)).length, { timeout: 10000 }).toBeGreaterThan(1);
    await page.keyboard.press('r');
    await expect.poll(() => activeTool(page), { timeout: 2000 }).toBe('measure');
  });

  test('shows both direct and along-line distance between two stations', async ({ page }) => {
    await clickStation(page, 0);
    await clickStation(page, 1);

    await expect(page.locator('[data-testid="measure-readout"]')).toBeVisible();
    await expect(page.locator('[data-testid="measure-direct"]')).toContainText('m');
    // Along-line resolves to the mocked value.
    await expect(page.locator('[data-testid="measure-along-line"]')).toContainText('12.3');
    await expect(page.locator('[data-testid="measure-depth-diff"]')).toContainText('m');
  });

  test('draws the path with a ring at each end, and clears them on Escape', async ({ page }) => {
    await clickStation(page, 0);
    await clickStation(page, 1);
    await expect(page.locator('[data-testid="measure-along-line"]')).toContainText('12.3');

    // Assert both: the shots side regressed once while the ends still drew.
    await expect.poll(() => countMeasuredShots(page)).toBeGreaterThan(0);
    await expect.poll(() => countMeasuredStations(page)).toBe(2);

    // Plan mode draws its route on the same shots; it must not hide the bands.
    const order = await page.evaluate(() =>
      (window as unknown as { __stalagmight_map__: { getLayersOrder(): string[] } }).__stalagmight_map__.getLayersOrder(),
    );
    expect(order).toContain('survey-gas-route');
    expect(order.indexOf('survey-measure-path-custom')).toBeGreaterThan(order.indexOf('survey-gas-route'));

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="measure-readout"]')).toHaveCount(0);
    await expect.poll(() => countMeasuredShots(page)).toBe(0);
    await expect.poll(() => countMeasuredStations(page)).toBe(0);
  });

  test('names the band length on screen and follows the zoom', async ({ page }) => {
    await clickStation(page, 0);
    await clickStation(page, 1);
    const band = page.locator('[data-testid="measure-band"]');
    await expect(band).toHaveText(/^\d+m$/);
    const before = parseInt((await band.textContent())!, 10);

    // Zoomed out four levels a meter is 16 times shorter, so the band must grow.
    await page.evaluate(() => {
      const map = (window as unknown as { __stalagmight_map__: { getZoom(): number; jumpTo(o: { zoom: number }): void } })
        .__stalagmight_map__;
      map.jumpTo({ zoom: map.getZoom() - 4 });
    });
    await expect
      .poll(async () => parseInt((await band.textContent())!, 10))
      .toBeGreaterThanOrEqual(before * 5);

    await page.keyboard.press('Escape');
    await expect(band).toHaveCount(0);
  });

  test('readout persists past the old 5-second auto-clear', async ({ page }) => {
    await clickStation(page, 0);
    await clickStation(page, 1);
    await expect(page.locator('[data-testid="measure-readout"]')).toBeVisible();
    await page.waitForTimeout(5500);
    await expect(page.locator('[data-testid="measure-readout"]')).toBeVisible();
  });

  test('switching to another tool resets the measurement + path', async ({ page }) => {
    await clickStation(page, 0);
    await clickStation(page, 1);
    await expect(page.locator('[data-testid="measure-readout"]')).toBeVisible();
    await expect.poll(() => countMeasuredShots(page)).toBeGreaterThan(0);

    await page.keyboard.press('s'); // select tool
    await expect.poll(() => activeTool(page)).toBe('select');
    await expect(page.locator('[data-testid="measure-readout"]')).toHaveCount(0);
    await expect.poll(() => countMeasuredShots(page)).toBe(0);
  });

  test('a click on a completed measurement resets and restarts', async ({ page }) => {
    await clickStation(page, 0);
    await clickStation(page, 1);
    await expect(page.locator('[data-testid="measure-readout"]')).toBeVisible();

    // A third click clears the old readout and becomes the new first point.
    await clickStation(page, 2);
    await expect(page.locator('[data-testid="measure-readout"]')).toHaveCount(0);
    // Finishing again shows a fresh readout.
    await clickStation(page, 0);
    await expect(page.locator('[data-testid="measure-readout"]')).toBeVisible();
  });
});
