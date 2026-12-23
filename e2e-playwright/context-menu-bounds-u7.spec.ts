import { test, expect, type Page } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  seedProjectWithLines,
  waitForMapReady,
  waitForNoDialogs,
} from './helpers/app';

interface StationRef {
  line_id: number;
  station_index: number;
}

interface MockWindow {
  __E2E_TEST__: {
    projectStore: {
      getState: () => {
        project: { lines: Array<{ id: number; name: string; shots: Array<{ id: number }> }> } | null;
        mergeStations: (a: StationRef, b: StationRef) => Promise<unknown>;
        createLoopClosure: (a: StationRef, b: StationRef, strategy: string) => Promise<unknown>;
      };
    };
    uiStore: {
      getState: () => {
        openDialog: (dialog: string, data?: Record<string, unknown>) => void;
        setGeometryMode: (mode: 'measured' | 'closureAdjusted', source?: string) => void;
      };
    };
  };
}

/**
 * Seed a synthetic 5-line junction with a loop closure so the station context
 * menu carries every junction row (Detach Line, Remove Closure, Add Shot,
 * Combine Lines..., Split/Edit/Reverse/Delete) - the exact U7 scenario.
 */
async function seedFiveLineClosureJunction(page: Page): Promise<{ junctionRef: StationRef; lineIds: number[] }> {
  await setupMockedPage(page);
  await createProject(page, 'U7 Menu Bounds');

  await seedProjectWithLines(page, [
    {
      name: 'Main Trunk',
      direction: 'in',
      shots: [
        { azimuth_in: 0, azimuth_out: 0, length: 10, depth_in: 5, depth_out: 5 },
        { azimuth_in: 90, azimuth_out: 90, length: 10, depth_in: 5, depth_out: 5 },
      ],
    },
    {
      name: 'North Branch',
      direction: 'in',
      shots: [{ azimuth_in: 180, azimuth_out: 180, length: 10, depth_in: 5, depth_out: 5 }],
    },
    {
      name: 'East Branch',
      direction: 'in',
      shots: [{ azimuth_in: 60, azimuth_out: 60, length: 10, depth_in: 5, depth_out: 5 }],
    },
    {
      name: 'South Branch',
      direction: 'in',
      shots: [{ azimuth_in: 210, azimuth_out: 210, length: 10, depth_in: 5, depth_out: 5 }],
    },
    {
      name: 'Loop Return',
      direction: 'in',
      shots: [
        { azimuth_in: 270, azimuth_out: 270, length: 10, depth_in: 5, depth_out: 5 },
        { azimuth_in: 355, azimuth_out: 355, length: 10, depth_in: 5, depth_out: 5 },
      ],
    },
  ]);

  await waitForMapReady(page);
  await waitForNoDialogs(page);

  const result = await page.evaluate(async () => {
    const e2e = (window as unknown as MockWindow).__E2E_TEST__;
    const ps = e2e.projectStore.getState();
    const lines = ps.project?.lines ?? [];
    if (lines.length < 5) throw new Error('Expected 5 seeded lines');
    const junction: StationRef = { line_id: lines[0]!.id, station_index: 2 };
    // Merge lines 2, 3, 4 into Main Trunk's end station, and tie Loop Return
    // from Main Trunk:0 back to the junction with a loop closure.
    await ps.mergeStations(junction, { line_id: lines[1]!.id, station_index: 0 });
    await ps.mergeStations(junction, { line_id: lines[2]!.id, station_index: 0 });
    await ps.mergeStations(junction, { line_id: lines[3]!.id, station_index: 0 });
    await ps.mergeStations({ line_id: lines[0]!.id, station_index: 0 }, { line_id: lines[4]!.id, station_index: 0 });
    await ps.createLoopClosure(junction, { line_id: lines[4]!.id, station_index: 2 }, 'Batch');
    return {
      junctionRef: junction,
      lineIds: lines.map((l) => l.id),
    };
  });

  await waitForNoDialogs(page);
  return result;
}

async function openStationMenu(page: Page, ref: StationRef, position: { x: number; y: number }) {
  await page.evaluate(
    ({ ref: targetRef, position: pos }) => {
      (window as unknown as MockWindow).__E2E_TEST__.uiStore.getState().openDialog('context-menu', {
        target: { type: 'station', ref: targetRef },
        position: pos,
        survivesScroll: true,
      });
    },
    { ref, position },
  );
  await expect(page.getByTestId('context-menu')).toBeVisible();
}

test.describe('Issue #843 U7: Context menu bounds, scrolling, keyboard access, and tooltips', () => {
  test('5-line junction + closure menu stays inside 800x500 (160% zoom) and 640x360 viewports, reaching first & last actions by mouse and keyboard', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 800, height: 500 });
    const { junctionRef } = await seedFiveLineClosureJunction(page);

    // 800x500 mirrors 1280x800 at 160% zoom: menu must not clip top or bottom.
    await openStationMenu(page, junctionRef, { x: 400, y: 360 });
    const menu = page.getByTestId('context-menu');
    const box500 = await menu.boundingBox();
    expect(box500).not.toBeNull();
    expect(box500!.x).toBeGreaterThanOrEqual(8);
    expect(box500!.y).toBeGreaterThanOrEqual(8);
    expect(box500!.x + box500!.width).toBeLessThanOrEqual(800 - 8 + 1);
    expect(box500!.y + box500!.height).toBeLessThanOrEqual(500 - 8 + 1);

    const editBtn = menu.getByRole('button', { name: 'Edit Station' });
    const deleteBtn = menu.getByRole('button', { name: 'Delete Station' });
    await expect(editBtn).toBeVisible();
    await expect(deleteBtn).toBeVisible();
    const editBox500 = await editBtn.boundingBox();
    expect(editBox500!.y).toBeGreaterThanOrEqual(8);

    // Activate first action (Edit Station) via mouse.
    await editBtn.click();
    await expect(page.getByTestId('edit-station-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await waitForNoDialogs(page);

    // Now shrink to an ultra-short window (640x360) where the menu MUST scroll.
    await page.setViewportSize({ width: 640, height: 360 });
    await page.waitForFunction(() => window.innerWidth === 640 && window.innerHeight === 360);
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await openStationMenu(page, junctionRef, { x: 610, y: 310 });
    const box360 = await menu.boundingBox();
    expect(box360).not.toBeNull();
    expect(box360!.x).toBeGreaterThanOrEqual(8);
    expect(box360!.y).toBeGreaterThanOrEqual(8);
    expect(box360!.x + box360!.width).toBeLessThanOrEqual(640 - 8 + 1);
    expect(box360!.y + box360!.height).toBeLessThanOrEqual(360 - 8 + 1);

    const isScrollable = await menu.evaluate((el) => el.scrollHeight > el.clientHeight);
    expect(isScrollable).toBe(true);

    // Keyboard End + Enter scrolls to and activates Delete Station (last action).
    await page.keyboard.press('End');
    await expect(deleteBtn).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await waitForNoDialogs(page);

    // Keyboard ArrowDown + Enter activates Edit Station (first action).
    await openStationMenu(page, junctionRef, { x: 610, y: 310 });
    await page.keyboard.press('ArrowDown');
    await expect(editBtn).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('edit-station-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await waitForNoDialogs(page);

    // Mouse scroll inside the short menu reaches Delete Station without dismissing.
    await openStationMenu(page, junctionRef, { x: 300, y: 200 });
    await menu.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(menu).toBeVisible();
    const deleteBoxScrolled = await deleteBtn.boundingBox();
    expect(deleteBoxScrolled).not.toBeNull();
    expect(deleteBoxScrolled!.y + deleteBoxScrolled!.height).toBeLessThanOrEqual(360);
    await deleteBtn.click();
    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
  });

  test('read-only closure-adjusted menu shows one explanation per row and keeps side tooltips inside narrow viewports', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 520, height: 380 });
    const { junctionRef } = await seedFiveLineClosureJunction(page);

    await page.evaluate(() => {
      (window as unknown as MockWindow).__E2E_TEST__.uiStore.getState().setGeometryMode('closureAdjusted', 'e2e');
    });

    await openStationMenu(page, junctionRef, { x: 260, y: 200 });
    const menu = page.getByTestId('context-menu');

    // No disabled row may carry a native `title` alongside `DisabledReason`.
    const titles = await menu.evaluate((el) =>
      Array.from(el.querySelectorAll('button')).map((b) => ({
        label: b.textContent?.trim(),
        title: b.getAttribute('title'),
        ariaDisabled: b.getAttribute('aria-disabled'),
      })),
    );
    expect(titles.length).toBeGreaterThan(5);
    for (const row of titles) {
      expect(row.ariaDisabled).toBe('true');
      expect(row.title).toBeNull();
    }

    // Hover a disabled row near the right edge and verify the side tooltip stays fully on screen.
    const editBtn = menu.getByRole('button', { name: 'Edit Station' });
    await editBtn.hover();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toBeVisible();
    const tipBox = await tooltip.boundingBox();
    expect(tipBox).not.toBeNull();
    expect(tipBox!.x).toBeGreaterThanOrEqual(8 - 1);
    expect(tipBox!.y).toBeGreaterThanOrEqual(8 - 1);
    expect(tipBox!.x + tipBox!.width).toBeLessThanOrEqual(520 - 8 + 1);
    expect(tipBox!.y + tipBox!.height).toBeLessThanOrEqual(380 - 8 + 1);
  });

  test('nested Combine Lines submenus stay inside a tight viewport, cascade outward, and close cleanly level by level with Escape', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 760, height: 420 });
    const { junctionRef } = await seedFiveLineClosureJunction(page);

    await openStationMenu(page, junctionRef, { x: 720, y: 200 });
    const menu = page.getByTestId('context-menu');
    const combineBtn = menu.getByRole('button', { name: 'Combine Lines...' });
    await expect(combineBtn).toBeEnabled();

    // Open level-1 submenu via hover, then level-2 via hover; both must stay on-screen
    // and cascade left instead of folding back on top of the main menu.
    await combineBtn.scrollIntoViewIfNeeded();
    await combineBtn.hover();
    const sub1 = page.getByTestId('context-menu-submenu');
    await expect(sub1).toBeVisible();
    const menuBox = await menu.boundingBox();
    const sub1Box = await sub1.boundingBox();
    expect(menuBox).not.toBeNull();
    expect(sub1Box).not.toBeNull();
    expect(sub1Box!.x).toBeGreaterThanOrEqual(8 - 1);
    expect(sub1Box!.y).toBeGreaterThanOrEqual(8 - 1);
    expect(sub1Box!.x + sub1Box!.width).toBeLessThanOrEqual(760 - 8 + 1);
    expect(sub1Box!.y + sub1Box!.height).toBeLessThanOrEqual(420 - 8 + 1);
    expect(sub1Box!.x + sub1Box!.width).toBeLessThanOrEqual(menuBox!.x + 4);

    await page.getByTestId('context-menu-subitem-0').hover();
    const sub2 = page.getByTestId('context-menu-submenu-2');
    await expect(sub2).toBeVisible();
    const sub2Box = await sub2.boundingBox();
    expect(sub2Box).not.toBeNull();
    expect(sub2Box!.x).toBeGreaterThanOrEqual(8 - 1);
    expect(sub2Box!.y).toBeGreaterThanOrEqual(8 - 1);
    expect(sub2Box!.x + sub2Box!.width).toBeLessThanOrEqual(760 - 8 + 1);
    expect(sub2Box!.y + sub2Box!.height).toBeLessThanOrEqual(420 - 8 + 1);
    expect(sub2Box!.x + sub2Box!.width).toBeLessThanOrEqual(sub1Box!.x + 4);

    // Escape closes level-2, then level-1, then the main menu.
    await page.keyboard.press('Escape');
    await expect(sub2).toHaveCount(0);
    await expect(sub1).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sub1).toHaveCount(0);
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  });
});
