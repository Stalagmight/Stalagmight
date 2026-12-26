/**
 * E2E: the Data workspace stays readable at every common window width (#926),
 * with the map pane and without it: the four measurements and their headings
 * are whole, the notes are one key or one drag away, the table comes back where
 * it was left, warnings cover nothing, and every label has the contrast to read.
 *
 * Runs with classic scroll bars, as the desktop webviews draw them: Playwright
 * hides them by default, which gives the table 8 px it does not have there.
 *
 * Fully synthetic project. Parallel-safe: all state is per page.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject, seedProjectWithLines, type LineSeed } from './helpers/app';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

type StationRef = { line_id: number; station_index: number };
type Stores = {
  __E2E_TEST__: {
    projectStore: {
      getState: () => {
        project: { lines: Array<{ id: number }> };
        mergeStations: (a: StationRef, b: StationRef) => Promise<unknown>;
      };
    };
    uiStore: {
      getState: () => {
        showToast: (message: string, key: string, kind: string) => void;
        setSelection: (selection: unknown) => void;
      };
    };
    dataWorkspaceStore: {
      getState: () => {
        setMapPaneOpen: (open: boolean) => void;
        setColumnWidths: (widths: Record<string, number>) => void;
        setColumnOrder: (order: string[]) => void;
        setHiddenColumns: (hidden: string[]) => void;
        hiddenColumns: string[];
        resetForProject: () => void;
      };
    };
  };
};

const shot = (az: number, length: number, d1: number, d2: number, comment?: string): LineSeed['shots'][number] => ({
  azimuth_in: az, azimuth_out: az, length, depth_in: d1, depth_out: d2, left: 0.5, right: 1, up: 1.5, down: 0.25,
  ...(comment ? { comment } : {}),
});
const SEEDS: LineSeed[] = [
  {
    name: 'Main',
    shots: Array.from({ length: 24 }, (_, i) => shot((40 + 13 * i) % 360, 6.5 + i, i, i + 1, i % 5 === 0 ? 'Silty floor' : undefined)),
  },
  { name: 'Branch B', shots: [shot(10, 4.5, 2, 1), shot(355, 6, 1, 0)] },
];

async function openData(page: Page): Promise<{ main: number }> {
  await setupMockedPage(page);
  await createProject(page, 'Synthetic readability');
  await seedProjectWithLines(page, SEEDS);
  const main = await page.evaluate(async () => {
    const store = (window as unknown as Stores).__E2E_TEST__.projectStore;
    const [a, b] = store.getState().project.lines.map((l) => l.id);
    await store.getState().mergeStations({ line_id: a!, station_index: 2 }, { line_id: b!, station_index: 0 });
    return a!;
  });
  await enterData(page);
  return { main };
}

async function enterData(page: Page): Promise<void> {
  await page.getByTestId('mode-data').click();
  await expect(page.getByTestId('data-workspace')).toBeVisible();
}

const grid = (page: Page) => page.getByTestId('data-workspace').getByRole('grid');
const inStore = (page: Page, fn: (s: ReturnType<Stores['__E2E_TEST__']['dataWorkspaceStore']['getState']>) => void) =>
  page.evaluate(`(${fn.toString()})(window.__E2E_TEST__.dataWorkspaceStore.getState())`);

/** Data as a first entry finds it, with the map pane open or closed. */
async function freshEntry(page: Page, map: boolean): Promise<void> {
  await page.getByTestId('mode-survey').click();
  await inStore(page, (s) => s.resetForProject());
  await inStore(page, map ? (s) => s.setMapPaneOpen(true) : (s) => s.setMapPaneOpen(false));
  await enterData(page);
  await expect(page.getByTestId('data-map-pane-header')).toHaveCount(map ? 1 : 0);
}

/** Every heading whose left edge is on screen: is it whole, and is its label? */
interface Layout {
  scrollLeft: number;
  whole: string[];
  cutOnScreen: string[];
  ellipsized: string[];
  overflows: boolean;
  bar: boolean;
  sharedLabelStarts: boolean;
}
const layout = (page: Page): Promise<Layout> =>
  grid(page).evaluate((el) => {
    const box = el.getBoundingClientRect();
    const right = box.left + el.clientWidth;
    const corner = el.querySelector('.sg-corner')!.getBoundingClientRect();
    const heads = [...el.querySelectorAll<HTMLElement>('[role="columnheader"]')].map((h) => {
      const r = h.getBoundingClientRect();
      const label = h.querySelector('span')!;
      return {
        key: h.dataset.testid!.replace('data-grid-header-', ''),
        whole: r.left >= corner.right - 0.5 && r.right <= right + 0.5,
        onScreen: r.left >= corner.right - 0.5 && r.left < right - 0.5,
        ellipsized: label.scrollWidth > label.clientWidth,
      };
    });
    const label = el.querySelector('[data-testid^="data-chip-merge-"]')!.getBoundingClientRect();
    return {
      scrollLeft: el.scrollLeft,
      whole: heads.filter((h) => h.whole).map((h) => h.key),
      cutOnScreen: heads.filter((h) => h.onScreen && !h.whole).map((h) => h.key),
      ellipsized: heads.filter((h) => h.ellipsized).map((h) => h.key),
      overflows: (el.firstElementChild as HTMLElement).offsetWidth > el.clientWidth,
      bar: document.querySelector('[data-testid="data-scroll-bar"]') !== null,
      sharedLabelStarts: label.left >= corner.right && label.left < right,
    };
  });

const activeCell = (page: Page) => grid(page).getAttribute('aria-activedescendant');
const FOUR = ['length', 'azimuth', 'depth_in', 'depth_out'];
const box = async (page: Page, testId: string) => (await page.getByTestId(testId).boundingBox())!;

test.describe('Data workspace readability', () => {
  for (const [width, height] of [[1920, 1080], [1440, 900], [1280, 800], [1152, 720], [1024, 768], [800, 600]] as const) {
    test(`the four measurements are whole at ${width} x ${height}, and the notes one key away`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openData(page);
      for (const map of [false, true]) {
        const at = `map ${map ? 'open' : 'closed'}`;
        await freshEntry(page, map);
        // At the smallest window the map leaves room for three.
        const whole = width === 800 && map ? FOUR.slice(0, 3) : FOUR;
        await expect.poll(async () => (await layout(page)).whole.slice(0, whole.length), { message: at }).toEqual(whole);
        const now = await layout(page);
        expect(now, at).toMatchObject({ scrollLeft: 0, ellipsized: [], sharedLabelStarts: true });
        expect(now.cutOnScreen.filter((k) => FOUR.includes(k)), at).toEqual([]);
        // A bar exactly when there is something to scroll to.
        expect(now.bar, at).toBe(now.overflows);
        expect(await activeCell(page), at).toBe('sg-cell-2-length');

        await grid(page).focus();
        await page.keyboard.press('End');
        await expect.poll(async () => (await layout(page)).whole, { message: `${at}, End` }).toContain('comment');
        expect(await activeCell(page), at).toBe('sg-cell-2-comment');
        await page.keyboard.press('Home');
        await expect.poll(async () => (await layout(page)).scrollLeft, { message: `${at}, Home` }).toBe(0);
      }
    });
  }

  test('the default columns need no scroll bar at 1440 px', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openData(page);
    await expect.poll(async () => (await layout(page)).whole).toContain('comment');
    await expect(page.getByTestId('data-scroll-bar')).toHaveCount(0);
  });

  for (const [w, h] of [[1440, 900], [1024, 768]] as const) {
    test(`keeps the widths, order and columns the user chose at ${w} x ${h}`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: h });
      await openData(page);
      const width = (key: string) => page.getByTestId(`data-grid-header-${key}`).evaluate((el) => (el as HTMLElement).offsetWidth);
      for (const map of [false, true]) {
        await inStore(page, (s) => s.setColumnWidths({ azimuth: 130, comment: 320 }));
        await freshEntry(page, map);
        expect(await width('azimuth')).toBe(130);
        expect(await width('comment')).toBe(320);
        // The others still show their headings whole, by scrolling if need be.
        expect((await layout(page)).ellipsized).toEqual([]);
        await inStore(page, (s) => s.setColumnWidths({}));

        // Name first: it takes the active cell, on the first station.
        await inStore(page, (s) => s.setHiddenColumns(s.hiddenColumns.filter((k) => k !== 'name')));
        await freshEntry(page, map);
        await expect.poll(() => activeCell(page)).toBe('sg-cell-1-name');
        expect(await layout(page)).toMatchObject({ scrollLeft: 0, ellipsized: [] });
        await inStore(page, (s) => s.setHiddenColumns([...s.hiddenColumns, 'name']));
      }
    });
  }

  test('the scroll bar drags and pages, and leaves the keyboard in the table', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await openData(page);
    await freshEntry(page, true);
    const left = () => grid(page).evaluate((el) => Math.round(el.scrollLeft));
    const range = () => grid(page).evaluate((el) => el.scrollWidth - el.clientWidth);
    await expect(page.getByTestId('data-scroll-bar')).toBeVisible();
    // The webview's own horizontal bar is gone: the rows reach the grid's edge.
    expect(await grid(page).evaluate((el) => (el as HTMLElement).offsetHeight - el.clientHeight)).toBe(0);
    await grid(page).focus();

    const thumb = await box(page, 'data-scroll-bar-thumb');
    const track = await box(page, 'data-scroll-bar');
    await page.mouse.move(thumb.x + 10, thumb.y + 4);
    await page.mouse.down();
    await page.mouse.move(track.x + track.width, thumb.y + 4, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await range()) - (await left())).toBeLessThanOrEqual(1);
    expect((await layout(page)).whole).toContain('comment');
    await expect(page.getByTestId('data-scroll-bar')).toHaveAttribute('aria-valuenow', String(await left()));

    await page.mouse.click(track.x + 3, track.y + 6);
    await expect.poll(left).toBeLessThan((await range()) / 2);
    await expect(grid(page)).toBeFocused();
    // The active cell is off to the left by now or not: the next key shows it.
    await page.keyboard.type('7');
    await expect(page.getByTestId('data-grid-cell-editor')).toBeInViewport({ ratio: 1 });
    expect((await layout(page)).whole).toContain('length');
    await page.keyboard.press('Escape');
  });

  test('comes back to the cell and the position it was left at, in a smaller window too', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const { main } = await openData(page);
    const at = () => grid(page).evaluate((el) => [Math.round(el.scrollLeft), Math.round(el.scrollTop)]);
    const leaveAndReturn = async () => {
      await page.getByTestId('mode-survey').click();
      await expect(page.getByTestId('data-workspace')).toHaveCount(0);
      await enterData(page);
    };
    await page.getByTestId(`data-cell-sh-${main}-6-length`).click();
    await page.keyboard.press('End');
    await grid(page).evaluate((el) => { el.scrollTop = 99; });
    const before = await at();
    expect(before[0]).toBeGreaterThan(0);
    const cell = await activeCell(page);
    await leaveAndReturn();
    await expect.poll(at).toEqual(before);
    expect(await activeCell(page)).toBe(cell);

    // Opening the map leaves less than half the width: the cell stays in view.
    await page.getByTestId('data-map-toggle').click();
    await expect.poll(async () => (await layout(page)).whole).toContain('comment');
    await page.getByTestId('mode-survey').click();
    await page.setViewportSize({ width: 1024, height: 600 });
    await enterData(page);
    await expect.poll(async () => (await layout(page)).whole).toContain('comment');
    await expect(page.getByTestId(`data-cell-sh-${main}-6-comment`)).toBeInViewport();
    expect(await activeCell(page)).toBe(cell);

    // Scrolled back to the readings on purpose: they stay, not the comment.
    await page.getByTestId('data-map-toggle').click();
    await grid(page).evaluate((el) => { el.scrollLeft = 0; });
    await leaveAndReturn();
    await expect.poll(async () => (await layout(page)).whole.slice(0, 4)).toEqual(FOUR);
    expect((await at())[0]).toBe(0);
    expect(await activeCell(page)).toBe(cell);
  });

  test('every way in stays on the readings: Open in Data, and Back to Data', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    const { main } = await openData(page);
    const left = () => grid(page).evaluate((el) => Math.round(el.scrollLeft));
    await freshEntry(page, true);

    // Open in Data on a line lands on a station, whose only value is the
    // comment at the far right: the table must not go there by itself.
    await page.getByTestId('mode-survey').click();
    await inStore(page, (s) => s.resetForProject());
    await page.evaluate((id) => {
      (window as unknown as Stores).__E2E_TEST__.uiStore.getState().setSelection({ type: 'station', stationRef: { line_id: id, station_index: 1 } });
    }, main);
    await page.keyboard.press('Control+3');
    await page.getByTestId('data-table-open-in-data').click();
    await expect(page.getByTestId('data-workspace')).toBeVisible();
    await expect.poll(() => activeCell(page)).toBe('sg-cell-3-length');
    await expect.poll(async () => (await layout(page)).whole.slice(0, 4)).toEqual(FOUR);
    expect(await left()).toBe(0);

    // Left on a comment but scrolled back to the readings, and back by the chip.
    await grid(page).focus();
    await page.keyboard.press('End');
    await expect.poll(left).toBeGreaterThan(0);
    await grid(page).evaluate((el) => { el.scrollLeft = 0; });
    await page.getByTestId('data-map-pane-open-in-survey').click();
    await page.getByTestId('back-to-data').click();
    await expect(page.getByTestId('data-workspace')).toBeVisible();
    await expect.poll(async () => (await layout(page)).whole.slice(0, 4)).toEqual(FOUR);
    expect(await left()).toBe(0);

    // Left with the comment in view: it is in view again.
    await grid(page).focus();
    await page.keyboard.press('End');
    await expect.poll(left).toBeGreaterThan(0);
    const at = await left();
    await page.getByTestId('data-map-pane-open-in-survey').click();
    await page.getByTestId('back-to-data').click();
    await expect.poll(left).toBe(at);
  });

  test('a popover editor opens on its cell from far away, with the letter typed', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    const { main } = await openData(page);
    await inStore(page, (s) => s.setHiddenColumns(s.hiddenColumns.filter((k) => k !== 'surveyors')));
    await page.getByTestId(`data-cell-sh-${main}-1-surveyors`).click();
    await grid(page).evaluate((el) => { el.scrollTop = el.scrollHeight; el.scrollLeft = 0; });
    await expect(page.getByTestId(`data-cell-sh-${main}-1-surveyors`)).toHaveCount(0);
    await grid(page).focus();
    await page.keyboard.type('A');
    await expect(page.getByTestId('credit-cell-editor')).toBeInViewport();
    await expect(page.getByTestId('credit-cell-editor').locator('input, textarea').first()).toHaveValue('A');
    await expect(page.getByTestId(`data-cell-sh-${main}-1-surveyors`)).toBeInViewport();
  });

  for (const [width, height, map] of [[1440, 900, false], [1024, 768, true], [800, 600, true]] as const) {
    const at = `${width} x ${height}, map ${map ? 'open' : 'closed'}`;
    test(`warnings and statistics cover nothing, and the rows do not move for them: ${at}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const { main } = await openData(page);
      await freshEntry(page, map);
      const firstRow = await box(page, `data-row-st-${main}-0`);
      const lengthCell = (n: number) => page.getByTestId(`data-cell-sh-${main}-${n}-length`);

      // Selection statistics: every figure whole, below the counts when they must be.
      await lengthCell(1).click();
      await lengthCell(4).click({ modifiers: ['Shift'] });
      await expect(page.getByTestId('data-status-selection')).toContainText('Max');
      for (const id of ['data-status-counts', 'data-status-selection']) {
        expect(await page.getByTestId(id).evaluate((el) => el.scrollWidth <= el.clientWidth || el.clientWidth === 0)).toBe(true);
        const [inner, bar] = [await box(page, id), await box(page, 'data-status-bar')];
        expect(inner.x + inner.width).toBeLessThanOrEqual(bar.x + bar.width);
        expect(inner.y + inner.height).toBeLessThanOrEqual(bar.y + bar.height);
      }

      // A warning takes a row of its own above them.
      await lengthCell(2).click();
      await page.keyboard.press('Delete');
      await expect(page.getByTestId('data-notice')).toContainText('Required readings cannot be cleared');
      await expect(page.getByTestId('toast')).toHaveCount(0);
      const table = await grid(page).boundingBox();
      const [notice, status, footer] = [await box(page, 'data-notices'), await box(page, 'data-status-bar'), await box(page, 'status-bar')];
      expect(notice.y).toBeGreaterThanOrEqual(table!.y + table!.height);
      expect(notice.y + notice.height).toBeLessThanOrEqual(status.y);
      expect(status.y + status.height).toBeLessThanOrEqual(footer.y);
      expect((await box(page, `data-row-st-${main}-0`)).y).toBe(firstRow.y);
      await expect(grid(page)).toBeFocused();

      // Any other toast floats clear of all of it.
      await page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.uiStore.getState().showToast('Saved', 'probe', 'success'));
      await expect(page.getByTestId('toast')).toBeVisible();
      await expect.poll(async () => {
        const toast = await box(page, 'toast');
        return toast.y + toast.height;
      }).toBeLessThanOrEqual(notice.y);
      await page.getByTestId('data-notice-dismiss-data-record-warning').click();
      await expect(page.getByTestId('data-notices')).toHaveCount(0);
      await expect(grid(page)).toBeFocused();
    });
  }

  test('a warning never covers the row it is about: the last row on screen moves up for it', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    const { main } = await openData(page);
    await grid(page).focus();
    await page.keyboard.press('PageDown');
    const id = (await activeCell(page))!;
    const cell = page.locator(`[id="${id}"]`);
    const bottom = async () => {
      const [c, g] = [(await cell.boundingBox())!, (await grid(page).boundingBox())!];
      return Math.round(c.y + c.height - (g.y + g.height));
    };
    expect(await bottom()).toBeLessThanOrEqual(0);
    await page.evaluate(() =>
      (window as unknown as Stores).__E2E_TEST__.uiStore.getState().showToast('Synthetic warning', 'data-record-warning', 'warning'));
    await expect(page.getByTestId('data-notice')).toBeVisible();
    await expect.poll(bottom).toBeLessThanOrEqual(0);
    expect(main).toBeDefined();
  });

  test('the active row never hides behind the headings, scrolled up to or found by a filter', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await openData(page);
    // How far the active row reaches under the headings (0 or less: not at all).
    const hidden = () =>
      grid(page).evaluate((el) => {
        const row = el.querySelector('[data-active="true"]');
        const head = el.querySelector('[role="columnheader"]')!.getBoundingClientRect();
        return row ? Math.round(head.bottom - row.getBoundingClientRect().top) : Infinity;
      });
    await grid(page).focus();
    await page.keyboard.press('PageDown');
    await page.keyboard.press('PageDown');
    for (let i = 0; i < 20; i++) await page.keyboard.press('ArrowUp');
    await expect.poll(hidden).toBeLessThanOrEqual(0);
    await page.keyboard.press('Control+Home');
    await expect.poll(hidden).toBeLessThanOrEqual(0);

    // The filter takes the active shot away while the table is scrolled down.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await grid(page).evaluate((el) => { el.scrollTop = 600; });
    await page.getByTestId('data-rowtype-stations').click();
    await expect.poll(hidden).toBeLessThanOrEqual(0);
    // Stations have no length, and their Comment is off to the right: the table
    // stays on the names and shared labels instead of going there.
    expect(await layout(page)).toMatchObject({ scrollLeft: 0, sharedLabelStarts: true });
  });

  test('headings, names, shared labels, counts and warnings reach 4.5:1 in every theme', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    const { main } = await openData(page);
    // A selection over two rows and two columns: normal, selected and active
    // headings and names are all on screen.
    await page.getByTestId(`data-cell-sh-${main}-1-length`).click();
    await page.getByTestId(`data-cell-sh-${main}-2-azimuth`).click({ modifiers: ['Shift'] });
    await page.evaluate(() =>
      (window as unknown as Stores).__E2E_TEST__.uiStore.getState().showToast('Synthetic warning', 'data-record-warning', 'warning'));
    await expect(page.getByTestId('data-notice')).toBeVisible();
    const themes = ['dark', 'light', 'cave', 'dracula', 'one_dark', 'solarized_light', 'catppuccin_latte', 'nord', 'catppuccin_mocha', 'kaleido_eink'];
    const low = await page.evaluate(({ themes, main }) => {
      type Rgba = [number, number, number, number];
      const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      const rgba = (css: string): Rgba => {
        canvas.clearRect(0, 0, 1, 1);
        canvas.fillStyle = css;
        canvas.fillRect(0, 0, 1, 1);
        const d = canvas.getImageData(0, 0, 1, 1).data;
        return [d[0]!, d[1]!, d[2]!, d[3]! / 255];
      };
      const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i]! * top[3] + under[i]! * (1 - top[3])).concat(1) as Rgba;
      const luminance = ([r, g, b]: Rgba) => {
        const f = (v: number) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const ratio = (a: Rgba, b: Rgba) => {
        const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
        return (hi! + 0.05) / (lo! + 0.05);
      };
      // What is behind the element: the backgrounds up to the first opaque one,
      // with the gutter's inset tint (a box-shadow) over its own.
      const behind = (el: Element): Rgba => {
        const layers: Rgba[] = [];
        for (let e: Element | null = el; e; e = e.parentElement) {
          const cs = getComputedStyle(e);
          const inset = /^((?:rgba?|color|oklab|oklch)\([^)]*\)).*999px inset/.exec(cs.boxShadow)?.[1];
          if (inset) layers.push(rgba(inset));
          layers.push(rgba(cs.backgroundColor));
          if (layers.at(-1)![3] === 1) break;
        }
        return layers.reduceRight((under, top) => over(top, under), [0, 0, 0, 1] as Rgba);
      };
      const q = (s: string) => document.querySelector(`[data-testid="data-workspace"] ${s}`);
      const row = (part: string) => q(`[data-testid="data-row-name-${part}"]`);
      const targets: Record<string, Element | null> = {
        'heading': q('[data-testid="data-grid-header-depth_in"] span'),
        'selected heading': q('[data-testid="data-grid-header-azimuth"] span'),
        'active heading': q('[data-testid="data-grid-header-length"] span'),
        'station name': row(`st-${main}-3`),
        'Station ID': row(`st-${main}-3`)?.querySelector('.dw-station-id') ?? null,
        'shot name': row(`sh-${main}-4`),
        'selected station name': row(`st-${main}-1`),
        'selected Station ID': row(`st-${main}-1`)?.querySelector('.dw-station-id') ?? null,
        'selected shot name': row(`sh-${main}-2`),
        'active shot name': row(`sh-${main}-1`),
        'line name': q(`[data-testid="data-line-header-${main}"]`),
        'shared label': q('[data-testid^="data-chip-merge-"] > span'),
        'counts': q('[data-testid="data-status-counts"]'),
        'warning': q('[data-testid="data-notice"] span'),
      };
      const out: string[] = [];
      for (const [name, el] of Object.entries(targets)) if (!el) out.push(`${name}: not on screen`);
      // The grid fades its tints between states; read the end of it.
      const still = document.createElement('style');
      still.textContent = '* { transition: none !important; }';
      document.head.append(still);
      const html = document.documentElement;
      const was = html.dataset.theme;
      for (const theme of themes) {
        html.dataset.theme = theme;
        for (const [name, el] of Object.entries(targets)) {
          if (!el) continue;
          const bg = behind(el);
          const r = ratio(over(rgba(getComputedStyle(el).color), bg), bg);
          if (r < 4.5) out.push(`${theme} ${name}: ${r.toFixed(2)}`);
        }
        // The scroll bar is a control, not text: 3:1.
        const thumb = q('[data-testid="data-scroll-bar-thumb"]')!;
        const r = ratio(rgba(getComputedStyle(thumb).backgroundColor), behind(thumb.parentElement!));
        if (r < 3) out.push(`${theme} scroll bar: ${r.toFixed(2)}`);
      }
      html.dataset.theme = was;
      return out;
    }, { themes, main });
    expect(low).toEqual([]);
  });
});
