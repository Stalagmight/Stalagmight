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

import type { CustomTileProviderConfig, ImageryPresetInfo } from '../types/tile';

/** Id of the built-in Esri World Imagery provider. */
export const ESRI_PROVIDER = 'esri';

/** Id of the built-in Mapbox Satellite provider. */
export const MAPBOX_PROVIDER = 'mapbox';

/** Id of the built-in TomTom Satellite provider. */
export const TOMTOM_PROVIDER = 'tomtom';

/**
 * Known services Settings does not offer, as a built-in or as a preset. TomTom
 * is hidden until its licence for this app is settled (#915); delete it here to
 * offer it again. Only the offer goes: the backend still knows the service, and
 * a config that already uses it keeps working and stays editable.
 */
const HIDDEN_SERVICES: ReadonlySet<string> = new Set([TOMTOM_PROVIDER]);

/** `false` for a known service Settings must not offer. */
export function isServiceOffered(service: string | null | undefined): boolean {
  return !service || !HIDDEN_SERVICES.has(service);
}

/** Mirrors `MAX_CACHE_DAYS` in `imagery_services.rs`: the most days any provider's tiles are kept. */
export const MAX_CACHE_DAYS = 365;

/** The provider a fresh config uses. */
export const DEFAULT_PROVIDER = ESRI_PROVIDER;

/** Prefix of every custom provider id (`custom-...`). */
export const CUSTOM_PROVIDER_PREFIX = 'custom-';

/** Mirrors `MAX_CUSTOM_ZOOM` in `map_providers.rs`. */
export const MAX_CUSTOM_ZOOM = 24;

/** Mirrors `MAX_CUSTOM_PROVIDERS` in `map_providers.rs`. */
export const MAX_CUSTOM_PROVIDERS = 32;

/**
 * Why a provider cannot fetch tiles. The first five mirror
 * `CustomProviderProblem::code` in Rust; `no_token` is a built-in provider in
 * a build without its key.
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
  // A preset is a keyed service whatever its URL looks like (TomTom's key
  // travels in a header).
  const needsKey = url.includes('{api_key}') || !!entry.preset;
  if (needsKey && entry.api_key.trim() === '') return 'missing_key';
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

/** An empty custom endpoint, as Add provider > Custom endpoint starts it. */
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
    cache_enabled: true,
  };
}

/**
 * A new "bring your own key" entry for a known service. The backend hands over
 * the entry exactly as a save would store it (`ImageryPresetInfo::template`),
 * so the draft draws, and fingerprints (`tileRevision`), the same before Save
 * as after.
 */
export function presetProvider(preset: ImageryPresetInfo, id: string): CustomTileProviderConfig {
  return { ...preset.template, id };
}

/**
 * `base`, or `base 2`, `base 3`, ... when a provider in the dropdown already
 * goes by it: two rows reading "TomTom Satellite" give no way to tell which
 * one is selected.
 */
export function uniqueProviderName(base: string, taken: Iterable<string>): string {
  const names = new Set(Array.from(taken, (name) => name.trim().toLowerCase()));
  if (!names.has(base.trim().toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const name = `${base} ${n}`;
    if (!names.has(name.toLowerCase())) return name;
  }
}

/**
 * The most days `entry`'s tiles may be kept, and whether they go as soon as
 * their response's `max-age` does. Mirrors `CustomTileProviderConfig::cache_limit`.
 * `null` for a preset while the presets are not known yet: guessing the
 * custom endpoint's limit would offer days its terms do not allow.
 */
export function providerCacheLimit(
  entry: CustomTileProviderConfig,
  presets: readonly ImageryPresetInfo[] | null,
): { days: number; headerBound: boolean } | null {
  if (!entry.preset) return { days: MAX_CACHE_DAYS, headerBound: false };
  if (!presets) return null;
  const preset = presets.find((p) => p.id === entry.preset);
  // A preset the backend does not know is dropped on save, leaving an endpoint.
  return preset
    ? { days: preset.cache_limit_days, headerBound: preset.cache_header_bound }
    : { days: MAX_CACHE_DAYS, headerBound: false };
}

/**
 * Days `entry`'s tiles are kept: its setting within the limit, else the limit
 * for a preset and `globalDays` (`cache.tile_ttl_days`) for a custom endpoint.
 * Mirrors `custom_cache_days` (`config/map_providers.rs`).
 */
export function providerCacheDays(
  entry: CustomTileProviderConfig,
  limit: { days: number },
  globalDays: number,
): number {
  const fallback = entry.preset ? limit.days : globalDays;
  return Math.min(Math.max(entry.cache_ttl_days ?? fallback, 1), limit.days);
}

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
