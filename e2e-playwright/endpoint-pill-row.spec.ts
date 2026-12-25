import { test, expect } from './fixtures/coverage';
import type { Page } from '@playwright/test';
import { setupMockedPage, createProject, seedProjectWithLines, waitForMapIdle } from './helpers/app';

/**
 * The label and pill rows of the Details panel (line Endpoints, shot
 * Connected) stay one text line high with a long name: the label does not
 * wrap, the pill is not stretched, and the cut-off name is in the tooltip.
 */

interface E2E {
  projectStore: {
    getState: () => { project: { lines: Array<{ id: number; shots: Array<{ id: number }> }> } | null; refreshProjectState: () => Promise<void> };
  };
  uiStore: { getState: () => { setSelection: (s: unknown) => void; setSyntacticLevel: (l: string) => void } };
}

const LONG = 'VeryLongEastEndpointBeyondTheSecondRestriction';
const LONG_LINE = 'Side Passage Beyond The Second Restriction Upstream';

const select = (page: Page, selection: unknown) =>
  page.evaluate(
    (s) => (window as unknown as { __E2E_TEST__: E2E }).__E2E_TEST__.uiStore.getState().setSelection(s),
    selection,
  );

/** The row of a link: its label's and pill's boxes, and whether they fit it. */
const rowOf = (page: Page, testId: string) =>
  page
    .getByTestId('detail-panel')
    .getByTestId(testId)
    .evaluate((link) => {
      const row = link.parentElement!;
      const label = link.previousElementSibling as HTMLElement;
      const range = document.createRange();
      range.selectNodeContents(label);
      return {
        height: link.getBoundingClientRect().height,
        labelLines: new Set(Array.from(range.getClientRects(), (r) => Math.round(r.top))).size,
        overflow: link.getBoundingClientRect().right - row.getBoundingClientRect().right,
        gap: link.getBoundingClientRect().left - label.getBoundingClientRect().right,
      };
    });

test('a long name never makes an endpoint pill two lines high', async ({ page }) => {
  await setupMockedPage(page);
  await createProject(page, 'Endpoint Pills');
  const leg = { azimuth_in: 90, azimuth_out: 90, length: 10, depth_in: 5, depth_out: 5 };
  await seedProjectWithLines(page, [{ name: LONG_LINE, shots: [leg, leg] }]);
  await waitForMapIdle(page);
  const { lineId, shotId } = await page.evaluate(() => {
    const line = (window as unknown as { __E2E_TEST__: E2E }).__E2E_TEST__.projectStore.getState().project!.lines[0]!;
    return { lineId: line.id, shotId: line.shots[1]!.id };
  });
  await page.evaluate(
    async ({ id, name }) => {
      const w = window as unknown as {
        __MOCK_SET_STATION_NAME__: (l: number, i: number, n: string | null) => void;
        __E2E_TEST__: E2E;
      };
      w.__MOCK_SET_STATION_NAME__(id, 0, 'A1');
      w.__MOCK_SET_STATION_NAME__(id, 2, name);
      await w.__E2E_TEST__.projectStore.getState().refreshProjectState();
    },
    { id: lineId, name: LONG },
  );

  const panel = page.getByTestId('detail-panel');
  const first = panel.getByTestId(`station-${lineId}-0-link`);
  const last = panel.getByTestId(`station-${lineId}-2-link`);

  await select(page, { type: 'line', lineId });
  await expect(last).toBeVisible();
  const short = await rowOf(page, `station-${lineId}-0-link`);
  const checkRow = async (testId: string) => {
    const row = await rowOf(page, testId);
    expect(row.labelLines).toBe(1);
    expect(Math.abs(row.height - short.height)).toBeLessThanOrEqual(1);
    expect(row.overflow).toBeLessThanOrEqual(1);
    expect(row.gap).toBeGreaterThanOrEqual(4);
  };
  await checkRow(`station-${lineId}-2-link`);

  // Only the cut-off name is in a tooltip.
  await last.hover();
  await expect(last).toHaveAttribute('title', LONG);
  await first.hover();
  await expect(first).not.toHaveAttribute('title');

  // Shot details: End station and the line row, the same layout.
  await select(page, { type: 'shot', lineId, shotId });
  await expect(last).toBeVisible();
  await checkRow(`station-${lineId}-2-link`);
  await checkRow(`line-${lineId}-link`);
  await panel.getByTestId(`line-${lineId}-link`).hover();
  await expect(panel.getByTestId(`line-${lineId}-link`)).toHaveAttribute('title', LONG_LINE);

  // Below Full highlighting the link is plain text: it stays inside the panel.
  await page.evaluate(() =>
    (window as unknown as { __E2E_TEST__: E2E }).__E2E_TEST__.uiStore.getState().setSyntacticLevel('off'),
  );
  await expect(last).not.toHaveClass(/sh-lpill/);
  expect((await rowOf(page, `station-${lineId}-2-link`)).overflow).toBeLessThanOrEqual(1);
});
