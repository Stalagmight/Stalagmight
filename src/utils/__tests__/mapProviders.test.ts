/**
 * The frontend's copy of the custom-provider rules. The backend is
 * authoritative (`map_providers.rs`); these pin the mirror, so the Settings
 * form says what is wrong with the same words the backend would refuse it for.
 */
import { describe, expect, it } from 'vitest';
import {
  blankCustomProvider,
  credentialRevision,
  customProviderProblem,
  hasInlineCredential,
  isHttpUrl,
  newCustomProviderId,
  presetProvider,
  providerCacheDays,
  providerCacheLimit,
  providerHost,
  sendsKeyInClear,
  tileRevision,
  uniqueProviderName,
} from '../mapProviders';
import { resolveSatelliteImagery } from '../../hooks/useSatelliteImagery';
import type { CustomTileProviderConfig, ImageryPresetInfo, TileProviderInfo } from '../../types/tile';
import { esriPresetEntry } from '../../test/esriPresetEntry';

function entry(patch: Partial<CustomTileProviderConfig> = {}): CustomTileProviderConfig {
  return {
    ...blankCustomProvider('custom-0a1b2c3d'),
    name: 'Agency orthophotos',
    url_template: 'https://tiles.example.com/{z}/{x}/{y}.jpg',
    ...patch,
  };
}

const MAPBOX_INFO: TileProviderInfo = {
  name: 'mapbox',
  display_label: 'Mapbox Satellite',
  attribution: '© Mapbox © OpenStreetMap Improve this map © Maxar',
  attribution_links: [],
  attribution_logo: 'mapbox',
  attribution_notice: null,
  attribution_url: null,
  tile_size: 512,
  min_zoom: 0,
  max_zoom: 22,
  content_type_hint: 'image/jpeg',
  custom: false,
  available: true,
  problem: null,
  service: 'mapbox',
  cache_enabled: true,
  cache_header_bound: false,
  cache_limit_days: 30,
};

function preset(id: string, days: number, headerBound: boolean): ImageryPresetInfo {
  const template = { ...esriPresetEntry(''), preset: id, api_key: '' };
  return {
    id,
    name: id,
    endpoint: 'https://ibasemaps-api.arcgis.com',
    cache_header_bound: headerBound,
    cache_limit_days: days,
    terms_url: 'https://example.com/terms',
    key_url: 'https://example.com/key',
    template,
  };
}

describe('customProviderProblem', () => {
  it('accepts a complete entry', () => {
    expect(customProviderProblem(entry())).toBeNull();
    expect(customProviderProblem(entry({ url_template: 'http://tms.example.com/{z}/{x}/{-y}.png' }))).toBeNull();
  });

  it('names the first thing missing', () => {
    expect(customProviderProblem(entry({ name: '  ' }))).toBe('missing_name');
    expect(customProviderProblem(entry({ url_template: '' }))).toBe('missing_url');
    expect(customProviderProblem(entry({ url_template: 'file:///tiles/{z}/{x}/{y}' }))).toBe('bad_scheme');
    expect(customProviderProblem(entry({ url_template: 'https:///{z}/{x}/{y}' }))).toBe('bad_scheme');
    expect(customProviderProblem(entry({ url_template: 'https://tiles.example.com/{z}/{x}.jpg' }))).toBe(
      'missing_placeholders',
    );
  });

  it('wants a key only when the URL has a place for one', () => {
    const keyed = 'https://tiles.example.com/{z}/{x}/{y}.jpg?key={api_key}';
    expect(customProviderProblem(entry({ url_template: keyed }))).toBe('missing_key');
    expect(customProviderProblem(entry({ url_template: keyed, api_key: '<your_api_key_here>' }))).toBeNull();
  });
});

describe('helpers', () => {
  it('names a provider apart from the ones already in the dropdown', () => {
    expect(uniqueProviderName('TomTom Satellite (your key)', ['TomTom Satellite'])).toBe('TomTom Satellite (your key)');
    expect(uniqueProviderName('TomTom Satellite (your key)', ['tomtom satellite (YOUR KEY) '])).toBe(
      'TomTom Satellite (your key) 2',
    );
    expect(
      uniqueProviderName('Esri World Imagery (your key)', ['Esri World Imagery (your key)', 'Esri World Imagery (your key) 2']),
    ).toBe('Esri World Imagery (your key) 3');
  });

  it('shows the host, never the path or query (where keys live)', () => {
    expect(providerHost('https://tiles.example.com/{z}/{x}/{y}?key={api_key}')).toBe('tiles.example.com');
    expect(providerHost('not a url')).toBe('');
    expect(isHttpUrl('https://a.example')).toBe(true);
    expect(isHttpUrl('ftp://a.example')).toBe(false);
  });

  it('mints ids the backend accepts, and never a taken one', () => {
    const id = newCustomProviderId([]);
    expect(id).toMatch(/^custom-[0-9a-f]{8}$/);
    expect(newCustomProviderId([{ id }])).not.toBe(id);
  });

  it('changes the revision when the tiles change, not when the credit does', () => {
    const base = tileRevision(entry());
    expect(tileRevision(entry({ attribution: '© Someone else' }))).toBe(base);
    expect(tileRevision(entry({ name: 'Renamed' }))).toBe(base);
    expect(tileRevision(entry({ url_template: 'https://other.example.com/{z}/{x}/{y}.jpg' }))).not.toBe(base);
    expect(tileRevision(entry({ max_zoom: 18 }))).not.toBe(base);
  });

  it('keeps the key out of the tile URL, and still rebuilds the source on a key change', () => {
    const keyed = (api_key: string) =>
      entry({ url_template: 'https://tiles.example.com/{z}/{x}/{y}?k={api_key}', api_key });
    expect(tileRevision(keyed('<your_api_key_here>'))).toBe(tileRevision(keyed('<your_token_here>')));
    const a = resolveSatelliteImagery('custom-0a1b2c3d', [{ ...keyed('<your_api_key_here>'), id: 'custom-0a1b2c3d' }], []);
    const b = resolveSatelliteImagery('custom-0a1b2c3d', [{ ...keyed('<your_token_here>'), id: 'custom-0a1b2c3d' }], []);
    expect(a.tileConfig?.tiles).toEqual(b.tileConfig?.tiles);
    expect(JSON.stringify(a.tileConfig?.tiles)).not.toContain('your_api_key_here');
    expect(a.tileConfig?.credentialKey).not.toBe(b.tileConfig?.credentialKey);
    expect(credentialRevision(keyed(' <your_api_key_here> '))).toBe(credentialRevision(keyed('<your_api_key_here>')));
  });

  it('spots a credential typed into the URL the way the backend does', () => {
    expect(hasInlineCredential('https://t.example.com/{z}/{x}/{y}?Key=<your_api_key_here>&fmt=jpg')).toBe(true);
    expect(hasInlineCredential('https://user:[example_password]@t.example.com/{z}/{x}/{y}')).toBe(true);
    expect(hasInlineCredential('https://t.example.com/{z}/{x}/{y}?access_token={api_key}')).toBe(false);
    expect(hasInlineCredential('https://t.example.com/{z}/{x}/{y}?key=1')).toBe(false);
    expect(hasInlineCredential('https://t.example.com/{z}/{x}/{y}?style=dark')).toBe(false);
  });

  it('flags a key sent over http only when there is one to send', () => {
    const http = 'http://t.example.com/{z}/{x}/{y}?k={api_key}';
    expect(sendsKeyInClear(entry({ url_template: http, api_key: '<your_api_key_here>' }))).toBe(true);
    expect(sendsKeyInClear(entry({ url_template: http, api_key: '' }))).toBe(false);
    expect(sendsKeyInClear(entry({ url_template: http.replace('http:', 'https:'), api_key: '<your_api_key_here>' }))).toBe(false);
  });

  it('needs a key for a preset even when its URL has no placeholder', () => {
    const tomtom = entry({ preset: 'tomtom', url_template: 'https://api.tomtom.com/maps/{z}/{x}/{y}?apiVersion=2' });
    expect(customProviderProblem(tomtom)).toBe('missing_key');
    expect(customProviderProblem({ ...tomtom, api_key: '<your_api_key_here>' })).toBeNull();
  });

  it("starts a preset entry from the service's template with the minted id", () => {
    const added = presetProvider(preset('esri', 365, true), 'custom-0a1b2c3d');
    expect(added.id).toBe('custom-0a1b2c3d');
    expect(added.preset).toBe('esri');
    expect(added.api_key).toBe('');
    expect(customProviderProblem(added)).toBe('missing_key');
  });
});

describe('provider cache retention', () => {
  const presets = [preset('mapbox', 30, false), preset('tomtom', 365, true)];

  it("takes a preset's limit, and the global days for a custom endpoint", () => {
    const mapbox = entry({ preset: 'mapbox' });
    const limit = providerCacheLimit(mapbox, presets)!;
    expect(limit).toEqual({ days: 30, headerBound: false });
    expect(providerCacheDays(mapbox, limit, 7)).toBe(30);
    expect(providerCacheDays({ ...mapbox, cache_ttl_days: 5 }, limit, 7)).toBe(5);
    expect(providerCacheDays({ ...mapbox, cache_ttl_days: 90 }, limit, 7)).toBe(30);

    const endpoint = entry();
    const open = providerCacheLimit(endpoint, presets)!;
    expect(open).toEqual({ days: 365, headerBound: false });
    expect(providerCacheDays(endpoint, open, 7)).toBe(7);
    expect(providerCacheLimit(entry({ preset: 'tomtom' }), presets)?.headerBound).toBe(true);
    // Unknown until the presets load, so no days are offered on a guess.
    expect(providerCacheLimit(mapbox, null)).toBeNull();
    expect(providerCacheLimit(endpoint, null)).toEqual({ days: 365, headerBound: false });
  });
});

describe('resolveSatelliteImagery', () => {
  it('terminates on an answer that lists no provider at all', () => {
    expect(resolveSatelliteImagery('mapbox', [], []).tileConfig).not.toBeNull();
    expect(resolveSatelliteImagery('gone', [], []).providerId).toBe('mapbox');
  });

  it('draws Mapbox from the compiled-in defaults before the backend answers', () => {
    const imagery = resolveSatelliteImagery('mapbox', [], null);
    expect(imagery.available).toBe(true);
    expect(imagery.tileConfig?.tileSize).toBe(512);
  });

  it('draws nothing, and says why, when this build has no Mapbox token', () => {
    const imagery = resolveSatelliteImagery('mapbox', [], [{ ...MAPBOX_INFO, available: false, problem: 'no_token' }]);
    expect(imagery.available).toBe(false);
    expect(imagery.problem).toBe('no_token');
    expect(imagery.tileConfig).toBeNull();
  });

  it('resolves a custom provider from the config, with a revisioned URL', () => {
    const custom = entry({ tile_size: 256, min_zoom: 3, max_zoom: 19 });
    const imagery = resolveSatelliteImagery(custom.id, [custom], [MAPBOX_INFO]);
    expect(imagery.label).toBe('Agency orthophotos');
    expect(imagery.tileConfig?.tiles[0]).toContain(`${custom.id}/{z}/{y}/{x}?r=${tileRevision(custom)}`);
    expect(imagery.tileConfig).toMatchObject({ tileSize: 256, minZoom: 3, maxZoom: 19 });
  });

  it('draws nothing for an incomplete custom provider', () => {
    const custom = entry({ url_template: 'https://tiles.example.com/{z}/{x}/{y}?k={api_key}' });
    const imagery = resolveSatelliteImagery(custom.id, [custom], [MAPBOX_INFO]);
    expect(imagery.problem).toBe('missing_key');
    expect(imagery.tileConfig).toBeNull();
  });

  it('falls back to the default for a built-in name that no longer exists', () => {
    expect(resolveSatelliteImagery('esri', [], [MAPBOX_INFO]).providerId).toBe('mapbox');
  });
});
