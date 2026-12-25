import { test, expect, type Page } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  createLineViaStore,
  waitForDrawnStations,
  waitForMapReady,
} from './helpers/app';

/**
 * A DMP import that is placed on the map is one operation from its first
 * `import_lines` to the wizard's end, although the wizard closes for every
 * placement. Nothing else may change, save or replace the project in between:
 * not while the user is placing, and not while the backend is still importing
 * the line they just dropped.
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

const section = (name: string, heading: number) => ({
  name,
  direction: 'in',
  date: '2026-02-01',
  content_hash: `hash-${name}`,
  shots: [shot(heading, 8), shot(heading + 10, 9)],
});

/** Two segments nothing connects, so each has to be placed on the map. */
const dmpFile = { version: 5, lines: [section('First Segment', 20), section('Second Segment', 120)] };

interface GateWindow {
  __IPC_ISSUED__: string[];
  __IPC_PARKED__: number;
  __IPC_PARK__: string | null;
  __IPC_RELEASE__: () => void;
  __TAURI_INTERNALS__: { invoke: (cmd: string, ...rest: unknown[]) => Promise<unknown> };
  __E2E_TEST__: {
    uiStore: { getState: () => Record<string, unknown>; setState: (s: unknown) => void };
    projectStore: { getState: () => Record<string, unknown>; setState: (s: unknown) => void };
    routeOpenedFile: (path: string) => Promise<void>;
  };
}

/** Log every command as it is issued, and let a test hold one command's call. */
async function watchIpc(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as GateWindow;
    w.__IPC_ISSUED__ = [];
    w.__IPC_PARKED__ = 0;
    w.__IPC_PARK__ = null;
    const waiting: Array<() => void> = [];
    w.__IPC_RELEASE__ = () => {
      w.__IPC_PARK__ = null;
      waiting.splice(0).forEach((go) => go());
    };
    const invoke = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, ...rest: unknown[]) => {
      w.__IPC_ISSUED__.push(cmd);
      if (cmd === w.__IPC_PARK__) {
        w.__IPC_PARKED__ += 1;
        await new Promise<void>((go) => waiting.push(go));
      }
      return invoke(cmd, ...rest);
    };
  });
}

const issued = (page: Page, cmd: string) =>
  page.evaluate(
    (c) => (window as unknown as GateWindow).__IPC_ISSUED__.filter((x) => x === c).length,
    cmd,
  );
const park = (page: Page, cmd: string) =>
  page.evaluate((c) => { (window as unknown as GateWindow).__IPC_PARK__ = c; }, cmd);
const release = (page: Page) =>
  page.evaluate(() => (window as unknown as GateWindow).__IPC_RELEASE__());
const lineNames = (page: Page) =>
  page.evaluate(() => {
    const project = (window as unknown as GateWindow).__E2E_TEST__.projectStore.getState()
      .project as { lines: Array<{ name: string }> } | null;
    return project?.lines.map((l) => l.name) ?? [];
  });

async function setAutoSave(page: Page, seconds: number | null): Promise<void> {
  await page.evaluate((interval) => {
    const store = (window as unknown as GateWindow).__E2E_TEST__.projectStore;
    const config = store.getState().config as { general: Record<string, unknown> };
    store.setState({
      config: {
        ...config,
        general: {
          ...config.general,
          onboarding_enabled: false,
          auto_save: interval !== null,
          ...(interval !== null ? { auto_save_interval_seconds: interval } : {}),
        },
      },
    });
  }, seconds);
}

/** Open the wizard; with nothing to suggest it goes straight to map placement. */
async function startPlacing(page: Page): Promise<void> {
  await page.evaluate((file) => {
    const win = window as unknown as Record<string, unknown>;
    (win.__MOCK_SET_IMPORT_PLACEMENT_SUGGESTIONS__ as (s: unknown[]) => void)([]);
    const ui = (window as unknown as GateWindow).__E2E_TEST__.uiStore.getState();
    (ui.openDialog as (d: string, data: unknown) => void)('dmp-import-new', {
      dmpFile: file,
      filePath: '/mock/two-segments.dmp',
      selectionConfig: {
        selectedIndices: new Set([0, 1]),
        defaultSurveyors: [{ name: 'Session Diver' }],
        defaultExplorers: [],
        defaultDate: null,
        fileHash: 'mock_two_segments',
        lineHashes: ['hash-First Segment', 'hash-Second Segment'],
      },
    });
  }, dmpFile);
  await expect(page.getByTestId('placement-mode-indicator')).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('dmp-new-import-dialog')).toBeHidden();
}

async function clickMap(page: Page, dx = 0): Promise<void> {
  const box = await page.getByTestId('map-canvas').boundingBox();
  if (!box) throw new Error('Map canvas not measurable');
  await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
}

/** Drop the current segment and stop with its `import_lines` still in flight. */
async function dropWithImportInFlight(page: Page): Promise<void> {
  await park(page, 'import_lines');
  await clickMap(page);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as GateWindow).__IPC_PARKED__))
    .toBe(1);
}

test.describe('The project is shut while a DMP import is on the map', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
    await createProject(page, 'Placement Gate');
    await createLineViaStore(page, {
      name: 'Existing Line',
      shots: [{ azimuth_in: 40, azimuth_out: 40, length: 10, depth_in: -1, depth_out: -2 }],
    });
    await waitForMapReady(page);
    await setAutoSave(page, null);
    // The mock has no undo stack of its own; the gate is what is under test.
    await page.evaluate(() => {
      (window as unknown as GateWindow).__E2E_TEST__.projectStore.setState({ canUndo: true, canRedo: true });
    });
    await watchIpc(page);
  });

  test('undo cannot run while the placed segment is still being imported @smoke', async ({ page }) => {
    await startPlacing(page);
    await dropWithImportInFlight(page);

    await expect(page.getByTestId('toolbar-undo-button')).toBeDisabled();
    await expect(page.getByTestId('toolbar-import-button')).toBeDisabled();
    await expect(page.getByTestId('mode-plan')).toBeDisabled();
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+s');

    await release(page);
    // The next segment's placement starts: the first one is in the project.
    await expect.poll(() => lineNames(page)).toEqual(['Existing Line', 'First Segment']);
    await expect(page.getByTestId('placement-mode-indicator')).toBeVisible();
    expect(await issued(page, 'undo')).toBe(0);
    expect(await issued(page, 'save_project')).toBe(0);
  });

  test('a second file is refused while the placed segment is still being imported', async ({ page }) => {
    await startPlacing(page);
    await dropWithImportInFlight(page);

    await page.evaluate(() =>
      (window as unknown as GateWindow).__E2E_TEST__.routeOpenedFile('/mock/second.dmp'));

    await expect(page.locator('[data-toast-key="import-in-progress"]')).toBeVisible();
    await expect(page.getByTestId('dmp-selection-dialog')).toBeHidden();
    await release(page);
    await expect.poll(() => lineNames(page)).toEqual(['Existing Line', 'First Segment']);
  });

  test('a second click or Escape does nothing until the segment is imported', async ({ page }) => {
    await startPlacing(page);
    await dropWithImportInFlight(page);

    await expect(page.getByTestId('placement-mode-indicator')).toContainText('Adding to the project');
    await clickMap(page, 60);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('dmp-new-import-dialog')).toBeHidden();
    expect(await issued(page, 'import_lines')).toBe(1);

    await release(page);
    await expect(page.getByTestId('placement-mode-indicator')).toContainText('Click');
    await clickMap(page, 60);
    await expect.poll(() => lineNames(page)).toEqual(['Existing Line', 'First Segment', 'Second Segment']);
  });

  test('the closure view and the side panels are out of reach while placing', async ({ page }) => {
    await page.getByTestId('workspace-tab-speleodb').click();
    await expect(page.getByTestId('speleodb-workspace-convert')).toBeVisible();
    await startPlacing(page);

    await page.getByTestId('speleodb-workspace-convert').focus().catch(() => undefined);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('publish-to-speleodb-dialog')).toHaveCount(0);
    await expect(page.getByTestId('placement-mode-indicator')).toBeVisible();
    expect(
      await page.getByTestId('speleodb-workspace-convert').evaluate((el) => el.closest('[inert]') !== null),
    ).toBe(true);

    // Display toggles stay: only the switch that would move the map under the
    // placement is off.
    await page.getByTestId('display-menu-button').click();
    await expect(page.getByTestId('display-toggle-showGrid')).toBeEnabled();
    await expect(page.getByTestId('geometry-mode-closureAdjusted')).toBeDisabled();
    await expect(page.getByTestId('geometry-mode-closureAdjusted')).toHaveAttribute('title', /Place or cancel/);
    await expect(page.getByTestId('geometry-mode-measured')).toHaveAttribute('aria-pressed', 'true');
  });

  test('autosave waits for the import to finish, then saves it whole @smoke', async ({ page }) => {
    await setAutoSave(page, 1);
    await startPlacing(page);
    await clickMap(page);
    await expect.poll(() => lineNames(page)).toEqual(['Existing Line', 'First Segment']);

    // One of two segments is in the project. Well past the autosave interval,
    // the file must not have been given that half.
    const before = await issued(page, 'save_project');
    await page.waitForTimeout(3000);
    expect(await issued(page, 'save_project')).toBe(before);

    await clickMap(page, 60);
    await expect(page.getByTestId('placement-mode-indicator')).toBeHidden({ timeout: 10000 });
    await expect(page.getByTestId('dmp-new-import-dialog')).toBeHidden({ timeout: 10000 });
    expect(await lineNames(page)).toEqual(['Existing Line', 'First Segment', 'Second Segment']);
    await expect.poll(() => issued(page, 'save_project'), { timeout: 10000 }).toBe(before + 1);
  });

  test('Escape between two segments does not save half the import @smoke', async ({ page }) => {
    await setAutoSave(page, 1);
    await startPlacing(page);
    await clickMap(page);
    await expect.poll(() => lineNames(page)).toEqual(['Existing Line', 'First Segment']);
    const before = await issued(page, 'save_project');

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('wizard-manual-placing')).toBeVisible({ timeout: 10000 });
    await page.waitForTimeout(3000);
    expect(await issued(page, 'save_project')).toBe(before);
  });

  test('the click that drops a line is not also a click of the active tool', async ({ page }) => {
    await page.evaluate(() => {
      const ui = (window as unknown as GateWindow).__E2E_TEST__.uiStore.getState();
      (ui.setActiveTool as (tool: string) => void)('merge');
    });
    await startPlacing(page);
    const [station] = await waitForDrawnStations(page, 2);
    const box = await page.getByTestId('map-canvas').boundingBox();
    if (!station || !box) throw new Error('No station to drop on');

    // Held well past the frame in which the press drops the line.
    await page.mouse.move(box.x + station.x, box.y + station.y);
    await page.mouse.down();
    await page.waitForTimeout(150);
    await page.mouse.up();

    await expect.poll(() => lineNames(page)).toEqual(['Existing Line', 'First Segment']);
    expect(await page.evaluate(() =>
      (window as unknown as GateWindow).__E2E_TEST__.uiStore.getState().mergeStationA)).toBeNull();

    // The map's own buttons are not the canvas: they still answer the keyboard,
    // whose click has no press before it.
    const zoom = () => page.evaluate(() =>
      (window as unknown as { __stalagmight_map__: { getZoom: () => number } }).__stalagmight_map__.getZoom());
    const zoomBefore = await zoom();
    await page.locator('.maplibregl-ctrl-zoom-out').focus();
    await page.keyboard.press('Enter');
    await expect.poll(zoom).toBeLessThan(zoomBefore);
  });

  test('closing the window while placing asks about the import', async ({ page }) => {
    await startPlacing(page);
    await page.evaluate(() =>
      (window as unknown as GateWindow).__TAURI_INTERNALS__.invoke('plugin:event|emit', {
        event: 'tauri://close-requested',
        payload: null,
      }));
    await expect(page.getByTestId('exit-confirm-dialog')).toContainText('Import is in progress');
  });
});
