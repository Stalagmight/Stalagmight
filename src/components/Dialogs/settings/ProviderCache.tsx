import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../common/Button';
import { Toggle } from '../../common/Toggle';
import { CommitNumberInput, openExternal } from './ProviderFields';
import { invokeIpc } from '../../../utils/ipc';
import { formatNumber } from '../../../i18n/format';
import { formatCacheBytes } from '../../../utils/formatCacheBytes';
import { formatTileLifetime } from '../../../utils/formatTileLifetime';
import { providerCacheDays } from '../../../utils/mapProviders';
import type { CacheStats } from '../../../types/cache';
import type { CustomTileProviderConfig } from '../../../types/tile';

/** What one provider holds in the tile cache. */
interface HeldTiles {
  tiles: number;
  bytes: number;
  /**
   * About how long the provider lets a tile stay now, in seconds: the longest
   * lifetime among its last hour of stored tiles. `null` when nothing is held
   * or none of them had an expiry.
   */
  lifetimeSecs: number | null;
}

/**
 * Sum the cache namespaces that belong to `providerId`: a built-in provider's
 * own name, or a custom one's `<id>@<revision>` namespaces. The lifetime is
 * the namespace's with the newest tile.
 */
export function heldBy(stats: CacheStats, providerId: string): HeldTiles {
  let tiles = 0;
  let bytes = 0;
  let newest = -Infinity;
  let lifetimeSecs: number | null = null;
  for (const [namespace, held] of Object.entries(stats.providers)) {
    if (namespace === providerId || namespace.startsWith(`${providerId}@`)) {
      tiles += Number(held.tiles);
      bytes += Number(held.bytes);
      if (held.newest_fetched_at > newest) {
        newest = held.newest_fetched_at;
        lifetimeSecs = held.recent_lifetime_secs ?? null;
      }
    }
  }
  return { tiles, bytes, lifetimeSecs };
}

export interface ProviderCacheProps {
  /** The provider's id: the tile cache keys on it. */
  providerId: string;
  /** The service's name ("TomTom"), or `null` for a custom endpoint. */
  serviceName: string | null;
  /** The most its terms let a client cache; `null` while not known yet. */
  limit: { days: number; headerBound: boolean } | null;
  /** Where those terms are, when known. */
  termsUrl?: string | undefined;
  /** `cache.tile_cache_enabled`: off, nothing is kept for any provider. */
  cacheOn: boolean;
  /** `cache.tile_ttl_days`, a custom endpoint's default. */
  globalDays: number;
  /** A user's entry, whose cache settings this edits; `undefined` for a built-in provider. */
  entry?: CustomTileProviderConfig | undefined;
  onChange?: ((patch: Partial<CustomTileProviderConfig>) => void) | undefined;
}

/**
 * How long one provider's tiles are kept, what it holds now, and a Clear for
 * it. A built-in provider caches as long as its terms allow and says so; a
 * user's provider can be set lower, or not cached at all.
 */
export function ProviderCache({
  providerId,
  serviceName,
  limit,
  termsUrl,
  cacheOn,
  globalDays,
  entry,
  onChange,
}: ProviderCacheProps) {
  const { t } = useTranslation();
  const daysId = useId();
  const [held, setHeld] = useState<HeldTiles | null>(null);
  const [clearing, setClearing] = useState(false);
  const request = useRef(0);
  const isCustom = entry !== undefined;

  const load = useCallback(async () => {
    const run = ++request.current;
    try {
      const stats = await invokeIpc<CacheStats>('get_cache_stats', undefined, {
        purpose: 'show what one imagery provider holds in the tile cache',
      });
      if (run === request.current) setHeld(heldBy(stats, providerId));
    } catch (error) {
      console.error('[ProviderCache] Failed to load cache stats:', error);
      if (run === request.current) setHeld(null);
    }
  }, [providerId]);

  useEffect(() => {
    setHeld(null);
    void load();
    return () => {
      request.current += 1;
    };
  }, [load]);

  const clear = async () => {
    setClearing(true);
    try {
      await invokeIpc('clear_tile_cache', { provider: providerId }, {
        purpose: "clear one imagery provider's cached tiles",
        // A custom provider's id is the user's: logged as the bucket only.
        fields: { provider: isCustom ? 'custom' : providerId },
      });
      await load();
    } catch (error) {
      console.error('[ProviderCache] Failed to clear the provider cache:', error);
    } finally {
      setClearing(false);
    }
  };

  const service = serviceName ?? '';
  const termsLink = termsUrl ? (
    <a href={termsUrl} onClick={(e) => openExternal(e, termsUrl)} className="text-accent hover:underline" data-testid="map-provider-terms">
      {t('settings.map.providers.cache.terms', { service })}
    </a>
  ) : null;

  const policy = (() => {
    if (!limit) return t('settings.map.providers.panel.loading');
    if (!isCustom) {
      return limit.headerBound
        ? t('settings.map.providers.cache.builtinHeaders', { service })
        : t('settings.map.providers.cache.builtinDays', { service, days: limit.days });
    }
    if (!serviceName) return t('settings.map.providers.cache.endpoint', { days: limit.days });
    return limit.headerBound
      ? t('settings.map.providers.cache.presetHeaders', { service, days: limit.days })
      : t('settings.map.providers.cache.presetDays', { service, days: limit.days });
  })();

  // A header-bound provider's tiles stay as long as each response says, which
  // the policy can only describe. What its recent tiles were given says how
  // long that is now: Esri gives a day, far less than the days a preset offers.
  // "Up to": a copy a CDN held for a while arrives with less.
  const lifetime = (() => {
    if (!limit?.headerBound || !held || held.tiles === 0 || held.lifetimeSecs === null) return null;
    const duration = formatTileLifetime(held.lifetimeSecs);
    const days = entry ? providerCacheDays(entry, limit, globalDays) : null;
    return days !== null && held.lifetimeSecs > days * 86_400
      ? t('settings.map.providers.cache.lifetimeCapped', {
          service,
          duration,
          limit: formatTileLifetime(days * 86_400),
        })
      : t('settings.map.providers.cache.lifetime', { service, duration });
  })();

  return (
    <div className="space-y-2 rounded border border-border p-3" data-testid="map-provider-cache">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium text-text-primary">{t('settings.map.providers.cache.title')}</span>
        {entry && onChange && (
          <Toggle
            checked={entry.cache_enabled}
            onChange={(v) => onChange({ cache_enabled: v })}
            disabled={!cacheOn}
            aria-label={t('settings.map.providers.cache.enabledAria', { name: entry.name || providerId })}
            data-testid="map-provider-cache-enabled"
          />
        )}
      </div>

      {!cacheOn ? (
        <p className="text-xs text-text-secondary" data-testid="map-provider-cache-off">
          {t('settings.map.providers.cache.globalOff')}
        </p>
      ) : entry && !entry.cache_enabled ? (
        <p className="text-xs text-text-secondary" data-testid="map-provider-cache-disabled">
          {t('settings.map.providers.cache.disabled')}
        </p>
      ) : (
        <>
          <p className="text-xs text-text-secondary" data-testid="map-provider-cache-policy">
            {policy} {termsLink}
          </p>
          {lifetime && (
            <p className="text-xs text-text-primary" data-testid="map-provider-cache-lifetime">
              {lifetime}
            </p>
          )}
          {entry && onChange && limit && (
            <div className="flex items-center gap-2 text-sm">
              <label htmlFor={daysId} className="text-text-primary">
                {t('settings.map.providers.cache.days.label')}
              </label>
              <CommitNumberInput
                id={daysId}
                value={providerCacheDays(entry, limit, globalDays)}
                min={1}
                max={limit.days}
                onCommit={(n) => onChange({ cache_ttl_days: n })}
                ariaLabel={t('settings.map.providers.cache.days.aria')}
                testId="map-provider-cache-days"
              />
              <span className="text-text-secondary">
                {t('settings.map.providers.cache.days.unit', { max: limit.days })}
              </span>
            </div>
          )}
        </>
      )}

      <div className="flex items-center justify-between gap-3 pt-1">
        <span className="text-xs text-text-secondary" data-testid="map-provider-cache-held">
          {held === null
            ? t('settings.map.providers.cache.heldUnknown')
            : t('settings.map.providers.cache.held', {
                count: held.tiles,
                tiles: formatNumber(held.tiles),
                size: formatCacheBytes(held.bytes),
              })}
        </span>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void clear()}
          disabled={clearing || !held || held.tiles === 0}
          data-testid="map-provider-cache-clear"
        >
          {clearing ? t('settings.cache.clear.clearing') : t('settings.map.providers.cache.clear')}
        </Button>
      </div>
      {cacheOn && entry && !entry.cache_enabled && held && held.tiles > 0 && (
        <p className="text-xs text-text-secondary">{t('settings.map.providers.cache.clearedOnSave')}</p>
      )}
    </div>
  );
}
