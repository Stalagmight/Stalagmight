/**
 * The estimated surface position of a selected station: its details, and the
 * circle to search on the map.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { createProject, seedProjectWithLines, setupMockedPage, waitForMapIdle } from './helpers/app';

interface Win {
  __MOCK_SURFACE_ESTIMATE__?: unknown;
  __stalagmight_map__?: { getLayer: (id: string) => unknown };
  __E2E_TEST__: {
    uiStore: { getState: () => { setSelection: (sel: unknown) => void } };
    projectStore: { getState: () => { project: { lines: Array<{ id: number }> } } };
  };
}

const estimated = {
  kind: 'estimated',
  latitude: 24.55005,
  longitude: -81.77995,
  radius_m: 13.2,
  nearest_gps_m: 180.4,
  survey_disagrees: true,
};

async function select(page: Page, stationIndex: number, estimate: unknown): Promise<void> {
  await page.evaluate(
    ({ stationIndex, estimate }) => {
      const win = window as unknown as Win;
      win.__MOCK_SURFACE_ESTIMATE__ = estimate;
      const { uiStore, projectStore } = win.__E2E_TEST__;
      uiStore.getState().setSelection({
        type: 'station',
        stationRef: { line_id: projectStore.getState().project.lines[0]!.id, station_index: stationIndex },
      });
    },
    { stationIndex, estimate },
  );
}

const circleDrawn = (page: Page) =>
  page.evaluate(() => {
    const map = (window as unknown as Win).__stalagmight_map__;
    return Boolean(map?.getLayer('surface-estimate-fill') && map.getLayer('surface-estimate-outline'));
  });

test.beforeEach(async ({ page }) => {
  await setupMockedPage(page);
  await createProject(page, 'Surface Estimate');
  await seedProjectWithLines(page, [
    {
      name: 'Main',
      direction: 'in',
      shots: [
        { azimuth_in: 45, azimuth_out: 225, length: 10, depth_in: 1, depth_out: 3 },
        { azimuth_in: 90, azimuth_out: 270, length: 12, depth_in: 3, depth_out: 6 },
      ],
    },
  ]);
  await waitForMapIdle(page);
});

test('a station shows its estimate and its search circle, and leaving it clears both', async ({ page }) => {
  await select(page, 2, estimated);
  await expect(page.getByTestId('surface-estimate-radius')).toHaveText('Likely within about 15 m');
  await expect(page.getByTestId('surface-estimate-nearest')).toContainText('180 m');
  await expect(page.getByTestId('surface-estimate-warning')).toContainText('disagrees');
  await expect.poll(() => circleDrawn(page)).toBe(true);

  await select(page, 1, { kind: 'no_gps' });
  await expect(page.getByTestId('surface-estimate-none')).toContainText('not connected to a zero datum');
  await expect.poll(() => circleDrawn(page)).toBe(false);
});
