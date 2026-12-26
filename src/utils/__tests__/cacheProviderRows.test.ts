import { describe, expect, it } from 'vitest';
import { cacheProviderRows } from '../cacheProviderRows';
import { blankCustomProvider } from '../mapProviders';
import type { TileProviderInfo } from '../../types/tile';

const builtins = [
  { name: 'mapbox', display_label: 'Mapbox Satellite' },
  { name: 'tomtom', display_label: 'TomTom Satellite' },
] as TileProviderInfo[];

describe('cacheProviderRows', () => {
  it("names each provider as the dropdown does, folding a custom provider's endpoints into one row", () => {
    const custom = [
      { ...blankCustomProvider('custom-0a1b2c3d'), name: 'TomTom Satellite (your key)' },
      { ...blankCustomProvider('custom-4e5f6a7b'), name: '  ' },
    ];
    const rows = cacheProviderRows(
      {
        mapbox: { tiles: 28n, bytes: 1000n, newest_fetched_at: 0, newest_lifetime_secs: null },
        'custom-0a1b2c3d@00000001': { tiles: 2n, bytes: 20n, newest_fetched_at: 0, newest_lifetime_secs: null },
        tomtom: { tiles: 12n, bytes: 300n, newest_fetched_at: 0, newest_lifetime_secs: null },
        'custom-0a1b2c3d@00000002': { tiles: 3n, bytes: 30n, newest_fetched_at: 0, newest_lifetime_secs: null },
        'custom-4e5f6a7b@00000001': { tiles: 1n, bytes: 5n, newest_fetched_at: 0, newest_lifetime_secs: null },
        'custom-99999999@00000001': { tiles: 4n, bytes: 40n, newest_fetched_at: 0, newest_lifetime_secs: null },
      },
      builtins,
      custom,
      'Unnamed provider',
    );
    expect(rows).toEqual([
      { id: 'mapbox', label: 'Mapbox Satellite', tiles: 28, bytes: 1000 },
      { id: 'custom-0a1b2c3d', label: 'TomTom Satellite (your key)', tiles: 5, bytes: 50 },
      { id: 'tomtom', label: 'TomTom Satellite', tiles: 12, bytes: 300 },
      { id: 'custom-4e5f6a7b', label: 'Unnamed provider', tiles: 1, bytes: 5 },
      // No longer configured: nothing to name it by but its id.
      { id: 'custom-99999999', label: 'custom-99999999', tiles: 4, bytes: 40 },
    ]);
  });

  it('keeps the ids while the built-ins are still loading', () => {
    expect(cacheProviderRows({ mapbox: { tiles: 1n, bytes: 1n, newest_fetched_at: 0, newest_lifetime_secs: null } }, null, [], 'Unnamed provider')).toEqual([
      { id: 'mapbox', label: 'mapbox', tiles: 1, bytes: 1 },
    ]);
  });
});
