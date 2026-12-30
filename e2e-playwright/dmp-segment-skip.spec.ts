import { test, expect, type Page } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  createLineViaStore,
  waitForMapReady,
} from './helpers/app';

/**
 * "Skip (place later)" in the MNemo import wizard: whichever segment it lands
 * on, one placement method is selected and the action it needs is on screen.
 */

const shot = (heading: number, length: number) => ({
  shot_type: 'Standard',
  heading_in: heading,
  heading_out: heading,
  length,
  depth_in: -2,
  depth_out: -3,
  pitch_in: 0,
  pitch_out: 0,
  left: 1,
  right: 1,
  up: 1,
  down: 1,
  temperature: 18,
  hour: 10,
  minute: 0,
  second: 0,
  marker_index: 0,
  comment: null,
});

const NAMES = ['North', 'East', 'South'];
const dmpFile = {
  version: 5,
  lines: NAMES.map((name, i) => ({
    name,
    direction: 'in',
    date: '2026-02-01',
    content_hash: `hash-${name}`,
    shots: [shot(20 + i * 100, 8), shot(30 + i * 100, 9)],
  })),
};

/** East continues from North, by the matcher's reckoning. */
const eastToNorth = {
  existingStationIndex: 1,
  importStationIndex: 1,
  score: 0.94,
  matchedShots: 1,
  existingMatchedShots: 1,
  preferredMergeOffset: 0,
  direction: 'forward',
  isPartial: false,
  confidence: 'high',
  existingLineName: 'North',
  importLineIndex: 1,
  importLineName: 'East',
  targetType: 'importing',
  existingLineId: null,
  targetImportIndex: 0,
};

async function openWizard(page: Page, suggestions: unknown[] = []): Promise<void> {
  await page.evaluate(({ file, names, next }) => {
    const w = window as unknown as {
      __MOCK_SET_IMPORT_PLACEMENT_SUGGESTIONS__: (s: unknown[]) => void;
      __E2E_TEST__: { uiStore: { getState: () => { openDialog: (d: string, data: unknown) => void } } };
    };
    w.__MOCK_SET_IMPORT_PLACEMENT_SUGGESTIONS__(next);
    w.__E2E_TEST__.uiStore.getState().openDialog('dmp-import-new', {
      dmpFile: file,
      filePath: '/mock/three-segments.dmp',
      selectionConfig: {
        selectedIndices: new Set([0, 1, 2]),
        defaultSurveyors: [{ name: 'Session Diver' }],
        defaultExplorers: [],
        defaultDate: null,
        fileHash: 'mock_three_segments',
        lineHashes: names.map((name) => `hash-${name}`),
      },
    });
  }, { file: dmpFile, names: NAMES, next: suggestions });
}

/** The wizard goes to the map by itself for the first segment; Escape opens the
 *  screen that has Skip on it. */
async function backToSegments(page: Page): Promise<void> {
  await expect(page.getByTestId('placement-mode-indicator')).toBeVisible({ timeout: 10000 });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('wizard-manual-placing')).toBeVisible({ timeout: 10000 });
}

const skip = (page: Page) => page.getByTestId('segment-skip-button').click();
const checked = (page: Page) => page.locator('input[name="segmentPlacementMode"]:checked');

async function expectManual(page: Page, line: string): Promise<void> {
  await expect(page.getByTestId('wizard-manual-placing')).toContainText(`Lines: ${line}`);
  await expect(checked(page)).toHaveCount(1);
  await expect(page.getByTestId('segment-mode-manual-input')).toBeChecked();
  await expect(page.getByTestId('segment-place-on-map-button')).toBeVisible();
  await expect(page.getByTestId('segment-place-on-map-button')).toBeEnabled();
}

async function dropOnMap(page: Page, dx: number): Promise<void> {
  const box = await page.getByTestId('map-canvas').boundingBox();
  if (!box) throw new Error('Map canvas not measurable');
  await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
}

const lineNames = (page: Page) =>
  page.evaluate(() => {
    const { project } = (window as unknown as {
      __E2E_TEST__: { projectStore: { getState: () => { project: { lines: Array<{ name: string }> } | null } } };
    }).__E2E_TEST__.projectStore.getState();
    return project?.lines.map((l) => l.name) ?? [];
  });

/** The line waiting for a click. Null while the last one is still being added,
 *  when the map ignores clicks. */
const waitingLine = (page: Page) =>
  page.evaluate(() => {
    const { placementMode } = (window as unknown as {
      __E2E_TEST__: { uiStore: { getState: () => {
        placementMode: { committing?: true; lineData: { name: string } } | null;
      } } };
    }).__E2E_TEST__.uiStore.getState();
    return placementMode && !placementMode.committing ? placementMode.lineData.name : null;
  });

test.describe('Skipping a segment in the MNemo import wizard', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
    await createProject(page, 'Segment Skip');
    await waitForMapReady(page);
  });

  test('every segment opens on manual placement, all the way round @smoke', async ({ page }) => {
    await openWizard(page);
    await backToSegments(page);
    await expectManual(page, 'North');
    for (const line of ['East', 'South', 'North']) {
      await skip(page);
      await expectManual(page, line);
    }
  });

  test('a segment with a suggested connection opens on it, ready to place', async ({ page }) => {
    await openWizard(page, [eastToNorth]);
    await page.getByTestId('skip-button').click();
    await backToSegments(page);

    await skip(page);
    await expect(page.getByTestId('wizard-manual-placing')).toContainText('Lines: East');
    await expect(checked(page)).toHaveCount(1);
    await expect(page.getByTestId('segment-mode-suggestion-input')).toBeChecked();
    await expect(page.getByTestId('segment-place-button')).toBeEnabled();

    await skip(page);
    await expectManual(page, 'South');
  });

  test('a project that already has lines opens on manual placement too', async ({ page }) => {
    await createLineViaStore(page, {
      name: 'Existing Line',
      shots: [{ azimuth_in: 40, azimuth_out: 40, length: 10, depth_in: -1, depth_out: -2 }],
    });
    await openWizard(page);
    await backToSegments(page);
    await skip(page);
    await expectManual(page, 'East');
  });

  test('Place on map straight after Skip places that segment, then the rest @smoke', async ({ page }) => {
    await openWizard(page);
    await backToSegments(page);
    await skip(page);
    await page.getByTestId('segment-place-on-map-button').click();

    await expect(page.getByTestId('placement-mode-indicator')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('dmp-new-import-dialog')).toBeHidden();

    // The skipped segment comes last.
    const placed: string[] = [];
    for (const [line, dx] of [['East', 0], ['South', 60], ['North', -60]] as const) {
      await expect.poll(() => waitingLine(page)).toBe(line);
      await dropOnMap(page, dx);
      placed.push(line);
      await expect.poll(() => lineNames(page)).toEqual(placed);
    }

    await expect(page.getByTestId('placement-mode-indicator')).toBeHidden({ timeout: 10000 });
    await expect(page.getByTestId('dmp-new-import-dialog')).toBeHidden({ timeout: 10000 });
  });
});
