/**
 * Shared tile configuration utility.
 *
 * Returns tile source parameters (URL template, attribution, size, zoom range)
 * for a given map tile provider. Used by MapCanvas, GlobalViewMap and the Line
 * Preview, so the three draw the same imagery the same way.
 *
 * The frontend uses the stalagmight-tiles:// custom protocol for all tile URLs.
 * This routes through the Rust backend for SQLite caching and offline support.
 * The provider's own URL template (and any key it carries) never reaches the
 * frontend: the backend resolves `<provider>` per request.
 */

import type { TileProviderInfo, AttributionLink } from '../types/tile';
import { DEFAULT_PROVIDER, ESRI_PROVIDER, MAPBOX_PROVIDER, TOMTOM_PROVIDER } from './mapProviders';

export interface TileConfig {
  /** Tile URL templates (MapLibre raster source format) */
  tiles: string[];
  /** Attribution HTML string */
  attribution: string;
  /**
   * Tile size in pixels, which is also the ground a tile covers for MapLibre.
   *
   * Mapbox Satellite is fetched at 512 (the Static Tiles API default): a 512 px
   * tile at z/x/y covers the same ground as a 256 px one at the same z/x/y, so
   * MapLibre asks for a quarter of the tiles, and Mapbox bills per request. A
   * custom provider says which it serves (256 or 512) in its definition.
   */
  tileSize: number;
  /** Minimum supported zoom level */
  minZoom: number;
  /** Maximum supported zoom level */
  maxZoom: number;
  /**
   * Changes when a custom provider's key does (`credentialRevision`). Not in
   * the tile URL; only tells the map to rebuild its imagery source.
   */
  credentialKey?: string;
}

/**
 * Build the tile URL template for MapLibre, routing through the
 * `stalagmight-tiles` custom protocol registered by the Rust backend.
 *
 * Platform note: WebView2 on Windows cannot navigate a bare custom scheme, so
 * Tauri serves registered protocols at `http://<scheme>.localhost/...` there
 * (provider moves into the path). On macOS/Linux (WRY) and Android (MapLibre
 * addProtocol, see tileProtocol.ts) the bare `stalagmight-tiles://` scheme with
 * the provider as host works directly. The Rust handler's parse_tile_uri
 * accepts both forms, and ignores the query: `revision` is only there to give
 * an edited custom provider a new URL, so MapLibre drops the tiles it holds.
 */
export function tileUrlTemplate(provider: string, revision?: string): string {
  // `navigator` exists in the WebView at runtime, but this module is also
  // imported by unit tests under a Node environment where `navigator` may be
  // undefined (Node <21 has no global `navigator`). Guard the access so
  // getTileConfig() never throws a ReferenceError outside the browser.
  const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const isWindows = userAgent.includes('Windows');
  const query = revision ? `?r=${revision}` : '';
  return isWindows
    ? `http://stalagmight-tiles.localhost/${provider}/{z}/{y}/{x}${query}`
    : `stalagmight-tiles://${provider}/{z}/{y}/{x}${query}`;
}

/** What a provider's imagery must be credited with, as the UI renders it. */
export interface ProviderAttribution {
  /** The credit as plain text. Shown wherever the imagery is drawn. */
  attribution: string;
  /** The same credit as linked parts, when the provider requires links. */
  links: AttributionLink[];
  /** A logo the provider requires on the map (`'mapbox'`), or `null`. */
  logo: string | null;
  /** Notice credited in About ("Powered by Esri"), or `null`. */
  notice: string | null;
  /** Link for the notice, or for the provider generally. */
  noticeUrl: string | null;
}

/**
 * Mapbox's required credit for Mapbox Satellite: its logo plus these four
 * links (https://docs.mapbox.com/help/dive-deeper/attribution/). Mirrors
 * `MAPBOX` in `src-tauri/crates/core/src/config/imagery_services.rs`, which is
 * authoritative; this copy renders before the IPC answers.
 */
const MAPBOX_LINKS: AttributionLink[] = [
  { label: '© Mapbox', url: 'https://www.mapbox.com/about/maps' },
  { label: '© OpenStreetMap', url: 'https://www.openstreetmap.org/copyright' },
  { label: 'Improve this map', url: 'https://www.mapbox.com/contribute/' },
  { label: '© Maxar', url: 'https://www.maxar.com/' },
];

const MAPBOX_ATTRIBUTION: ProviderAttribution = {
  attribution: MAPBOX_LINKS.map((l) => l.label).join(' '),
  links: MAPBOX_LINKS,
  logo: 'mapbox',
  notice: null,
  noticeUrl: 'https://www.mapbox.com/about/maps',
};

/**
 * TomTom Satellite's credit before its live caption arrives. Mirrors `TOMTOM`
 * in `src-tauri/crates/core/src/config/imagery_services.rs`. No logo: TomTom's
 * needs its prior written approval.
 */
const TOMTOM_ATTRIBUTION: ProviderAttribution = {
  attribution: '© TomTom, © OpenStreetMap, Satellite imagery © Vantor',
  links: [],
  logo: null,
  notice: null,
  noticeUrl: 'https://www.tomtom.com/',
};

/**
 * Esri World Imagery's credit before its live source names arrive. Mirrors
 * `ESRI` in `src-tauri/crates/core/src/config/imagery_services.rs`.
 */
const ESRI_ATTRIBUTION: ProviderAttribution = {
  attribution: 'Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community',
  links: [],
  logo: null,
  notice: 'Powered by Esri',
  noticeUrl: 'https://www.esri.com',
};

/** Compiled-in credits for the built-in providers. */
export const PROVIDER_ATTRIBUTION: Record<string, ProviderAttribution> = {
  [ESRI_PROVIDER]: ESRI_ATTRIBUTION,
  [MAPBOX_PROVIDER]: MAPBOX_ATTRIBUTION,
  [TOMTOM_PROVIDER]: TOMTOM_ATTRIBUTION,
};

/** Default hardcoded values for fallback when no metadata available */
const DEFAULT_PROVIDER_METADATA: Record<string, Omit<TileConfig, 'tiles'>> = {
  [ESRI_PROVIDER]: {
    attribution: ESRI_ATTRIBUTION.attribution,
    tileSize: 256,
    minZoom: 0,
    maxZoom: 19,
  },
  [MAPBOX_PROVIDER]: {
    attribution: MAPBOX_ATTRIBUTION.attribution,
    tileSize: 512,
    minZoom: 0,
    maxZoom: 22,
  },
  [TOMTOM_PROVIDER]: {
    attribution: TOMTOM_ATTRIBUTION.attribution,
    tileSize: 256,
    minZoom: 0,
    maxZoom: 19,
  },
};

/**
 * Get tile configuration for a map tile provider.
 *
 * @param provider - Provider id (default: `DEFAULT_PROVIDER`)
 * @param metadata - Optional provider metadata from backend IPC (get_tile_providers).
 *                   If provided, uses metadata fields (attribution, tile_size, min_zoom, max_zoom).
 * @param revision - Optional fingerprint of a custom provider's definition
 *                   (`tileRevision`), so an edit yields a new tile URL.
 * @returns Tile configuration object
 * @throws Error if provider is unknown and no metadata provided
 */
export function getTileConfig(
  provider: string = DEFAULT_PROVIDER,
  metadata?: TileProviderInfo,
  revision?: string,
): TileConfig {
  // Route tile requests through Rust backend for caching and offline support.
  // On desktop: uses Tauri's native protocol handler (register_asynchronous_uri_scheme_protocol)
  // On Android: uses MapLibre's addProtocol with IPC-based fetching (see tileProtocol.ts)
  // Both use the same stalagmight-tiles:// URL scheme.
  const tiles = [tileUrlTemplate(provider, revision)];

  if (metadata) {
    return {
      tiles,
      attribution: metadata.attribution,
      tileSize: metadata.tile_size,
      minZoom: metadata.min_zoom,
      maxZoom: metadata.max_zoom,
    };
  }

  // Fall back to hardcoded defaults for known providers
  const defaults = DEFAULT_PROVIDER_METADATA[provider];
  if (defaults) {
    return {
      tiles,
      ...defaults,
    };
  }

  throw new Error(`Unknown tile provider: ${provider}`);
}
