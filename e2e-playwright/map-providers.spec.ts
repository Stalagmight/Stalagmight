import { test, expect, type Page } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  waitForMapReady,
  openSettingsFromMenu,
  selectDropdownOption,
} from './helpers/app';

/**
 * Settings > Map > Imagery provider: the dropdown of every provider (built in,
 * the user's own, and Add provider...), the selected provider's settings below
 * it, the Add dialog's presets, and each provider's own cache settings.
 *
 * The mocked backend lists Esri and Mapbox (with keys) and TomTom (without one, as in
 * a build that has none, and not offered: #915), answers `test_tile_provider` with a 1x1 PNG and
 * serves every `stalagmight-tiles` URL, so these cover the frontend's half:
 * the draft-until-Save contract, and that the map then asks for the selected
 * provider's tiles under its own id.
 */

const TILE_URL = 'https://tiles.example.com/{z}/{x}/{y}.jpg?key={api_key}';
const ADD = '__add__';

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

/** Add provider... > `preset` (or `custom`). */
async function addProvider(page: Page, preset: 'esri' | 'mapbox' | 'custom'): Promise<void> {
  await selectDropdownOption(page, 'select-satellite-provider', ADD);
  await expect(page.getByTestId('map-provider-add-dialog')).toBeVisible();
  await page.getByTestId(`map-provider-preset-${preset}`).click();
  await expect(page.getByTestId('map-provider-add-dialog')).toBeHidden();
}

test.describe('Imagery providers', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
    await createProject(page, 'Imagery Providers Test');
    await waitForMapReady(page);
  });

  test('reports a refused imagery key once and ignores replies from other providers', async ({ page }) => {
    const refuse = (provider: string) => page.evaluate((id) => {
      const mock = (window as unknown as { __tauriEventMock: { emit: (name: string, value: string) => void } }).__tauriEventMock;
      mock.emit('tile-access-refused', id);
    }, provider);
    const warning = page.getByTestId('toast').filter({ hasText: 'imagery provider refused access' });
    await refuse('mapbox');
    await expect(warning).toHaveCount(0);
    await refuse('esri');
    await expect(warning).toContainText('Settings > Map');
    await warning.getByRole('button', { name: /Dismiss notification/ }).click();
    await expect(warning).toHaveCount(0);
    await refuse('esri');
    await expect(warning).toHaveCount(0);
  });

  test('shows the built-in Esri World Imagery, the default, with its settings below the dropdown', async ({ page }) => {
    await openMapSettings(page);
    const trigger = page.getByTestId('select-satellite-provider');
    await expect(trigger).toContainText('Esri World Imagery');
    await expect(trigger.getByTestId('provider-icon-esri')).toBeVisible();
    const panel = page.getByTestId('map-provider-panel-esri');
    await expect(panel).toContainText('Included with Stalagmight');
    await expect(panel.getByTestId('map-provider-cache-policy')).toContainText('as long as Esri allows');
    await expect(panel.getByTestId('map-provider-key')).toHaveCount(0);
  });

  test('shows the built-in Mapbox Satellite with its settings below the dropdown', async ({ page }) => {
    await openMapSettings(page);
    await selectDropdownOption(page, 'select-satellite-provider', 'mapbox');
    const trigger = page.getByTestId('select-satellite-provider');
    await expect(trigger).toContainText('Mapbox Satellite');
    await expect(trigger.getByTestId('provider-icon-mapbox')).toBeVisible();
    const panel = page.getByTestId('map-provider-panel-mapbox');
    await expect(panel).toContainText('Included with Stalagmight');
    await expect(panel.getByTestId('map-provider-cache-policy')).toContainText('up to 30 days');
    // Nothing to edit on a built-in provider: its key is the app's.
    await expect(panel.getByTestId('map-provider-key')).toHaveCount(0);
  });

  test('does not offer TomTom, built in or with your own key', async ({ page }) => {
    await openMapSettings(page);
    await page.getByTestId('select-satellite-provider').click();
    await expect(page.getByTestId('select-satellite-provider-option-mapbox')).toBeVisible();
    await expect(page.getByTestId('select-satellite-provider-option-tomtom')).toHaveCount(0);
    await page.getByTestId(`select-satellite-provider-option-${ADD}`).click();
    await expect(page.getByTestId('map-provider-preset-esri')).toBeVisible();
    await expect(page.getByTestId('map-provider-preset-tomtom')).toHaveCount(0);
  });

  test('adds a known service with your own key, tests it, and draws its tiles once saved', async ({ page }) => {
    await openMapSettings(page);
    await addProvider(page, 'esri');

    const panel = page.locator('[data-testid^="map-provider-panel-custom-"]');
    await expect(panel.getByTestId('map-provider-panel-kind')).toHaveText('Esri, with your own key');
    await expect(panel.getByTestId('map-provider-cache-policy')).toContainText("until each tile's response says it expires");
    await expect(page.getByTestId('select-satellite-provider')).toContainText('Esri World Imagery (your key)');
    await expect(panel.getByTestId('map-provider-preset-endpoint')).toContainText('ibasemaps-api.arcgis.com');
    await expect(panel.getByTestId('map-provider-url')).toHaveCount(0);
    await expect(panel.getByTestId('map-provider-test')).toBeDisabled();
    await panel.getByTestId('map-provider-key').fill('<your_api_key_here>');
    await expect(panel.getByTestId('map-provider-key')).toHaveAttribute('type', 'password');
    await panel.getByTestId('map-provider-test').click();
    await expect(panel.getByTestId('map-provider-test-result')).toHaveAttribute('data-code', 'ok');

    await page.getByTestId('settings-save-button').click();
    await expect(page.getByTestId('settings-dialog')).toBeHidden();
    await expect.poll(() => satelliteTileUrl(page), { timeout: 5000 }).toMatch(/custom-[0-9a-f]{8}\/\{z\}\/\{y\}\/\{x\}\?r=[0-9a-f]{8}$/);
    await expect(page.getByTestId('map-attribution-text')).toContainText('Esri');
  });

  test('adds a custom endpoint, tests it, and draws its tiles once saved', async ({ page }) => {
    await openMapSettings(page);
    await addProvider(page, 'custom');
    const panel = page.locator('[data-testid^="map-provider-panel-custom-"]');
    await expect(panel.getByTestId('map-provider-next-step')).toContainText('Give the provider a name.');

    await panel.getByTestId('map-provider-name').fill('Agency orthophotos');
    await panel.getByTestId('map-provider-url').fill(TILE_URL);
    // The URL has a place for a key and none is given yet: Test says why it is off.
    await expect(panel.getByTestId('map-provider-test')).toBeDisabled();
    await expect(panel.getByTestId('map-provider-test')).toHaveAttribute('title', /API key/);
    await panel.getByTestId('map-provider-key').fill('<your_api_key_here>');
    await panel.getByTestId('map-provider-attribution').fill('© Agency');

    await panel.getByTestId('map-provider-test').click();
    await expect(panel.getByTestId('map-provider-test-result')).toHaveAttribute('data-code', 'ok');
    await expect(panel.getByTestId('map-provider-test-preview')).toBeVisible();
    await expect(panel.getByTestId('map-provider-panel-kind')).toHaveText('Custom endpoint at tiles.example.com');
    await expect(page.getByTestId('select-satellite-provider')).not.toContainText('your_api_key_here');

    await page.getByTestId('settings-save-button').click();
    await expect(page.getByTestId('settings-dialog')).toBeHidden();

    // The map now asks for the new provider's tiles under its own id, with a
    // revision so an edit gives MapLibre a new URL; its credit replaces Esri's.
    await expect.poll(() => satelliteTileUrl(page), { timeout: 5000 }).toMatch(/custom-[0-9a-f]{8}\/\{z\}\/\{y\}\/\{x\}\?r=[0-9a-f]{8}$/);
    await expect(page.getByTestId('map-attribution-text')).toHaveText('© Agency');
    await expect(page.getByTestId('map-attribution-logo')).toBeHidden();
  });

  test('switches to Mapbox from the dropdown, with its logo on the map', async ({ page }) => {
    await openMapSettings(page);
    await addProvider(page, 'custom');
    await page.getByTestId('map-provider-name').fill('Agency orthophotos');
    await page.getByTestId('map-provider-url').fill('https://tiles.example.com/{z}/{x}/{y}.jpg');
    await page.getByTestId('settings-save-button').click();
    await expect.poll(() => satelliteTileUrl(page), { timeout: 5000 }).toContain('custom-');

    await openMapSettings(page);
    await expect(page.getByTestId('select-satellite-provider').getByTestId('provider-icon-custom')).toBeVisible();
    await selectDropdownOption(page, 'select-satellite-provider', 'mapbox');
    await page.getByTestId('settings-save-button').click();
    await expect.poll(() => satelliteTileUrl(page), { timeout: 5000 }).toContain('mapbox/{z}/{y}/{x}');
    await expect(page.getByTestId('map-attribution-logo')).toBeVisible();
  });

  test("keeps a preset's cache within its terms, and can turn it off", async ({ page }) => {
    await openMapSettings(page);
    await addProvider(page, 'mapbox');
    const panel = page.locator('[data-testid^="map-provider-panel-custom-"]');
    const days = panel.getByTestId('map-provider-cache-days');
    await expect(days).toHaveValue('30');
    await days.fill('90');
    await days.press('Enter');
    await expect(days).toHaveValue('30');
    await days.fill('7');
    await days.press('Enter');
    await expect(days).toHaveValue('7');

    await panel.getByTestId('map-provider-cache-enabled').click();
    await expect(panel.getByTestId('map-provider-cache-disabled')).toBeVisible();
    await expect(days).toHaveCount(0);
  });

  test('removing the provider in use falls back to Esri, and Cancel keeps nothing', async ({ page }) => {
    await openMapSettings(page);
    await addProvider(page, 'esri');
    await expect(page.locator('[data-testid^="map-provider-panel-custom-"]')).toContainText('Esri, with your own key');

    await page.getByTestId('map-provider-remove').click();
    await expect(page.getByTestId('map-provider-panel-esri')).toBeVisible();
    await expect(page.getByTestId('select-satellite-provider')).not.toContainText('your key');

    // Nothing was saved: the draft goes with the dialog.
    await page.getByTestId('settings-cancel-button').click();
    const discard = page.getByTestId('dialog-discard-confirm');
    if (await discard.isVisible().catch(() => false)) await discard.click();
    await expect.poll(() => satelliteTileUrl(page), { timeout: 5000 }).toContain('esri/');
  });
});
