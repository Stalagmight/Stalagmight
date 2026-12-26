import { useEffect, useMemo, useState } from 'react';
import { invokeIpc } from '../utils/ipc';
import { useProjectStore } from '../store/projectStore';
import { getTileConfig, PROVIDER_ATTRIBUTION, tileUrlTemplate, type TileConfig } from '../utils/tileConfig';
import {
  CUSTOM_PROVIDER_PREFIX,
  DEFAULT_PROVIDER,
  credentialRevision,
  customProviderProblem,
  tileRevision,
  type ProviderProblem,
} from '../utils/mapProviders';
import type { CustomTileProviderConfig, TileProviderInfo } from '../types/tile';

/**
 * The built-in providers as the backend reports them. Only their availability
 * needs the backend (whether this build carries their keys); it cannot change
 * while the app runs, so one answer serves the session.
 */
let builtinsRequest: Promise<TileProviderInfo[]> | null = null;
let builtinsValue: TileProviderInfo[] | null = null;

export function loadBuiltinTileProviders(): Promise<TileProviderInfo[]> {
  if (!builtinsRequest) {
    builtinsRequest = invokeIpc<TileProviderInfo[]>('get_tile_providers', undefined, {
      purpose: 'load tile providers',
    })
      .then((all) => {
        builtinsValue = all.filter((p) => !p.custom);
        return builtinsValue;
      })
      .catch((error) => {
        // Retried on the next mount rather than pinned: a failed IPC says
        // nothing about which providers exist.
        builtinsRequest = null;
        throw error;
      });
  }
  return builtinsRequest;
}

/** Test seam: forget the session's answer. */
export function resetBuiltinTileProviders(): void {
  builtinsRequest = null;
  builtinsValue = null;
}

/**
 * What a surface assumes when the backend could not be asked: the default
 * built-in provider, available. The map already draws it on that assumption
 * while the answer is pending (`resolveSatelliteImagery`); this keeps Settings
 * usable too. Not stored, so the next mount asks again.
 */
function assumedBuiltins(): TileProviderInfo[] {
  const tiles = getTileConfig(DEFAULT_PROVIDER);
  const credit = PROVIDER_ATTRIBUTION[DEFAULT_PROVIDER];
  return [{
    name: DEFAULT_PROVIDER,
    display_label: 'Esri World Imagery',
    attribution: tiles.attribution,
    attribution_links: credit?.links ?? [],
    attribution_logo: credit?.logo ?? null,
    attribution_notice: credit?.notice ?? null,
    attribution_url: credit?.noticeUrl ?? null,
    tile_size: tiles.tileSize,
    min_zoom: tiles.minZoom,
    max_zoom: tiles.maxZoom,
    content_type_hint: 'image/jpeg',
    custom: false,
    available: true,
    problem: null,
    service: DEFAULT_PROVIDER,
    cache_enabled: true,
    cache_header_bound: true,
    cache_limit_days: 365,
  }];
}

/** The built-in providers, or `null` until the backend has answered. */
export function useBuiltinTileProviders(): TileProviderInfo[] | null {
  const [providers, setProviders] = useState<TileProviderInfo[] | null>(builtinsValue);
  useEffect(() => {
    // Answered between the first render and this effect (another surface
    // asked): take it, or this instance would wait for nothing.
    if (builtinsValue) {
      setProviders(builtinsValue);
      return;
    }
    let active = true;
    loadBuiltinTileProviders()
      .then((value) => {
        if (active) setProviders(value);
      })
      .catch((error) => {
        console.error('[useBuiltinTileProviders] Failed to load tile providers:', error);
        if (active) setProviders(assumedBuiltins());
      });
    return () => {
      active = false;
    };
  }, []);
  return providers;
}

/** The imagery a map surface should draw, resolved from config. */
export interface SatelliteImagery {
  /** The selected provider's id (`map.satellite_provider`). */
  providerId: string;
  /** Its name for display, or `''` while unknown. */
  label: string;
  /** `true` when it can fetch tiles. `true` while still unknown, so a slow
   *  answer never flashes an "unavailable" notice. */
  available: boolean;
  /** Why it cannot, when `available` is false. */
  problem: ProviderProblem | null;
  /** The MapLibre source to draw, or `null` when there is nothing to draw
   *  (unavailable, or a provider not known yet). */
  tileConfig: TileConfig | null;
  /** The custom provider's definition, when the selected provider is one. */
  custom: CustomTileProviderConfig | null;
}

/**
 * Resolve the selected provider against the user's custom providers and the
 * built-ins. Pure, so the Settings draft can use it too.
 */
export function resolveSatelliteImagery(
  providerId: string,
  customProviders: readonly CustomTileProviderConfig[],
  builtins: readonly TileProviderInfo[] | null,
): SatelliteImagery {
  if (providerId.startsWith(CUSTOM_PROVIDER_PREFIX)) {
    const entry = customProviders.find((p) => p.id === providerId) ?? null;
    if (!entry) {
      return { providerId, label: '', available: false, problem: 'missing_url', tileConfig: null, custom: null };
    }
    const problem = customProviderProblem(entry);
    const tileConfig = problem
      ? null
      : {
          tiles: [tileUrlTemplate(providerId, tileRevision(entry))],
          attribution: entry.attribution,
          tileSize: entry.tile_size,
          minZoom: entry.min_zoom,
          maxZoom: entry.max_zoom,
          credentialKey: credentialRevision(entry),
        };
    return { providerId, label: entry.name, available: !problem, problem, tileConfig, custom: entry };
  }

  const info = builtins?.find((p) => p.name === providerId) ?? null;
  // Not answered yet (or the call failed), or - never in a real build - an
  // answer without the default provider. A compiled-in provider draws straight
  // away from the compiled-in defaults, so the first paint does not wait on the
  // IPC and a failed call does not leave the map blank; if this build turns
  // out to have no token, the backend answers its tile requests locally with a
  // 401 and the answer, once in, removes the layer.
  if (!builtins || (!info && providerId === DEFAULT_PROVIDER)) {
    const known = providerId in PROVIDER_ATTRIBUTION;
    return {
      providerId,
      label: '',
      available: true,
      problem: null,
      tileConfig: known ? getTileConfig(providerId) : null,
      custom: null,
    };
  }
  if (!info) {
    // The backend normalizes an unknown selection to the default on load, so
    // this is a draft naming a provider that is gone.
    return resolveSatelliteImagery(DEFAULT_PROVIDER, customProviders, builtins);
  }
  return {
    providerId,
    label: info.display_label,
    available: info.available,
    problem: info.available ? null : ((info.problem as ProviderProblem | null) ?? 'no_token'),
    tileConfig: info.available ? getTileConfig(providerId, info) : null,
    custom: null,
  };
}

/** The imagery the saved config selects, for the map surfaces. */
export function useSatelliteImagery(): SatelliteImagery {
  const providerId = useProjectStore((s) => s.config?.map.satellite_provider ?? DEFAULT_PROVIDER);
  const customProviders = useProjectStore((s) => s.config?.map.custom_providers);
  const builtins = useBuiltinTileProviders();
  return useMemo(
    () => resolveSatelliteImagery(providerId, customProviders ?? [], builtins),
    [providerId, customProviders, builtins],
  );
}
