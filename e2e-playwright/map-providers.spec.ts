import { test, expect, type Page } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  waitForMapReady,
  openSettingsFromMenu,
  selectDropdownOption,
} from './helpers/app';

/**
 * Imagery providers in Settings > Map: the built-in Mapbox Satellite, and the
 * user's own tile services, added, tested, picked and removed there.
 *
 * The mocked backend answers `test_tile_provider` with a 1x1 PNG and serves
 * every `stalagmight-tiles` URL, so these cover the frontend's half: the form's
 * rules, the draft-until-Save contract, and that the map then asks for the
 * selected provider's tiles under its own id.
 */

const TILE_URL = 'https://tiles.example.com/{z}/{x}/{y}.jpg?key={api_key}';

async function openMapSettings(page: Page): Promise<void> {
  await openSettingsFromMenu(page);
  await page.getByTestId('settings-tab-map').click();
  await expect(page.getByTestId('section-map-providers')).toBeVisible({ timeout: 5000 });
}

/** The satellite source's first tile URL, once the layer is on the map. */
async function satelliteTileUrl(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const map = (window as unknown as {
      __stalagmight_map__?: { getSource: (id: string) => { tiles?: string[] } | undefined };
    }).__stalagmight_map__;
    return map?.getSource('satellite-tiles')?.tiles?.[0] ?? null;
  });
}

test.describe('Imagery providers', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
    await createProject(page, 'Imagery Providers Test');
    await waitForMapReady(page);
  });

  test('lists the built-in Mapbox Satellite as the provider in use', async ({ page }) => {
    await openMapSettings(page);
    await expect(page.getByTestId('map-provider-row-mapbox')).toContainText('Mapbox Satellite');
    await expect(page.getByTestId('map-provider-in-use-mapbox')).toBeVisible();
    await expect(page.getByTestId('map-provider-empty')).toBeVisible();
  });

  test('adds a provider, tests it, and draws its tiles once saved', async ({ page }) => {
    await openMapSettings(page);
    await page.getByTestId('map-provider-add').click();
    const editor = page.getByTestId('map-provider-editor');
    await expect(editor).toBeVisible();

    await page.getByTestId('map-provider-name').fill('Agency orthophotos');
    await page.getByTestId('map-provider-url').fill(TILE_URL);
    // The URL has a place for a key and none is given yet: Add says why it is off.
    await expect(page.getByTestId('map-provider-save')).toBeDisabled();
    await expect(page.getByTestId('map-provider-save')).toHaveAttribute('title', /API key/);
    await page.getByTestId('map-provider-key').fill('<your_api_key_here>');
    await expect(page.getByTestId('map-provider-key')).toHaveAttribute('type', 'password');
    await page.getByTestId('map-provider-attribution').fill('© Agency');

    await page.getByTestId('map-provider-test').click();
    await expect(page.getByTestId('map-provider-test-result')).toHaveAttribute('data-code', 'ok');
    await expect(page.getByTestId('map-provider-test-preview')).toBeVisible();

    await expect(page.getByTestId('map-provider-use-now')).toBeChecked();
    await page.getByTestId('map-provider-save').click();
    await expect(editor).toBeHidden();

    const row = page.locator('[data-testid^="map-provider-row-custom-"]');
    await expect(row).toContainText('Agency orthophotos');
    // The host only, never the path or query a key may sit in.
    await expect(row).toContainText('tiles.example.com');
    await expect(row).not.toContainText('your_api_key_here');
    await expect(row.locator('[data-testid^="map-provider-in-use-"]')).toBeVisible();

    await page.getByTestId('settings-save-button').click();
    await expect(page.getByTestId('settings-dialog')).toBeHidden();

    // The map now asks for the new provider's tiles under its own id, with a
    // revision so an edit gives MapLibre a new URL; its credit replaces Mapbox's.
    await expect.poll(() => satelliteTileUrl(page), { timeout: 5000 }).toMatch(/custom-[0-9a-f]{8}\/\{z\}\/\{y\}\/\{x\}\?r=[0-9a-f]{8}$/);
    await expect(page.getByTestId('map-attribution-text')).toHaveText('© Agency');
    await expect(page.getByTestId('map-attribution-logo')).toBeHidden();
  });

  test('switches back to Mapbox from the provider select', async ({ page }) => {
    await openMapSettings(page);
    await page.getByTestId('map-provider-add').click();
    await page.getByTestId('map-provider-name').fill('Agency orthophotos');
    await page.getByTestId('map-provider-url').fill('https://tiles.example.com/{z}/{x}/{y}.jpg');
    await page.getByTestId('map-provider-save').click();
    await page.getByTestId('settings-save-button').click();
    await expect.poll(() => satelliteTileUrl(page), { timeout: 5000 }).toContain('custom-');

    await openMapSettings(page);
    await selectDropdownOption(page, 'select-satellite-provider', 'mapbox');
    await page.getByTestId('settings-save-button').click();
    await expect.poll(() => satelliteTileUrl(page), { timeout: 5000 }).toContain('mapbox/{z}/{y}/{x}');
    await expect(page.getByTestId('map-attribution-logo')).toBeVisible();
  });

  test('switches provider from its row in the list, and back', async ({ page }) => {
    await openMapSettings(page);
    await page.getByTestId('map-provider-add').click();
    await page.getByTestId('map-provider-name').fill('Agency orthophotos');
    await page.getByTestId('map-provider-url').fill('https://tiles.example.com/{z}/{x}/{y}.jpg');
    await page.getByTestId('map-provider-use-now').uncheck();
    await page.getByTestId('map-provider-save').click();

    // Mapbox stays in use; the new row offers Use, the in-use row does not.
    await expect(page.getByTestId('map-provider-in-use-mapbox')).toBeVisible();
    await expect(page.getByTestId('map-provider-use-mapbox')).toHaveCount(0);
    const useCustom = page.locator('[data-testid^="map-provider-use-custom-"]');
    await useCustom.click();
    await expect(page.locator('[data-testid^="map-provider-in-use-custom-"]')).toBeVisible();
    await expect(page.getByTestId('map-provider-use-mapbox')).toBeVisible();
    await page.getByTestId('settings-save-button').click();
    await expect.poll(() => satelliteTileUrl(page), { timeout: 5000 }).toContain('custom-');

    await openMapSettings(page);
    await page.getByTestId('map-provider-use-mapbox').click();
    await page.getByTestId('settings-save-button').click();
    await expect.poll(() => satelliteTileUrl(page), { timeout: 5000 }).toContain('mapbox/{z}/{y}/{x}');
  });

  test('asks for a license before the Esri World Imagery template can be added', async ({ page }) => {
    await openMapSettings(page);
    await page.getByTestId('map-provider-add').click();
    await selectDropdownOption(page, 'map-provider-template', 'esri-world-imagery');

    await expect(page.getByTestId('map-provider-name')).toHaveValue('Esri World Imagery');
    await expect(page.getByTestId('map-provider-url')).toHaveValue(/server\.arcgisonline\.com/);
    await expect(page.getByTestId('map-provider-license')).toContainText('Stalagmight does not include Esri World Imagery');
    await expect(page.getByTestId('map-provider-save')).toBeDisabled();
    // Test would contact Esri too, so it waits for the same confirmation.
    await expect(page.getByTestId('map-provider-test')).toBeDisabled();

    await page.getByTestId('map-provider-license-confirm').check();
    await expect(page.getByTestId('map-provider-save')).toBeEnabled();
    await expect(page.getByTestId('map-provider-test')).toBeEnabled();
    await page.getByTestId('map-provider-save').click();
    await expect(page.locator('[data-testid^="map-provider-row-custom-"]')).toContainText('Esri World Imagery');
  });

  test('removing the provider in use falls back to Mapbox, and Cancel keeps nothing', async ({ page }) => {
    await openMapSettings(page);
    await page.getByTestId('map-provider-add').click();
    await page.getByTestId('map-provider-name').fill('Agency orthophotos');
    await page.getByTestId('map-provider-url').fill('https://tiles.example.com/{z}/{x}/{y}.jpg');
    await page.getByTestId('map-provider-save').click();
    await expect(page.getByTestId('map-provider-in-use-mapbox')).toBeHidden();

    await page.locator('[data-testid^="map-provider-remove-custom-"]').click();
    await expect(page.getByTestId('map-provider-empty')).toBeVisible();
    await expect(page.getByTestId('map-provider-in-use-mapbox')).toBeVisible();

    // Nothing was saved: the draft goes with the dialog.
    await page.getByTestId('settings-cancel-button').click();
    const discard = page.getByTestId('dialog-discard-confirm');
    if (await discard.isVisible().catch(() => false)) await discard.click();
    await expect.poll(() => satelliteTileUrl(page), { timeout: 5000 }).toContain('mapbox/');
  });
});
