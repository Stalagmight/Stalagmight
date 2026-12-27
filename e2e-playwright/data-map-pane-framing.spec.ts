/**
 * E2E: the Data workspace's map pane shows what it was asked to show.
 *
 * Opening the pane shrinks the map (and, in a narrow window, slides the Sections
 * dock shut) at the very moment the camera starts to move, so every test here
 * projects the target after the layout and the camera are both at rest and
 * asserts where it is inside the FINAL pane.
 *
 * The mock lays each line's stations out 10 m apart along one axis, so a 60-shot
 * line is several panes wide at point zoom.
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject, seedProjectWithLines, getDrawnGeometry, waitForDrawnStations, type LineSeed } from './helpers/app';

type Selection = { type: string; lineId?: number; shotId?: number; stationRef?: { line_id: number; station_index: number } } | null;
type Win = {
  __E2E_TEST__: {
    projectStore: { getState: () => { project: { lines: Array<{ id: number; shots: Array<{ id: number }> }> } | null } };
    uiStore: { getState: () => { appMode: string; selection: Selection; setSelection: (s: Selection) => void } };
    dataWorkspaceStore: { getState: () => { activeRowKey: string | null; mapFollow: boolean; setMapPaneOpen: (open: boolean) => void } };
  };
  __stalagmight_map__: {
    getContainer: () => HTMLElement;
    getCanvas: () => HTMLCanvasElement;
    getZoom: () => number;
    isMoving: () => boolean;
    jumpTo: (o: { center: [number, number]; zoom: number }) => void;
    getCenter: () => { lng: number; lat: number };
    panBy: (offset: [number, number], o: { animate: boolean }) => void;
  };
};

const shots = (n: number): LineSeed['shots'] =>
  Array.from({ length: n }, () => ({ azimuth_in: 90, azimuth_out: 270, length: 10, depth_in: 5, depth_out: 5 }));

const SEEDS: LineSeed[] = [
  { name: 'Main', shots: shots(60) },
  { name: 'Branch', shots: shots(12) },
];

/** A target this close to where it belongs is there: half a pixel of layout rounding each way. */
const TOLERANCE = 2;

const LAYOUTS = [1440, 1024].flatMap((width) =>
  (['pinned', 'closed'] as const).map((sections) => ({ width, sections })),
);

interface Ids {
  main: number;
  branch: number;
}

async function seed(page: Page, width: number, sections: 'pinned' | 'closed' = 'pinned'): Promise<Ids> {
  await page.setViewportSize({ width, height: width < 1100 ? 768 : 900 });
  await setupMockedPage(page);
  await createProject(page, 'Synthetic map pane');
  await seedProjectWithLines(page, SEEDS);
  await waitForDrawnStations(page, 74);
  const [main, branch] = await page.evaluate(() =>
    (window as unknown as Win).__E2E_TEST__.projectStore.getState().project!.lines.map((l) => l.id),
  );
  if (sections === 'closed') await page.getByTestId('panel-close-sections').click();
  return { main: main!, branch: branch! };
}

async function enterData(page: Page): Promise<void> {
  await page.getByTestId('mode-data').click();
  await expect(page.getByTestId('data-workspace')).toBeVisible();
}

const selection = (page: Page) => page.evaluate(() => (window as unknown as Win).__E2E_TEST__.uiStore.getState().selection);
const activeRowKey = (page: Page) =>
  page.evaluate(() => (window as unknown as Win).__E2E_TEST__.dataWorkspaceStore.getState().activeRowKey);
const zoom = (page: Page) => page.evaluate(() => (window as unknown as Win).__stalagmight_map__.getZoom());

/** Put the camera far from every line, as if the user had last looked elsewhere. */
const lookAway = (page: Page, atZoom = 17) =>
  page.evaluate((z) => (window as unknown as Win).__stalagmight_map__.jumpTo({ center: [1, 1], zoom: z }), atZoom);

/** Pan the view, as a drag on the map would. */
const panRight = (page: Page, dx: number) =>
  page.evaluate((d) => (window as unknown as Win).__stalagmight_map__.panBy([d, 0], { animate: false }), dx);

/**
 * Wait until neither the layout nor the camera has changed for 600 ms (longer
 * than the slide of a dock or any follow delay), then return the map's size.
 */
async function settled(page: Page): Promise<{ width: number; height: number }> {
  return page.evaluate(async () => {
    const map = (window as unknown as Win).__stalagmight_map__;
    const read = () => {
      const { clientWidth: w, clientHeight: h } = map.getContainer();
      const c = map.getCenter();
      return JSON.stringify([w, h, c.lng, c.lat, map.getZoom(), map.isMoving(), map.getCanvas().clientWidth === w]);
    };
    let last = read();
    let since = performance.now();
    while (performance.now() - since < 600) {
      await new Promise((r) => setTimeout(r, 30));
      const now = read();
      if (now !== last) {
        last = now;
        since = performance.now();
      }
    }
    return { width: map.getContainer().clientWidth, height: map.getContainer().clientHeight };
  });
}

/** Where a station is on the map, from its top left corner. */
async function stationAt(page: Page, lineId: number, index: number): Promise<{ x: number; y: number }> {
  const s = (await getDrawnGeometry(page)).stations.find((p) => p.lineId === lineId && p.stationIndex === index);
  if (!s) throw new Error(`station ${lineId}:${index} is not drawn`);
  return { x: s.x, y: s.y };
}

async function expectCentred(page: Page, point: () => Promise<{ x: number; y: number }>): Promise<void> {
  const size = await settled(page);
  const p = await point();
  expect(Math.abs(p.x - size.width / 2), `x ${p.x} in ${size.width}`).toBeLessThanOrEqual(TOLERANCE);
  expect(Math.abs(p.y - size.height / 2), `y ${p.y} in ${size.height}`).toBeLessThanOrEqual(TOLERANCE);
}

/** Every station of the line is inside the map with room for its label. */
async function expectLineInside(page: Page, lineId: number, count: number): Promise<void> {
  const size = await settled(page);
  const xs = (await getDrawnGeometry(page)).stations.filter((s) => s.lineId === lineId).map((s) => s.x);
  expect(xs).toHaveLength(count);
  expect(Math.min(...xs)).toBeGreaterThanOrEqual(20);
  expect(Math.max(...xs)).toBeLessThanOrEqual(size.width - 20);
}

async function showStationOnMap(page: Page, lineId: number, index: number): Promise<void> {
  await page.getByTestId(`data-row-st-${lineId}-${index}`).hover();
  await page.getByTestId(`data-row-map-st-${lineId}-${index}`).click();
  await expect(page.getByTestId('data-map-pane-header')).toBeVisible();
}

async function showLineOnMap(page: Page, lineId: number): Promise<void> {
  await page.getByTestId(`data-line-header-${lineId}`).click({ button: 'right' });
  await page.getByTestId('data-ctx-show-on-map').click();
  await expect(page.getByTestId('data-map-pane-header')).toBeVisible();
}

async function dragSplitter(page: Page, dx: number): Promise<void> {
  const box = (await page.getByTestId('data-map-pane-splitter').boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 12 });
  await page.mouse.up();
}

for (const { width, sections } of LAYOUTS) {
  test(`a closed pane opens on its target, ${width} px window, Sections ${sections}`, async ({ page }) => {
    const { main } = await seed(page, width, sections);
    await enterData(page);
    const closePane = async () => {
      await page.getByTestId('data-map-pane-close').click();
      await expect(page.getByTestId('data-map-pane-header')).toHaveCount(0);
      await settled(page);
    };

    await test.step('a station, from its pin', async () => {
      await showStationOnMap(page, main, 3);
      await expectCentred(page, () => stationAt(page, main, 3));
      expect(await selection(page)).toEqual({ type: 'station', stationRef: { line_id: main, station_index: 3 } });
    });

    await test.step('the same station again, from the Map button, at the same zoom', async () => {
      await closePane();
      await lookAway(page);
      const before = await zoom(page);
      await page.getByTestId('data-map-toggle').click();
      await expectCentred(page, () => stationAt(page, main, 3));
      expect(await zoom(page)).toBeCloseTo(before, 5);
      expect(await selection(page)).toEqual({ type: 'station', stationRef: { line_id: main, station_index: 3 } });
    });

    await test.step('a shot, from the keyboard', async () => {
      await closePane();
      await page.getByTestId(`data-cell-sh-${main}-5-length`).click();
      await page.keyboard.press('Alt+m');
      await expectCentred(page, async () => {
        const [a, b] = [await stationAt(page, main, 4), await stationAt(page, main, 5)];
        return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      });
    });

    await test.step('a whole line, from its header menu, while a shot is the active row', async () => {
      await closePane();
      await showLineOnMap(page, main);
      await expectLineInside(page, main, 61);
      expect(await selection(page)).toEqual({ type: 'line', lineId: main });
    });

    await test.step('the line again, from the Map button', async () => {
      await closePane();
      await page.getByTestId('data-map-toggle').click();
      await expectLineInside(page, main, 61);
      expect(await selection(page)).toEqual({ type: 'line', lineId: main });
    });

    await test.step('and the other way: Open in Survey, in the larger Survey map', async () => {
      await showStationOnMap(page, main, 3);
      await settled(page);
      await page.getByTestId('data-map-pane-open-in-survey').click();
      await expect(page.getByTestId('data-workspace')).toHaveCount(0);
      await expectCentred(page, () => stationAt(page, main, 3));
    });
  });
}

test.describe('Data map pane, already open', () => {
  test('Show on map and Follow keep working, and Follow centres the station itself', async ({ page }) => {
    const { main } = await seed(page, 1440);
    await enterData(page);
    await showStationOnMap(page, main, 2);
    await settled(page);
    await showStationOnMap(page, main, 6);
    await expectCentred(page, () => stationAt(page, main, 6));
    const before = await zoom(page);
    await page.getByTestId(`data-cell-st-${main}-4-comment`).click();
    await expect.poll(() => selection(page)).toEqual({ type: 'station', stationRef: { line_id: main, station_index: 4 } });
    await expectCentred(page, () => stationAt(page, main, 4));
    expect(await zoom(page)).toBeCloseTo(before, 5);
  });

  test('two quick jumps end on the second', async ({ page }) => {
    const { main } = await seed(page, 1024);
    await enterData(page);
    await showStationOnMap(page, main, 2);
    await showStationOnMap(page, main, 7);
    await expectCentred(page, () => stationAt(page, main, 7));
    expect(await selection(page)).toEqual({ type: 'station', stationRef: { line_id: main, station_index: 7 } });
  });
});

test.describe('Data map pane, resized', () => {
  test('narrowing the pane keeps a station on screen that the user left near its edge', async ({ page }) => {
    const { main } = await seed(page, 1440);
    await enterData(page);
    await showStationOnMap(page, main, 3);
    await settled(page);
    await dragSplitter(page, -200);
    let size = await settled(page);
    expect(size.width).toBeGreaterThan(640);
    // Look a little to the side, so the station sits 80 px from the pane's right edge.
    await panRight(page, -(size.width / 2 - 80));
    expect((await stationAt(page, main, 3)).x).toBeCloseTo(size.width - 80, 0);
    await dragSplitter(page, 400);
    size = await settled(page);
    expect(size.width).toBeLessThan(400);
    const { x } = await stationAt(page, main, 3);
    expect(x).toBeGreaterThan(20);
    expect(x).toBeLessThan(size.width - 20);
  });

  test('narrowing the pane keeps a fitted line whole', async ({ page }) => {
    const { main } = await seed(page, 1440);
    await enterData(page);
    await showLineOnMap(page, main);
    await expectLineInside(page, main, 61);
    await dragSplitter(page, 400);
    await expectLineInside(page, main, 61);
    await page.setViewportSize({ width: 1024, height: 700 });
    await expectLineInside(page, main, 61);
  });

  test('a resize leaves the camera alone when the selection was already out of view', async ({ page }) => {
    const { main } = await seed(page, 1440);
    await enterData(page);
    await showStationOnMap(page, main, 3);
    await settled(page);
    await lookAway(page);
    const centre = () => page.evaluate(() => (window as unknown as Win).__stalagmight_map__.getCenter());
    const before = await centre();
    await dragSplitter(page, 100);
    await settled(page);
    const after = await centre();
    expect(after.lng).toBeCloseTo(before.lng, 6);
    expect(after.lat).toBeCloseTo(before.lat, 6);
  });
});

test.describe('Entering Data from Survey', () => {
  test('Data starts on the station selected in Survey, and the Map button shows it', async ({ page }) => {
    const { main, branch } = await seed(page, 1440);
    await enterData(page);
    await page.getByTestId(`data-cell-sh-${main}-2-length`).click();
    await page.getByTestId('mode-survey').click();
    const target = { type: 'station', stationRef: { line_id: branch, station_index: 9 } };
    await page.evaluate((sel) => (window as unknown as Win).__E2E_TEST__.uiStore.getState().setSelection(sel), target);
    await enterData(page);
    await expect.poll(() => activeRowKey(page)).toBe(`st:${branch}:9`);
    await lookAway(page);
    await page.getByTestId('data-map-toggle').click();
    await expectCentred(page, () => stationAt(page, branch, 9));
    expect(await selection(page)).toEqual(target);
  });

  test('with the pane left open, Data brings its row back onto a map moved in Survey', async ({ page }) => {
    const { main } = await seed(page, 1440);
    await enterData(page);
    await showStationOnMap(page, main, 3);
    await settled(page);
    await page.getByTestId('mode-survey').click();
    await expect(page.getByTestId('data-workspace')).toHaveCount(0);
    await settled(page);
    await lookAway(page);
    const before = await zoom(page);
    // The pane has its own width from the first layout, before any observer runs.
    const firstWidth = await page.evaluate(async () => {
      document.querySelector<HTMLElement>('[data-testid="mode-data"]')!.click();
      await Promise.resolve();
      return document.querySelector('[data-testid="map-pane"]')!.getBoundingClientRect().width;
    });
    expect(firstWidth).toBe(480);
    await expectCentred(page, () => stationAt(page, main, 3));
    expect(await zoom(page)).toBeCloseTo(before, 5);
  });

  test('with Follow off, the Map button leaves a map the user moved where it is', async ({ page }) => {
    const { main } = await seed(page, 1440);
    await enterData(page);
    await showStationOnMap(page, main, 3);
    await page.getByTestId('data-map-pane-follow').click();
    await settled(page);
    // Off the pane, but not by enough to be off the wider map hidden under the table.
    await panRight(page, -400);
    const centre = () => page.evaluate(() => (window as unknown as Win).__stalagmight_map__.getCenter());
    const before = await centre();
    await page.getByTestId('data-map-toggle').click();
    await expect(page.getByTestId('data-map-pane-header')).toHaveCount(0);
    await settled(page);
    await page.getByTestId('data-map-toggle').click();
    await expect(page.getByTestId('data-map-pane-header')).toBeVisible();
    await settled(page);
    const after = await centre();
    expect(after.lng).toBeCloseTo(before.lng, 7);
    expect(after.lat).toBeCloseTo(before.lat, 7);
  });
});
