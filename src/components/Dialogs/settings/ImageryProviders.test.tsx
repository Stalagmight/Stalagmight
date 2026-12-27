/**
 * Settings > Map > Imagery provider: the dropdown (with "Add provider..."),
 * the selected provider's panel, the preset picker, and each provider's own
 * cache settings. Driven through a stateful harness, so every edit lands in
 * the draft and renders back, as in the Settings dialog.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

vi.mock('../../../utils/ipc', () => ({
  invokeIpc: vi.fn(),
  getErrorMessage: (e: unknown) => String(e),
}));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn(() => Promise.resolve()) }));

import '../../../i18n';
import { invokeIpc } from '../../../utils/ipc';
import { openUrl } from '@tauri-apps/plugin-opener';
import { ImageryProviders, ADD_PROVIDER_OPTION } from './ImageryProviders';
import { heldBy } from './ProviderCache';
import { resetImageryPresets } from '../../../hooks/useImageryPresets';
import { defaultConfig, type Config } from '../../../types/config';
import { blankCustomProvider } from '../../../utils/mapProviders';
import { esriPresetEntry } from '../../../test/esriPresetEntry';
import type { CustomTileProviderConfig, ImageryPresetInfo, TileProviderInfo } from '../../../types/tile';
import type { CacheStats, ProviderStats } from '../../../types/cache';

function builtin(name: string, label: string, patch: Partial<TileProviderInfo> = {}): TileProviderInfo {
  return {
    name,
    display_label: label,
    attribution: `(c) ${label}`,
    attribution_links: [],
    attribution_logo: null,
    attribution_notice: null,
    attribution_url: null,
    tile_size: 256,
    min_zoom: 0,
    max_zoom: 19,
    content_type_hint: 'image/jpeg',
    custom: false,
    available: true,
    problem: null,
    service: name,
    cache_enabled: true,
    cache_header_bound: false,
    cache_limit_days: 30,
    ...patch,
  };
}

const ESRI = builtin('esri', 'Esri World Imagery', { cache_header_bound: true, cache_limit_days: 365 });
const MAPBOX = builtin('mapbox', 'Mapbox Satellite');
const TOMTOM_NO_KEY = builtin('tomtom', 'TomTom Satellite', {
  available: false,
  problem: 'no_token',
  cache_header_bound: true,
  cache_limit_days: 365,
});

function preset(id: string, name: string, days: number, headerBound: boolean): ImageryPresetInfo {
  return {
    id,
    name,
    endpoint: `https://api.${id}.example.invalid`,
    cache_header_bound: headerBound,
    cache_limit_days: days,
    terms_url: `https://${id}.example.invalid/terms`,
    key_url: `https://${id}.example.invalid/keys`,
    template: {
      ...esriPresetEntry(''),
      preset: id,
      name: `${name} Satellite`,
      api_key: '',
      url_template: `https://api.${id}.example.invalid/{z}/{x}/{y}`,
    },
  };
}

const PRESETS = [preset('tomtom', 'TomTom', 365, true), preset('esri', 'Esri', 365, true), preset('mapbox', 'Mapbox', 30, false)];

let stats: CacheStats;

/** One namespace's stats; `lifetime` is its recent tiles' longest, in seconds. */
function held(tiles: bigint, bytes: bigint, lifetime: number | null = null, fetchedAt = 0): ProviderStats {
  return { tiles, bytes, newest_fetched_at: fetchedAt, recent_lifetime_secs: lifetime };
}

function mockBackend() {
  vi.mocked(invokeIpc).mockImplementation(async (cmd: string) => {
    if (cmd === 'get_imagery_presets') return PRESETS;
    if (cmd === 'get_cache_stats') return stats;
    if (cmd === 'clear_tile_cache') return undefined;
    throw new Error(`unexpected ${cmd}`);
  });
}

let latest: Config;

function lastProvider(): CustomTileProviderConfig {
  const list = latest.map.custom_providers;
  const last = list[list.length - 1];
  if (!last) throw new Error('no provider was added');
  return last;
}

function Harness({ initial, builtins }: { initial: Config; builtins: TileProviderInfo[] | null }) {
  const [config, setConfig] = useState(initial);
  latest = config;
  return (
    <ImageryProviders
      config={config}
      onChange={(patch) => setConfig((c: Config) => ({ ...c, ...patch }) as Config)}
      changedFields={new Set()}
      builtins={builtins}
    />
  );
}

function renderProviders(map: Partial<Config['map']> = {}, builtins: TileProviderInfo[] | null = [ESRI, MAPBOX, TOMTOM_NO_KEY]) {
  const initial = { ...defaultConfig, map: { ...defaultConfig.map, ...map } } as Config;
  return render(<Harness initial={initial} builtins={builtins} />);
}

async function choose(value: string) {
  fireEvent.click(screen.getByTestId('select-satellite-provider'));
  fireEvent.click(await screen.findByTestId(`select-satellite-provider-option-${encodeURIComponent(value)}`));
}

function endpoint(patch: Partial<CustomTileProviderConfig> = {}): CustomTileProviderConfig {
  return {
    ...blankCustomProvider('custom-0a1b2c3d'),
    name: 'Orthophotos',
    url_template: 'https://tiles.example.invalid/{z}/{x}/{y}.jpg',
    ...patch,
  };
}

beforeEach(() => {
  resetImageryPresets();
  vi.mocked(invokeIpc).mockReset();
  vi.mocked(openUrl).mockClear();
  stats = { total_tiles: 0n, total_bytes: 0n, providers: {} };
  mockBackend();
  // jsdom does not implement scrollIntoView; Select calls it on open.
  Element.prototype.scrollIntoView = vi.fn();
});

describe('ImageryProviders', () => {
  it('shows the selected provider with its icon, and its settings below', async () => {
    renderProviders({ satellite_provider: 'mapbox' });
    const trigger = screen.getByTestId('select-satellite-provider');
    expect(within(trigger).getByTestId('provider-icon-mapbox')).toBeInTheDocument();
    const panel = screen.getByTestId('map-provider-panel-mapbox');
    expect(panel).toHaveTextContent('Included with Stalagmight');
    expect(await within(panel).findByTestId('map-provider-cache-policy')).toHaveTextContent('up to 30 days');
  });

  it('lists every provider with an icon, and Add provider last', async () => {
    renderProviders({ custom_providers: [endpoint()] });
    fireEvent.click(screen.getByTestId('select-satellite-provider'));
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.getAttribute('data-value'))).toEqual(['esri', 'mapbox', 'custom-0a1b2c3d', ADD_PROVIDER_OPTION]);
    expect(within(options[0]!).getByTestId('provider-icon-esri')).toBeInTheDocument();
    expect(within(options[2]!).getByTestId('provider-icon-custom')).toBeInTheDocument();
  });

  it('does not offer TomTom, built in or with your own key (#915)', async () => {
    renderProviders({}, [MAPBOX, { ...TOMTOM_NO_KEY, available: true, problem: null }]);
    fireEvent.click(screen.getByTestId('select-satellite-provider'));
    await screen.findByTestId('select-satellite-provider-option-mapbox');
    expect(screen.queryByTestId('select-satellite-provider-option-tomtom')).toBeNull();
    fireEvent.click(screen.getByTestId(`select-satellite-provider-option-${ADD_PROVIDER_OPTION}`));
    // The presets have loaded, so TomTom's absence is not just an empty list.
    expect(await screen.findByTestId('map-provider-preset-esri')).toBeInTheDocument();
    expect(screen.queryByTestId('map-provider-preset-tomtom')).toBeNull();
  });

  it('keeps showing TomTom where a config already uses it, without offering a key for it', async () => {
    renderProviders({ satellite_provider: 'tomtom' });
    expect(screen.getByTestId('select-satellite-provider')).toHaveTextContent('TomTom Satellite (unavailable)');
    const panel = screen.getByTestId('map-provider-panel-tomtom');
    // The presets, which the offer needs, have loaded once the service is named.
    await waitFor(() => expect(within(panel).getByTestId('map-provider-unavailable')).toHaveTextContent('no TomTom key'));
    expect(within(panel).queryByTestId('map-provider-add-own-key')).toBeNull();
  });

  it('marks an incomplete entry in the list, and in its panel rather than the trigger', async () => {
    renderProviders({ custom_providers: [endpoint({ url_template: '' })], satellite_provider: 'custom-0a1b2c3d' });
    const trigger = screen.getByTestId('select-satellite-provider');
    expect(trigger).toHaveTextContent('Orthophotos');
    expect(trigger).not.toHaveTextContent('incomplete');
    expect(screen.getByTestId('map-provider-panel-custom-0a1b2c3d')).toHaveTextContent('Incomplete');
    fireEvent.click(trigger);
    expect(await screen.findByTestId('select-satellite-provider-option-custom-0a1b2c3d')).toHaveTextContent(
      'Orthophotos (incomplete)',
    );
  });

  it('offers to add an unavailable built-in with your own key', async () => {
    renderProviders({ satellite_provider: 'mapbox' }, [{ ...MAPBOX, available: false, problem: 'no_token' }]);
    const panel = screen.getByTestId('map-provider-panel-mapbox');
    // The service's own name arrives with the presets.
    await waitFor(() => expect(within(panel).getByTestId('map-provider-unavailable')).toHaveTextContent('no Mapbox key'));
    fireEvent.click(await within(panel).findByTestId('map-provider-add-own-key'));
    const added = lastProvider();
    expect(added.preset).toBe('mapbox');
    // Not "Mapbox Satellite", which the built-in above it in the dropdown is called.
    expect(added.name).toBe('Mapbox Satellite (your key)');
    expect(added.id).toMatch(/^custom-[0-9a-f]{8}$/);
    expect(latest.map.satellite_provider).toBe(added.id);
    expect(screen.getByTestId(`map-provider-panel-${added.id}`)).toHaveTextContent('Mapbox, with your own key');
  });

  it('adds a preset from the picker: only its name and key are editable', async () => {
    renderProviders();
    await choose(ADD_PROVIDER_OPTION);
    const dialog = await screen.findByTestId('map-provider-add-dialog');
    expect(within(dialog).getAllByRole('button').map((b) => b.getAttribute('data-testid'))).toEqual(
      expect.arrayContaining(['map-provider-preset-esri', 'map-provider-preset-mapbox', 'map-provider-preset-custom']),
    );
    fireEvent.click(within(dialog).getByTestId('map-provider-preset-esri'));
    expect(screen.queryByTestId('map-provider-add-dialog')).toBeNull();
    expect(screen.queryByTestId('map-provider-url')).toBeNull();
    expect(screen.getByTestId('map-provider-preset-endpoint')).toHaveTextContent('api.esri.example.invalid');
    expect(screen.getByTestId('map-provider-next-step')).toHaveTextContent('Enter the API key.');
    expect(screen.getByTestId('map-provider-test')).toBeDisabled();
    fireEvent.change(screen.getByTestId('map-provider-key'), { target: { value: '<your_api_key_here>' } });
    expect(screen.getByTestId('map-provider-test')).toBeEnabled();
    expect(lastProvider().api_key).toBe('<your_api_key_here>');
    fireEvent.click(screen.getByTestId('map-provider-key-link'));
    expect(openUrl).toHaveBeenCalledWith('https://esri.example.invalid/keys');
  });

  it('names a second entry for the same service apart from the first', async () => {
    renderProviders();
    for (let i = 0; i < 2; i++) {
      await choose(ADD_PROVIDER_OPTION);
      fireEvent.click(await screen.findByTestId('map-provider-preset-esri'));
    }
    expect(latest.map.custom_providers.map((p) => p.name)).toEqual([
      'Esri Satellite (your key)',
      'Esri Satellite (your key) 2',
    ]);
  });

  it('adds a custom endpoint with the full form', async () => {
    renderProviders();
    await choose(ADD_PROVIDER_OPTION);
    fireEvent.click(await screen.findByTestId('map-provider-preset-custom'));
    expect(screen.getByTestId('map-provider-url')).toBeInTheDocument();
    expect(lastProvider().preset ?? null).toBeNull();
    fireEvent.change(screen.getByTestId('map-provider-url'), { target: { value: 'https://t.example.invalid/{z}/{x}' } });
    // The first thing missing is the name, which has not been typed yet.
    expect(screen.getByTestId('map-provider-next-step')).toHaveTextContent('Give the provider a name.');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(screen.getByTestId('map-provider-name'), { target: { value: 'Orthophotos' } });
    expect(screen.getByRole('alert')).toHaveTextContent('{z}, {x} and {y}');
    expect(screen.queryByTestId('map-provider-next-step')).toBeNull();
  });

  it('keeps a typed zoom until the box is left, then clamps it', async () => {
    const user = userEvent.setup();
    renderProviders({ custom_providers: [endpoint({ min_zoom: 5 })], satellite_provider: 'custom-0a1b2c3d' });
    const max = screen.getByTestId('map-provider-max-zoom');
    await user.clear(max);
    await user.type(max, '18');
    expect(max).toHaveValue(18);
    await user.tab();
    const min = screen.getByTestId('map-provider-min-zoom');
    await user.clear(min);
    await user.type(min, '30');
    await user.tab();
    expect(min).toHaveValue(18);
    expect(latest.map.custom_providers[0]).toEqual(expect.objectContaining({ min_zoom: 18, max_zoom: 18 }));
  });

  it('warns about a key typed into the URL and about http, without blocking Test', () => {
    renderProviders({
      custom_providers: [endpoint({ url_template: 'https://tiles.example.invalid/{z}/{x}/{y}.jpg?token=<your_token_here>' })],
      satellite_provider: 'custom-0a1b2c3d',
    });
    expect(screen.getAllByTestId('map-provider-url-warning').map((w) => w.textContent)).toEqual([
      expect.stringContaining('Move it to the API key field'),
    ]);
    fireEvent.change(screen.getByTestId('map-provider-url'), {
      target: { value: 'http://tiles.example.invalid/{z}/{x}/{y}.jpg?token={api_key}' },
    });
    fireEvent.change(screen.getByTestId('map-provider-key'), { target: { value: '<your_token_here>' } });
    expect(screen.getAllByTestId('map-provider-url-warning').map((w) => w.textContent)).toEqual([
      expect.stringContaining('sent unencrypted'),
    ]);
    expect(screen.getByTestId('map-provider-test')).toBeEnabled();
  });

  it('says where it tested, and drops a result the entry has moved past', async () => {
    renderProviders({ custom_providers: [endpoint()], satellite_provider: 'custom-0a1b2c3d' });
    vi.mocked(invokeIpc).mockImplementation(async (cmd: string) => {
      if (cmd === 'test_tile_provider') return { ok: false, code: 'denied', status: 401, z: 15, x: 1, y: 2, image: null, content_type: null };
      if (cmd === 'get_imagery_presets') return PRESETS;
      return stats;
    });
    fireEvent.click(screen.getByTestId('map-provider-test'));
    expect(await screen.findByTestId('map-provider-test-result')).toHaveTextContent(
      `Tested one tile at zoom 15, over ${defaultConfig.map.satellite_gps_origin.latitude.toFixed(4)}`,
    );
    // Caching is not part of what the Test fetched: the result stands.
    fireEvent.click(screen.getByTestId('map-provider-cache-enabled'));
    expect(latest.map.custom_providers[0]!.cache_enabled).toBe(false);
    expect(screen.getByTestId('map-provider-test-result')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('map-provider-name'), { target: { value: 'Renamed' } });
    expect(screen.queryByTestId('map-provider-test-result')).toBeNull();
  });

  it('does not make a preview for a Test that answers after the panel went', async () => {
    let answer: (value: unknown) => void = () => {};
    const createObjectURL = vi.fn(() => 'blob:preview');
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    const { unmount } = renderProviders({ custom_providers: [endpoint()], satellite_provider: 'custom-0a1b2c3d' });
    vi.mocked(invokeIpc).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(screen.getByTestId('map-provider-test'));
    unmount();
    await act(async () => {
      answer({ ok: true, code: 'ok', status: 200, z: 15, x: 1, y: 2, image: [1, 2, 3], content_type: 'image/png' });
    });
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it("lets a preset's cache be lowered but not raised past its terms", async () => {
    const user = userEvent.setup();
    const mapbox = { ...PRESETS[2]!.template, id: 'custom-0a1b2c3d', api_key: '<your_api_key_here>' };
    renderProviders({ custom_providers: [mapbox], satellite_provider: mapbox.id });
    // Not offered until the preset's limit is known.
    expect(screen.queryByTestId('map-provider-cache-days')).toBeNull();
    const days = await screen.findByTestId('map-provider-cache-days');
    expect(days).toHaveValue(30);
    await user.clear(days);
    await user.type(days, '90');
    await user.tab();
    expect(days).toHaveValue(30);
    expect(latest.map.custom_providers[0]!.cache_ttl_days ?? null).toBeNull();
    await user.clear(days);
    await user.type(days, '7');
    await user.tab();
    expect(latest.map.custom_providers[0]!.cache_ttl_days).toBe(7);
  });

  it("says how long a header-bound provider lets each tile stay right now", async () => {
    const esri = { ...PRESETS[1]!.template, id: 'custom-0a1b2c3d', api_key: '<your_api_key_here>' };
    stats = { total_tiles: 91n, total_bytes: 9n, providers: { 'custom-0a1b2c3d@1234abcd': held(91n, 9n, 86_400, 10) } };
    renderProviders({ custom_providers: [esri], satellite_provider: esri.id });
    expect(await screen.findByTestId('map-provider-cache-lifetime')).toHaveTextContent(
      'Right now Esri lets each tile stay up to 1 day.',
    );
  });

  it('says the limit decides when it is shorter than the provider allows', async () => {
    const tomtom = { ...PRESETS[0]!.template, id: 'custom-0a1b2c3d', api_key: '<your_api_key_here>', cache_ttl_days: 7 };
    stats = { total_tiles: 6n, total_bytes: 6n, providers: { 'custom-0a1b2c3d@1234abcd': held(6n, 6n, 7_776_000, 10) } };
    renderProviders({ custom_providers: [tomtom], satellite_provider: tomtom.id });
    expect(await screen.findByTestId('map-provider-cache-lifetime')).toHaveTextContent(
      'Right now TomTom lets each tile stay up to 90 days. Your limit below is shorter, so tiles stay at most 7 days.',
    );
  });

  it("says a built-in header-bound provider's tile lifetime, and none for one that is not header-bound", async () => {
    stats = { total_tiles: 2n, total_bytes: 2n, providers: { tomtom: held(1n, 1n, 7_776_000, 10), mapbox: held(1n, 1n, 3_600, 10) } };
    renderProviders({ satellite_provider: 'tomtom' });
    expect(await screen.findByTestId('map-provider-cache-lifetime')).toHaveTextContent(
      'Right now TomTom lets each tile stay up to 90 days.',
    );
    await choose('mapbox');
    expect(await screen.findByTestId('map-provider-cache-held')).toHaveTextContent('Holds 1 tile');
    expect(screen.queryByTestId('map-provider-cache-lifetime')).toBeNull();
  });

  it("turns a provider's caching off, and says its tiles go on Save", async () => {
    stats = { total_tiles: 3n, total_bytes: 3072n, providers: { 'custom-0a1b2c3d@1234abcd': held(3n, 3072n), mapbox: held(9n, 1n) } };
    renderProviders({ custom_providers: [endpoint()], satellite_provider: 'custom-0a1b2c3d' });
    expect(await screen.findByTestId('map-provider-cache-held')).toHaveTextContent('Holds 3 tiles (3.0 KB).');
    fireEvent.click(screen.getByTestId('map-provider-cache-enabled'));
    expect(latest.map.custom_providers[0]!.cache_enabled).toBe(false);
    expect(screen.getByTestId('map-provider-cache-disabled')).toBeInTheDocument();
    expect(screen.queryByTestId('map-provider-cache-days')).toBeNull();
    expect(screen.getByTestId('map-provider-cache')).toHaveTextContent('deleted when you click Save');
  });

  it("clears one provider's tiles, logging a custom one only as custom", async () => {
    stats = { total_tiles: 2n, total_bytes: 2048n, providers: { 'custom-0a1b2c3d@1234abcd': held(2n, 2048n) } };
    renderProviders({ custom_providers: [endpoint()], satellite_provider: 'custom-0a1b2c3d' });
    const clear = await screen.findByTestId('map-provider-cache-clear');
    await waitFor(() => expect(clear).toBeEnabled());
    fireEvent.click(clear);
    await waitFor(() =>
      expect(invokeIpc).toHaveBeenCalledWith(
        'clear_tile_cache',
        { provider: 'custom-0a1b2c3d' },
        expect.objectContaining({ fields: { provider: 'custom' } }),
      ),
    );
  });

  it('removes a provider and falls back to the default', async () => {
    renderProviders({ custom_providers: [endpoint()], satellite_provider: 'custom-0a1b2c3d' });
    fireEvent.click(screen.getByTestId('map-provider-remove'));
    expect(latest.map.custom_providers).toEqual([]);
    expect(latest.map.satellite_provider).toBe('esri');
    expect(screen.getByTestId('map-provider-panel-esri')).toBeInTheDocument();
  });

  it('says the whole cache is off rather than offering per-provider days', async () => {
    const initial = {
      ...defaultConfig,
      cache: { ...defaultConfig.cache, tile_cache_enabled: false },
      map: { ...defaultConfig.map, custom_providers: [endpoint()], satellite_provider: 'custom-0a1b2c3d' },
    } as Config;
    render(<Harness initial={initial} builtins={[MAPBOX]} />);
    expect(await screen.findByTestId('map-provider-cache-off')).toBeInTheDocument();
    expect(screen.getByTestId('map-provider-cache-enabled')).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('heldBy', () => {
  it("sums a provider's namespaces and no one else's", () => {
    const providers = {
      tomtom: held(4n, 40n, 7_776_000, 50),
      'custom-a@00000001': held(1n, 10n, 3_600, 100),
      'custom-a@00000002': held(2n, 20n, 86_400, 300),
      'custom-ab@00000001': held(8n, 80n, 60, 900),
    };
    const all = { total_tiles: 15n, total_bytes: 150n, providers };
    expect(heldBy(all, 'custom-a')).toEqual({ tiles: 3, bytes: 30, lifetimeSecs: 86_400 });
    expect(heldBy(all, 'tomtom')).toEqual({ tiles: 4, bytes: 40, lifetimeSecs: 7_776_000 });
    expect(heldBy(all, 'mapbox')).toEqual({ tiles: 0, bytes: 0, lifetimeSecs: null });
  });

  it("takes the lifetime from the provider's newest tile, whichever namespace holds it", () => {
    const providers = { 'custom-a@00000002': held(1n, 1n, 86_400, 100), 'custom-a@00000003': held(1n, 1n, 600, 200) };
    expect(heldBy({ total_tiles: 2n, total_bytes: 2n, providers }, 'custom-a').lifetimeSecs).toBe(600);
  });
});
