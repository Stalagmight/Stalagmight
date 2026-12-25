/**
 * User-defined map imagery providers (`map.custom_providers`): the rules the
 * Settings form checks, the templates it offers, and the helpers the map
 * surfaces use to address a provider.
 *
 * The backend is authoritative (`src-tauri/crates/core/src/config/map_providers.rs`
 * normalizes on save, and `tile_providers.rs` resolves a provider per tile
 * request); this module mirrors its rules so the form can say what is wrong
 * before Save, and so a provider still in the Settings draft can be listed.
 */

import type { CustomTileProviderConfig } from '../types/tile';

/** Id of the built-in Mapbox Satellite provider. */
export const MAPBOX_PROVIDER = 'mapbox';

/** The provider a fresh config uses. */
export const DEFAULT_PROVIDER = MAPBOX_PROVIDER;

/** Prefix of every custom provider id (`custom-...`). */
export const CUSTOM_PROVIDER_PREFIX = 'custom-';

/** Mirrors `MAX_CUSTOM_ZOOM` in `map_providers.rs`. */
export const MAX_CUSTOM_ZOOM = 24;

/** Mirrors `MAX_CUSTOM_PROVIDERS` in `map_providers.rs`. */
export const MAX_CUSTOM_PROVIDERS = 32;

/**
 * Why a provider cannot fetch tiles. The first five mirror
 * `CustomProviderProblem::code` in Rust; `no_token` is the built-in Mapbox
 * provider in a build without an access token.
 */
export type ProviderProblem =
  | 'missing_name'
  | 'missing_url'
  | 'bad_scheme'
  | 'missing_placeholders'
  | 'missing_key'
  | 'no_token';

/** `true` when `url` is `http(s)://` with a host. Mirrors `is_http_url`. */
export function isHttpUrl(url: string): boolean {
  const host = /^https?:\/\/([^/?#]*)/i.exec(url)?.[1];
  return !!host && host.length > 0;
}

/** The first reason `entry` cannot fetch tiles, or `null`. Mirrors `problem()`. */
export function customProviderProblem(entry: CustomTileProviderConfig): ProviderProblem | null {
  if (entry.name.trim() === '') return 'missing_name';
  const url = entry.url_template.trim();
  if (url === '') return 'missing_url';
  if (!isHttpUrl(url)) return 'bad_scheme';
  const hasY = url.includes('{y}') || url.includes('{-y}');
  if (!(url.includes('{z}') && url.includes('{x}') && hasY)) return 'missing_placeholders';
  if (url.includes('{api_key}') && entry.api_key.trim() === '') return 'missing_key';
  return null;
}

/** The host a template points at, for display (never includes the query). */
export function providerHost(urlTemplate: string): string {
  const authority = /^https?:\/\/([^/?#]*)/i.exec(urlTemplate.trim())?.[1] ?? '';
  // Never show `user:password@`: the host is printed in the provider list.
  return authority.slice(authority.lastIndexOf('@') + 1);
}

/** Query parameter names that usually carry a credential (as `inline_credential`). */
const CREDENTIAL_PARAMS = new Set([
  'key',
  'apikey',
  'api_key',
  'api-key',
  'access_token',
  'accesstoken',
  'token',
  'subscription-key',
  'auth',
  'password',
]);

/**
 * `true` when a credential is typed straight into the URL (`user:password@`
 * before the host, or `?key=...`) rather than kept in the API key field behind
 * `{api_key}`. Mirrors `inline_credential` in Rust, which keeps such a value
 * out of logs and the settings file owner-only; the form only suggests moving
 * it, so the key stays masked on screen.
 */
export function hasInlineCredential(url: string): boolean {
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url.trim())?.[1] ?? '';
  const at = authority.lastIndexOf('@');
  if (at > 0 && !authority.slice(0, at).includes('{')) return true;
  const query = url.split('?')[1]?.split('#')[0] ?? '';
  return query.split('&').some((pair) => {
    const eq = pair.indexOf('=');
    if (eq < 0) return false;
    const value = pair.slice(eq + 1);
    return CREDENTIAL_PARAMS.has(pair.slice(0, eq).toLowerCase()) && value.length >= 8 && !value.includes('{');
  });
}

/** `true` when the key would travel over plain `http://`. */
export function sendsKeyInClear(entry: CustomTileProviderConfig): boolean {
  const url = entry.url_template.trim();
  return /^http:\/\//i.test(url) && url.includes('{api_key}') && entry.api_key.trim() !== '';
}

/** A fresh, collision-free custom provider id. */
export function newCustomProviderId(existing: readonly { id: string }[]): string {
  for (;;) {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const id = `${CUSTOM_PROVIDER_PREFIX}${hex}`;
    if (!existing.some((p) => p.id === id)) return id;
  }
}

/** An empty entry, as the Add form starts. */
export function blankCustomProvider(id: string): CustomTileProviderConfig {
  return {
    id,
    name: '',
    url_template: '',
    api_key: '',
    attribution: '',
    tile_size: 256,
    min_zoom: 0,
    max_zoom: 19,
    attribution_notice: null,
    attribution_url: null,
    service_info_url: null,
    tilemap_url_template: null,
  };
}

/**
 * A starting point the Add form offers. `licensor` marks a service the
 * app may not use on the user's behalf: the form then asks the user to confirm
 * they are licensed before the provider can be added.
 */
export interface ProviderTemplate {
  id: 'blank' | 'esri-world-imagery';
  /** i18n key of the template's name in the picker. */
  labelKey: string;
  /** Fields the template fills; the form keeps the id it minted. */
  fields: Omit<CustomTileProviderConfig, 'id'>;
  /** The licensor whose terms the user must confirm, or `null`. */
  licensor: string | null;
  /** i18n key of what the license box says, when `licensor` is set. */
  licenseKey: string | null;
  /** Where the user can read those terms. */
  termsUrl: string | null;
}

/**
 * Esri World Imagery, as Stalagmight shipped it as a built-in provider before
 * Mapbox. It stays one click away for users licensed to use it, with the live
 * source names (`service_info_url`) and the "no imagery here" map
 * (`tilemap_url_template`) Esri's service offers.
 */
const ESRI_WORLD_IMAGERY: ProviderTemplate = {
  id: 'esri-world-imagery',
  labelKey: 'settings.map.providers.templates.esri',
  fields: {
    name: 'Esri World Imagery',
    url_template:
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    api_key: '',
    attribution: 'Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community',
    tile_size: 256,
    min_zoom: 1,
    max_zoom: 22,
    attribution_notice: 'Powered by Esri',
    attribution_url: 'https://www.esri.com',
    service_info_url:
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer?f=json',
    tilemap_url_template:
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tilemap/{z}/{y}/{x}/128/128?f=json',
  },
  licensor: 'Esri',
  licenseKey: 'settings.map.providers.license.esri',
  termsUrl: 'https://www.esri.com/en-us/legal/terms/full-master-agreement',
};

const BLANK: ProviderTemplate = {
  id: 'blank',
  labelKey: 'settings.map.providers.templates.blank',
  fields: (({ id: _id, ...rest }) => rest)(blankCustomProvider('')),
  licensor: null,
  licenseKey: null,
  termsUrl: null,
};

export const PROVIDER_TEMPLATES: readonly ProviderTemplate[] = [BLANK, ESRI_WORLD_IMAGERY];

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Short, stable fingerprint of what a custom provider's tile requests return:
 * the same fields as `tile_namespace` in Rust, and like it never the key (it
 * ends up in a URL). Appended to the provider's `stalagmight-tiles://` URL so
 * an edit gives MapLibre a new URL and it drops the tiles it already holds for
 * the old definition.
 */
export function tileRevision(entry: CustomTileProviderConfig): string {
  return fnv1a(
    [
      entry.url_template,
      entry.tile_size,
      entry.min_zoom,
      entry.max_zoom,
      entry.tilemap_url_template ?? '',
    ].join('\n'),
  );
}

/**
 * Fingerprint of a custom provider's key, kept in memory only (never in a URL),
 * so a key change rebuilds the map's imagery source: tiles refused with the old
 * key are asked for again with the new one.
 */
export function credentialRevision(entry: CustomTileProviderConfig): string {
  return fnv1a(entry.api_key.trim());
}
