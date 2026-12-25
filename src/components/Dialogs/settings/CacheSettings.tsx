import { useState, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { invokeIpc } from '../../../utils/ipc';
import { Toggle } from '../../common/Toggle';
import { Button } from '../../common/Button';
import { SettingsSection } from './SettingsSection';
import { SettingRow } from './SettingRow';
import { getPanelId, getTabId } from '../SettingsSidebar';
import type { SettingsCategoryProps } from './types';
import { isFieldChanged, createNumericHandler, createToggleHandler, parseIntRadix10 } from './types';
import type { CacheStats } from '../../../types/cache';
import { defaultConfig } from '../../../types/config';
import { formatNumber } from '../../../i18n/format';
import { formatCacheBytes as formatBytes } from '../../../utils/formatCacheBytes';
import { clamp } from '../../../utils/clamp';
import { cacheProviderRows } from '../../../utils/cacheProviderRows';
import { useBuiltinTileProviders } from '../../../hooks/useSatelliteImagery';

const MIN_CACHE_SIZE_MB = 100;
const MAX_CACHE_SIZE_MB = 10000;

/**
 * Cache settings category content.
 * Maps to config.cache: tile_cache_enabled, tile_cache_max_mb, tile_ttl_days.
 * Also displays cache statistics and clear button with preserved data-testid attributes.
 */
export function CacheSettings({
  config,
  onChange,
  changedFields,
  onValidationError,
  panelIdBase,
}: SettingsCategoryProps) {
  const { t } = useTranslation();
  const builtins = useBuiltinTileProviders();
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const [isLoadingStats, setIsLoadingStats] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [maxSizeInput, setMaxSizeInput] = useState<string>(String(config.cache.tile_cache_max_mb));
  const mountedRef = useRef(true);

  // Validation state
  const hasErrorRef = useRef(false);

  // Validate on mount and when config changes
  useEffect(() => {
    const errors: string[] = [];

    // Validate cache size
    if (config.cache.tile_cache_max_mb < MIN_CACHE_SIZE_MB) {
      errors.push(t('settings.cache.validation.minSize', { value: MIN_CACHE_SIZE_MB }));
    }
    if (config.cache.tile_cache_max_mb > MAX_CACHE_SIZE_MB) {
      errors.push(t('settings.cache.validation.maxSize', { value: MAX_CACHE_SIZE_MB }));
    }

    // Validate TTL
    if (config.cache.tile_ttl_days < 1 || config.cache.tile_ttl_days > 365) {
      errors.push(t('settings.cache.validation.ttl'));
    }

    const hasError = errors.length > 0;
    if (hasError !== hasErrorRef.current) {
      hasErrorRef.current = hasError;
      onValidationError('cache', hasError);
    }
  }, [config.cache, onValidationError, t]);

  // Sync maxSizeInput when config changes externally
  useEffect(() => {
    setMaxSizeInput(String(config.cache.tile_cache_max_mb));
  }, [config.cache.tile_cache_max_mb]);

  // Cleanup on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Load cache stats
  const loadCacheStats = useCallback(async () => {
    if (!mountedRef.current) return;
    setIsLoadingStats(true);
    try {
      const stats = await invokeIpc<CacheStats>('get_cache_stats', undefined, {
        purpose: 'load tile cache statistics',
      });
      if (mountedRef.current) {
        setCacheStats(stats);
      }
    } catch (error) {
      console.error('[CacheSettings] Failed to load cache stats:', error);
      if (mountedRef.current) {
        setCacheStats({
          total_tiles: 0n,
          total_bytes: 0n,
          providers: {},
        });
      }
    } finally {
      if (mountedRef.current) {
        setIsLoadingStats(false);
      }
    }
  }, []);

  // Load stats on mount
  useEffect(() => {
    loadCacheStats();
  }, [loadCacheStats]);

  // Handle clearing the cache
  const handleClearCache = async () => {
    setIsClearing(true);
    try {
      await invokeIpc('clear_tile_cache', { provider: null }, {
        purpose: 'clear tile cache',
        fields: { provider: null },
      });
      await loadCacheStats();
    } catch (error) {
      console.error('[CacheSettings] Failed to clear cache:', error);
    } finally {
      if (mountedRef.current) {
        setIsClearing(false);
      }
    }
  };

  const handleCacheEnabledChange = createToggleHandler(onChange,
    (v) => ({ cache: { ...config.cache, tile_cache_enabled: v } }));

  const handleMaxSizeInputChange = (value: string) => {
    setMaxSizeInput(value);
    // Immediately update config (validation will highlight errors)
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      onChange({
        cache: {
          ...config.cache,
          tile_cache_max_mb: Math.round(parsed),
        },
      });
    }
  };

  const handleMaxSizeBlur = () => {
    const parsed = Number(maxSizeInput);
    let finalValue: number;

    if (!Number.isFinite(parsed) || parsed <= 0) {
      finalValue = config.cache.tile_cache_max_mb;
    } else {
      finalValue = clamp(Math.round(parsed), MIN_CACHE_SIZE_MB, MAX_CACHE_SIZE_MB);
    }

    setMaxSizeInput(String(finalValue));
    onChange({
      cache: {
        ...config.cache,
        tile_cache_max_mb: finalValue,
      },
    });
  };

  const handleTtlChange = createNumericHandler(onChange,
    (n) => ({ cache: { ...config.cache, tile_ttl_days: n } }), parseIntRadix10);

  return (
    <div
      role="tabpanel"
      id={getPanelId(panelIdBase, 'cache')}
      aria-labelledby={getTabId(panelIdBase, 'cache')}
      data-testid="settings-panel-cache"
    >
      <h2 className="text-lg font-medium mb-4">{t('settings.cache.title')}</h2>

      <SettingsSection title={t('settings.cache.sections.tileCache')} data-testid="section-tile-cache">
        {/* Cache Statistics - Preserve data-testid="cache-stats" */}
        <div
          className="bg-background-50 rounded-lg p-4 space-y-3 mb-4"
          data-testid="cache-stats"
        >
          {isLoadingStats ? (
            <p className="text-text-secondary">{t('settings.cache.stats.loading')}</p>
          ) : cacheStats ? (
            <>
              <div className="flex justify-between">
                <span className="text-text-secondary">{t('settings.cache.stats.cachedTiles')}</span>
                <span data-testid="cache-tile-count">{formatNumber(Number(cacheStats.total_tiles))}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-text-secondary">{t('settings.cache.stats.cacheSize')}</span>
                <span data-testid="cache-size">{formatBytes(Number(cacheStats.total_bytes))}</span>
              </div>
              {Object.entries(cacheStats.providers).length > 0 && (
                <div className="pt-2 border-t border-border">
                  <span className="text-xs text-text-secondary">{t('settings.cache.stats.byProvider')}</span>
                  {cacheProviderRows(
                    cacheStats.providers,
                    builtins,
                    config.map.custom_providers ?? [],
                    t('settings.map.providers.panel.unnamed'),
                  ).map((row) => (
                    <div key={row.id} className="flex justify-between text-sm mt-1" data-testid={`cache-provider-${row.id}`}>
                      <span className="text-text-secondary">{row.label}:</span>
                      <span>
                        {t('settings.cache.stats.providerTiles', {
                          tiles: formatNumber(row.tiles),
                          size: formatBytes(row.bytes),
                        })}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <p className="text-text-secondary">{t('settings.cache.stats.unavailable')}</p>
          )}
        </div>

        {/* Clear cache button - Preserve data-testid="clear-cache-button" */}
        <div className="mb-4">
          <Button
            variant="danger"
            onClick={handleClearCache}
            disabled={isClearing || (cacheStats?.total_tiles ?? 0n) === 0n}
            data-testid="clear-cache-button"
          >
            {isClearing ? t('settings.cache.clear.clearing') : t('settings.cache.clear.button')}
          </Button>
        </div>
      </SettingsSection>

      <SettingsSection title={t('settings.cache.sections.configuration')} data-testid="section-cache-config">
        <SettingRow
          label={t('settings.cache.enabled.label')}
          helpText={t('settings.cache.enabled.help')}
          isChanged={isFieldChanged(changedFields, 'cache.tile_cache_enabled')}
          onReset={() => onChange({ cache: { ...config.cache, tile_cache_enabled: defaultConfig.cache.tile_cache_enabled } })}
          isDefault={config.cache.tile_cache_enabled === defaultConfig.cache.tile_cache_enabled}
          data-testid="setting-cache-enabled"
        >
          <Toggle
            checked={config.cache.tile_cache_enabled}
            onChange={handleCacheEnabledChange}
            aria-label={t('settings.cache.enabled.aria')}
            data-testid="cache-enabled-toggle"
          />
        </SettingRow>

        <SettingRow
          label={t('settings.cache.maxSize.label')}
          helpText={t('settings.cache.maxSize.help', {
            min: MIN_CACHE_SIZE_MB,
            max: MAX_CACHE_SIZE_MB,
          })}
          isChanged={isFieldChanged(changedFields, 'cache.tile_cache_max_mb')}
          onReset={() => onChange({ cache: { ...config.cache, tile_cache_max_mb: defaultConfig.cache.tile_cache_max_mb } })}
          isDefault={config.cache.tile_cache_max_mb === defaultConfig.cache.tile_cache_max_mb}
          data-testid="setting-cache-max-size"
        >
          <div className="flex items-center gap-2">
            <input
              type="number" inputMode="decimal"
              min={MIN_CACHE_SIZE_MB}
              max={MAX_CACHE_SIZE_MB}
              step={100}
              value={maxSizeInput}
              onChange={(e) => handleMaxSizeInputChange(e.target.value)}
              onBlur={handleMaxSizeBlur}
              className="w-24 px-2 py-1 bg-background border border-border rounded text-sm text-right"
              aria-label={t('settings.cache.maxSize.aria')}
              data-testid="cache-max-size-input"
            />
            <span className="text-text-secondary">{t('settings.cache.maxSize.unit')}</span>
          </div>
        </SettingRow>

        <SettingRow
          label={t('settings.cache.ttl.label')}
          helpText={t('settings.cache.ttl.help')}
          isChanged={isFieldChanged(changedFields, 'cache.tile_ttl_days')}
          onReset={() => onChange({ cache: { ...config.cache, tile_ttl_days: defaultConfig.cache.tile_ttl_days } })}
          isDefault={config.cache.tile_ttl_days === defaultConfig.cache.tile_ttl_days}
          data-testid="setting-cache-ttl"
        >
          <div className="flex items-center gap-2">
            <input
              type="number" inputMode="decimal"
              min={1}
              max={365}
              value={config.cache.tile_ttl_days}
              onChange={(e) => handleTtlChange(e.target.value)}
              className="w-20 px-2 py-1 bg-background border border-border rounded text-sm text-right"
              aria-label={t('settings.cache.ttl.aria')}
              data-testid="input-cache-ttl"
            />
            <span className="text-text-secondary">{t('settings.cache.ttl.unit')}</span>
          </div>
        </SettingRow>
      </SettingsSection>
    </div>
  );
}
