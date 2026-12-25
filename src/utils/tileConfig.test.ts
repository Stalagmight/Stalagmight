/**
 * Unit tests for tile configuration utility.
 * Covers valid provider, unknown provider, default parameter, and returned shape.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { getTileConfig, PROVIDER_ATTRIBUTION } from './tileConfig';

/**
 * Override navigator.userAgent for a single test (restored in afterEach).
 * Uses stubGlobal rather than spyOn so it works even when the Node test
 * environment has no global `navigator` to spy on.
 */
function setUserAgent(ua: string): void {
  vi.stubGlobal('navigator', { userAgent: ua });
}

describe('getTileConfig', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns the Mapbox Satellite config', () => {
    const config = getTileConfig('mapbox');

    expect(config.tiles).toEqual(['stalagmight-tiles://mapbox/{z}/{y}/{x}']);
    // Mirrors the Rust registry (src-tauri/crates/core/src/tile_providers.rs):
    // 512 px tiles (a quarter of the requests Mapbox bills for at 256) and the
    // Static Tiles API's zoom range.
    expect(config.attribution).toBe('© Mapbox © OpenStreetMap Improve this map © Maxar');
    expect(config.tileSize).toBe(512);
    expect(config.minZoom).toBe(0);
    expect(config.maxZoom).toBe(22);
  });

  it('carries the required Mapbox credit: logo and four links', () => {
    expect(PROVIDER_ATTRIBUTION.mapbox?.logo).toBe('mapbox');
    expect(PROVIDER_ATTRIBUTION.mapbox?.links.map((l) => l.url)).toEqual([
      'https://www.mapbox.com/about/maps',
      'https://www.openstreetmap.org/copyright',
      'https://www.mapbox.com/contribute/',
      'https://www.maxar.com/',
    ]);
  });

  it('uses the bare custom scheme on non-Windows platforms', () => {
    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
    expect(getTileConfig('mapbox').tiles).toEqual(['stalagmight-tiles://mapbox/{z}/{y}/{x}']);
  });

  it('uses the http://<scheme>.localhost form on Windows (WebView2)', () => {
    setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    expect(getTileConfig('mapbox').tiles).toEqual([
      'http://stalagmight-tiles.localhost/mapbox/{z}/{y}/{x}',
    ]);
  });

  it('appends a revision so an edited custom provider gets a new tile URL', () => {
    setUserAgent('Mozilla/5.0 (X11; Linux x86_64)');
    const meta = {
      name: 'custom-0a1b2c3d',
      display_label: 'Agency',
      attribution: '© Agency',
      attribution_links: [],
      attribution_logo: null,
      attribution_notice: null,
      attribution_url: null,
      tile_size: 256,
      min_zoom: 2,
      max_zoom: 18,
      content_type_hint: 'image/jpeg',
      custom: true,
      available: true,
      problem: null,
      service: 'mapbox',
      cache_enabled: true,
      cache_header_bound: false,
      cache_limit_days: 30,
    };
    expect(getTileConfig('custom-0a1b2c3d', meta, 'deadbeef')).toEqual({
      tiles: ['stalagmight-tiles://custom-0a1b2c3d/{z}/{y}/{x}?r=deadbeef'],
      attribution: '© Agency',
      tileSize: 256,
      minZoom: 2,
      maxZoom: 18,
    });
  });

  it('throws on unknown provider name', () => {
    // Esri is no longer built in: it is a template the user adds as their own.
    expect(() => getTileConfig('esri')).toThrow('Unknown tile provider: esri');
    expect(() => getTileConfig('unknown')).toThrow('Unknown tile provider: unknown');
    expect(() => getTileConfig('openstreetmap')).toThrow('Unknown tile provider: openstreetmap');
    expect(() => getTileConfig('')).toThrow('Unknown tile provider: ');
  });

  it('defaults to mapbox when no provider is specified', () => {
    expect(getTileConfig()).toEqual(getTileConfig('mapbox'));
  });

  it('returns an object with the expected shape', () => {
    const config = getTileConfig();

    // Verify all required fields are present and have correct types
    expect(config).toHaveProperty('tiles');
    expect(config).toHaveProperty('attribution');
    expect(config).toHaveProperty('tileSize');
    expect(config).toHaveProperty('minZoom');
    expect(config).toHaveProperty('maxZoom');

    expect(Array.isArray(config.tiles)).toBe(true);
    expect(config.tiles.length).toBeGreaterThan(0);
    expect(typeof config.attribution).toBe('string');
    expect(typeof config.tileSize).toBe('number');
    expect(typeof config.minZoom).toBe('number');
    expect(typeof config.maxZoom).toBe('number');

    // Zoom range is valid
    expect(config.minZoom).toBeLessThanOrEqual(config.maxZoom);
    expect(config.minZoom).toBeGreaterThanOrEqual(0);
  });

  it('returns a new object each call (no shared mutable state)', () => {
    const config1 = getTileConfig();
    const config2 = getTileConfig();

    expect(config1).toEqual(config2);
    expect(config1).not.toBe(config2);
    expect(config1.tiles).not.toBe(config2.tiles);
  });
});
