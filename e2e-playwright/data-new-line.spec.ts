/**
 * E2E: adding a line from the Data workspace (#920). The empty workspace, the
 * first line, a 51st line joined by typing its station, the trip to Survey's
 * map and back (Escape, a drop on open space), the Section it was started
 * from, a filter that would hide the new line, and creation from Survey, which
 * stays in Survey.
 *
 * Fully synthetic. The mocked backend records what was asked of it
 * (`__MOCK_CREATE_LINE_CALLS__`); it puts every station at depth 0.
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject, seedProjectWithLines, type LineSeed } from './helpers/app';
import { AZIMUTH_AVG_KEY } from '../src/components/SingleSystemView/dataTableEdits';

type StationRef = { line_id: number; station_index: number };
type CreateCall = { command: string; args: { name: string; shots: Array<{ length: number }>; targetStation?: StationRef; placement?: [number, number] | null; caveSectionId: number | null } };
type E2E = {
  __MOCK_CREATE_LINE_CALLS__?: CreateCall[];
  __MOCK_MOVE_CALLS__?: unknown[];
  __E2E_TEST__: {
    projectStore: {
      getState: () => {
        project: { lines: Array<{ id: number; name: string }>; cave_sections?: Array<{ id: number; name: string }> };
        createCaveSection: (name: string, color: string, lineIds: number[]) => Promise<{ cave_section_id: number }>;
      };
    };
    uiStore: {
      getState: () => {
        appMode: string;
        selection: unknown;
        placementMode: unknown;
        updatePlacementCursor: (at: { x: number; y: number; z: number }) => void;
        updatePlacementSnap: (ref: StationRef | null) => void;
        confirmPlacement: () => Promise<void>;
      };
    };
    dataWorkspaceStore: { getState: () => { activeRowKey: string | null; setFilters: (f: unknown) => void } };
  };
};

const lineSeed = (name: string, shots = 3): LineSeed => ({
  name,
  shots: Array.from({ length: shots }, () => ({ azimuth_in: 90, azimuth_out: 90, length: 10, depth_in: 0, depth_out: 0 })),
});

async function start(page: Page, lines: LineSeed[] = []): Promise<void> {
  await setupMockedPage(page);
  await createProject(page, 'Synthetic new line');
  if (lines.length > 0) await seedProjectWithLines(page, lines);
  await page.evaluate(() => {
    const w = window as unknown as E2E;
    w.__MOCK_CREATE_LINE_CALLS__ = [];
    w.__MOCK_MOVE_CALLS__ = [];
  });
}

/** `count` lines in one refresh: a create command each takes most of the
 *  test's time. Clones of the one line there is, with ids the mock's own
 *  counter does not reach. */
async function cloneLines(page: Page, count: number): Promise<void> {
  await page.evaluate(async (n) => {
    type Line = { id: number; name: string; shots: Array<{ id: number; uuid: string }> };
    const w = window as unknown as {
      __E2E_MOCKS__: { setCurrentProject: (project: unknown) => void };
      __E2E_TEST__: {
        projectStore: {
          getState: () => { project: { lines: Line[] }; refreshProjectState: () => Promise<void> };
          setState: (partial: unknown) => void;
        };
      };
    };
    const store = w.__E2E_TEST__.projectStore;
    const project = store.getState().project;
    const first = project.lines[0]!;
    const lines = Array.from({ length: n }, (_, i) => {
      const id = i === 0 ? first.id : 1000 + i;
      return {
        ...first,
        id,
        name: `Traverse ${String(i + 1).padStart(2, '0')}`,
        shots: first.shots.map((s, k) => ({ ...s, id: i === 0 ? s.id : id * 100 + k, uuid: `${s.uuid}-${id}` })),
      };
    });
    const next = { ...project, lines };
    w.__E2E_MOCKS__.setCurrentProject(next);
    store.setState({ project: next });
    await store.getState().refreshProjectState();
  }, count);
}

const enterData = (page: Page) => page.getByTestId('mode-data').click();
const appMode = (page: Page) => page.evaluate(() => (window as unknown as E2E).__E2E_TEST__.uiStore.getState().appMode);
const createCalls = (page: Page) => page.evaluate(() => (window as unknown as E2E).__MOCK_CREATE_LINE_CALLS__ ?? []);
const lineId = (page: Page, name: string) =>
  page.evaluate(
    (n) => (window as unknown as E2E).__E2E_TEST__.projectStore.getState().project.lines.find((l) => l.name === n)?.id,
    name,
  );

/** Name the line and type one shot, whose first Depth In is `depthIn`. */
async function typeLine(page: Page, name: string, depthIn = '0'): Promise<void> {
  await expect(page.getByTestId('import-line-dialog')).toBeVisible();
  await page.getByTestId('line-name-input').fill(name);
  for (const [key, value] of [['length', '8'], [AZIMUTH_AVG_KEY, '45'], ['depth_in', depthIn], ['depth_out', '2']]) {
    await page.getByTestId(`new-line-cell-0-${key}`).dblclick();
    await page.getByTestId('new-line-cell-editor').fill(value!);
    await page.keyboard.press('Enter');
  }
}

/** Click the map at a point of the plan, onto a station when one is given. */
async function drop(page: Page, at: { x: number; y: number }, snap: StationRef | null = null): Promise<void> {
  await page.evaluate(
    async ([point, ref]) => {
      const ui = (window as unknown as E2E).__E2E_TEST__.uiStore.getState();
      ui.updatePlacementCursor({ ...point, z: 0 });
      ui.updatePlacementSnap(ref);
      await ui.confirmPlacement();
    },
    [at, snap] as const,
  );
}

/** The line is where the user goes on: its station 0 active with the keyboard
 *  in the table, its row selected in the Sections dock. */
async function expectArrivedInData(page: Page, name: string): Promise<number> {
  await expect(page.getByTestId('import-line-dialog')).toBeHidden();
  await expect.poll(() => lineId(page, name)).toBeDefined();
  const id = (await lineId(page, name))!;
  await expect.poll(() => appMode(page)).toBe('data');
  await expect
    .poll(() => page.evaluate(() => (window as unknown as E2E).__E2E_TEST__.dataWorkspaceStore.getState().activeRowKey))
    .toBe(`st:${id}:0`);
  await expect(page.getByTestId(`data-row-st-${id}-0`)).toBeInViewport();
  await expect(page.getByTestId('data-workspace').getByRole('grid')).toBeFocused();
  await expect(page.getByTestId(`line-row-${id}`)).toBeInViewport();
  await expect(page.getByTestId(`line-row-${id}`)).toHaveAttribute('aria-selected', 'true');
  return id;
}

test.describe('Adding a line from Data', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test('an empty project: two ways to start, and the first line never leaves Data', async ({ page }) => {
    await start(page);
    await enterData(page);
    await expect(page.getByTestId('data-empty-message')).toHaveText('No lines yet');
    await expect(page.getByTestId('data-empty-import-file')).toHaveText('Import file...');
    // The dock's link says what it does: it opens the same form.
    await expect(page.getByTestId('sections-empty-add')).toHaveText('Add line');

    await page.getByTestId('data-empty-add-line').click();
    await expect(page.getByTestId('line-start-input')).toHaveValue('Map center');
    await typeLine(page, 'Main');
    // Ctrl+Enter out of a cell still open: its value counts.
    await page.getByTestId('new-line-cell-0-length').dblclick();
    await page.getByTestId('new-line-cell-editor').fill('9.5');
    await page.keyboard.press('Control+Enter');

    await expectArrivedInData(page, 'Main');
    const calls = await createCalls(page);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: 'create_line', args: { name: 'Main', caveSectionId: null, shots: [{ length: 9.5 }] } });
    expect(calls[0]!.args.placement).toHaveLength(2);
  });

  test('a 51st line joins the station typed, with the keyboard only', async ({ page }) => {
    await start(page, [lineSeed('Traverse 01')]);
    await cloneLines(page, 50);
    const target = (await lineId(page, 'Traverse 23'))!;
    await enterData(page);
    await page.getByTestId('data-add-line').click();
    await typeLine(page, 'Traverse 51');
    await expect(page.getByTestId('import-line-create')).toBeDisabled();
    await expect(page.getByTestId('import-line-blocker')).toHaveText('Choose where the line starts.');

    await page.getByTestId('line-start-input').focus();
    await page.keyboard.type('23:');
    const list = page.getByTestId('line-start-list');
    await expect(list.getByRole('option')).toHaveText([
      /Traverse 23 \/ 0.*same depth/, /Traverse 23 \/ 1/, /Traverse 23 \/ 2/, /Traverse 23 \/ 3/,
      'Pick start on map now...',
      'Not joined - near the map center',
      'Place line on map after entering shots...',
    ]);
    for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'Enter']) await page.keyboard.press(key);
    await expect(page.getByTestId('line-start-input')).toHaveValue('Traverse 23 / 2');
    await expect(page.getByTestId('line-start-depths')).toHaveText('Depths agree: 0.0 m and 0.0 m.');
    await page.keyboard.press('Control+Enter');

    await expectArrivedInData(page, 'Traverse 51');
    expect(await createCalls(page)).toMatchObject([
      { command: 'create_line_and_merge', args: { name: 'Traverse 51', targetStation: { line_id: target, station_index: 2 } } },
    ]);
  });

  test('a filter that would hide the new line is named, and Hide lets it apply', async ({ page }) => {
    await start(page, [lineSeed('Main'), lineSeed('Side')]);
    const main = (await lineId(page, 'Main'))!;
    await enterData(page);
    await page.evaluate((id) => (window as unknown as E2E).__E2E_TEST__.dataWorkspaceStore.getState().setFilters({ scope: { groupIds: [], lineIds: [id], heldLineIds: [] } }), main);
    await page.getByTestId('data-add-line').click();
    await typeLine(page, 'Loft', '3');
    await page.getByTestId('line-start-input').fill('side / 1');
    await page.keyboard.press('Enter');
    // A different depth is worth a look, not a refusal.
    await expect(page.getByTestId('line-start-depths')).toHaveAttribute('data-agreement', 'apart');
    await page.getByTestId('import-line-create').click();

    const loft = await expectArrivedInData(page, 'Loft');
    await expect(page.getByTestId('data-chip-added-line')).toContainText('Loft just added - the Lines filter would hide it');
    await expect(page.getByTestId(`data-row-st-${loft}-1`)).toBeVisible();
    await page.getByTestId('data-chip-added-line-hide').click();
    await expect(page.getByTestId(`data-row-st-${loft}-0`)).toHaveCount(0);
    await expect(page.getByTestId('data-chip-added-line')).toHaveCount(0);
  });

  test('the map step: Escape keeps the shots, a drop on open space is one command, and Data comes back', async ({ page }) => {
    await start(page, [lineSeed('Main')]);
    await enterData(page);
    await page.getByTestId('data-add-line').click();
    await typeLine(page, 'Drift');
    await page.getByTestId('line-start-field').click();
    await page.getByTestId('line-start-map').click();
    await expect(page.getByTestId('line-start-note')).toHaveText('Next: click where it starts on the map. Then you come back to Data.');
    await page.getByRole('button', { name: 'Place on map...' }).click();

    const banner = page.getByTestId('placement-mode-indicator');
    await expect(banner).toContainText('Place Drift: click a station to join it, or open space.');
    await expect(banner).toContainText('Back to the form (shots are kept)');
    expect(await appMode(page)).toBe('survey');

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('import-line-dialog')).toBeVisible();
    expect(await appMode(page)).toBe('data');
    await expect(page.getByTestId('line-name-input')).toHaveValue('Drift');
    await expect(page.getByTestId('new-line-cell-0-length')).toContainText('8');
    await expect(page.getByTestId('line-start-input')).toHaveValue('Place line on map after entering shots...');
    expect(await createCalls(page)).toEqual([]);

    await page.getByRole('button', { name: 'Place on map...' }).click();
    await expect(banner).toBeVisible();
    await drop(page, { x: 40, y: -12.5 });
    await expectArrivedInData(page, 'Drift');
    await expect(banner).toHaveCount(0);
    expect(await createCalls(page)).toMatchObject([{ command: 'create_line', args: { name: 'Drift', placement: [40, -12.5] } }]);
    expect(await page.evaluate(() => (window as unknown as E2E).__MOCK_MOVE_CALLS__)).toEqual([]);
  });

  test("a line started from a Section's menu goes into that Section", async ({ page }) => {
    await start(page, [lineSeed('Main')]);
    const section = await page.evaluate(async () => {
      const st = (window as unknown as E2E).__E2E_TEST__.projectStore.getState();
      await st.createCaveSection('Entrance', '#64748b', []);
      return (await st.createCaveSection('Upstream', '#0ea5e9', [])).cave_section_id;
    });
    await enterData(page);
    await page.getByTestId(`section-header-${section}`).click({ button: 'right' });
    await page.getByRole('button', { name: 'Add Line to Section...' }).click();
    await expect(page.getByTestId('import-line-section-select')).toHaveText('Upstream');
    await typeLine(page, 'Riser');
    await page.getByTestId('line-start-input').fill('main 3');
    await page.keyboard.press('Enter');
    await page.getByTestId('import-line-create').click();
    await expectArrivedInData(page, 'Riser');
    expect(await createCalls(page)).toMatchObject([{ args: { name: 'Riser', caveSectionId: section } }]);
    // A plain Add line picks none.
    await page.getByTestId('data-add-line').click();
    await expect(page.getByTestId('import-line-section-select')).toHaveText('No section');
  });

  test('from Survey: unanswered initially, supports immediate start picking and deferred placement', async ({ page }) => {
    await start(page, [lineSeed('Main')]);
    const main = (await lineId(page, 'Main'))!;
    await page.getByTestId('sections-add-button').click();
    await expect(page.getByTestId('line-start-input')).toHaveValue('');

    // Pick start on map immediately with zero shots entered.
    await page.getByTestId('line-start-pick-map').click();
    const banner = page.getByTestId('placement-mode-indicator');
    await expect(banner).toContainText('Pick start for Line 1: click a station or point on the map.');
    await expect(banner).toContainText('Back to the form');
    await page.evaluate((ref) => {
      const ui = (window as unknown as E2E).__E2E_TEST__.uiStore.getState();
      ui.updatePlacementCursor({ x: 30, y: 0, z: 0 });
      ui.updatePlacementSnap(ref);
    }, { line_id: main, station_index: 3 });
    await expect(page.getByTestId('placement-snap-target')).toContainText('click to join');
    await drop(page, { x: 30, y: 0 }, { line_id: main, station_index: 3 });

    await expect(page.getByTestId('import-line-dialog')).toBeVisible();
    await expect(page.getByTestId('line-start-input')).toHaveValue('Main / 3');
    await typeLine(page, 'Snapped');
    await page.getByTestId('import-line-create').click();

    await expect.poll(() => lineId(page, 'Snapped')).toBeDefined();
    await expect(page.getByTestId('placement-mode-indicator')).toHaveCount(0);
    expect(await appMode(page)).toBe('survey');
    expect(await createCalls(page)).toMatchObject([
      { command: 'create_line_and_merge', args: { targetStation: { line_id: main, station_index: 3 } } },
    ]);

    // Deferred full-footprint placement from Survey still snaps and stays in Survey.
    await page.getByTestId('sections-add-button').click();
    await typeLine(page, 'Deferred Snapped');
    await page.getByTestId('line-start-field').click();
    await page.getByTestId('line-start-map').click();
    await expect(page.getByTestId('line-start-input')).toHaveValue('Place line on map after entering shots...');
    await expect(page.getByTestId('line-start-note')).toHaveText('Next: click where it starts on the map.');
    await page.getByRole('button', { name: 'Place on map...' }).click();
    await expect(banner).toContainText('Place Deferred Snapped: click a station to join it, or open space.');
    await page.evaluate((ref) => {
      const ui = (window as unknown as E2E).__E2E_TEST__.uiStore.getState();
      ui.updatePlacementCursor({ x: 20, y: 0, z: 0 });
      ui.updatePlacementSnap(ref);
    }, { line_id: main, station_index: 2 });
    await expect(page.getByTestId('placement-snap-target')).toContainText('click to join');
    await drop(page, { x: 20, y: 0 }, { line_id: main, station_index: 2 });
    await expect.poll(() => lineId(page, 'Deferred Snapped')).toBeDefined();
    await expect(page.getByTestId('placement-mode-indicator')).toHaveCount(0);
    expect(await appMode(page)).toBe('survey');
    expect(await createCalls(page)).toMatchObject([
      { command: 'create_line_and_merge', args: { name: 'Snapped', targetStation: { line_id: main, station_index: 3 } } },
      { command: 'create_line_and_merge', args: { name: 'Deferred Snapped', targetStation: { line_id: main, station_index: 2 } } },
    ]);
  });
});
