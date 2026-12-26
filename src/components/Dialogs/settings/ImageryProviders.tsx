import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Select, type SelectOption } from '../../common/Select';
import { PlusIcon } from '../../common/icons';
import { SettingRow } from './SettingRow';
import { ProviderIcon, providerIconKind } from './ProviderIcon';
import { BuiltinProviderPanel, CustomProviderPanel } from './ProviderPanel';
import { AddProviderDialog, type ProviderChoice } from './AddProviderDialog';
import { isFieldChanged, type SettingsCategoryProps } from './types';
import { defaultConfig } from '../../../types/config';
import { useProjectStore } from '../../../store/projectStore';
import { useImageryPresets } from '../../../hooks/useImageryPresets';
import {
  blankCustomProvider,
  customProviderProblem,
  DEFAULT_PROVIDER,
  isServiceOffered,
  MAX_CUSTOM_PROVIDERS,
  newCustomProviderId,
  presetProvider,
  uniqueProviderName,
} from '../../../utils/mapProviders';
import type { CustomTileProviderConfig, ImageryPresetInfo, TileProviderInfo } from '../../../types/tile';

/** The dropdown's "Add provider..." entry. Not a provider id: ids are `mapbox`, `tomtom` or `custom-...`. */
export const ADD_PROVIDER_OPTION = '__add__';

/**
 * Settings > Map > Satellite: which provider draws the imagery, and that
 * provider's settings below it. The dropdown lists the built-in providers, the
 * user's own, and "Add provider...", which offers the known services (with the
 * user's own key) and a custom endpoint.
 *
 * Every change goes to the Settings draft (`onChange`), so it is kept or
 * dropped with the rest of the dialog's changes.
 */
export function ImageryProviders({
  config,
  onChange,
  changedFields,
  builtins,
}: Pick<SettingsCategoryProps, 'config' | 'onChange' | 'changedFields'> & { builtins: TileProviderInfo[] | null }) {
  const { t } = useTranslation();
  const presets = useImageryPresets();
  // `presets` stays whole for the panels: an entry already added needs its
  // service's cache limit and terms, offered or not.
  const offeredPresets = useMemo(() => presets?.filter((p) => isServiceOffered(p.id)) ?? null, [presets]);
  const [adding, setAdding] = useState(false);
  const zeroDatumGps = useProjectStore((s) => s.project?.zero_datums?.[0]?.gps ?? null);
  const custom = useMemo(() => config.map.custom_providers ?? [], [config.map.custom_providers]);
  const selected = config.map.satellite_provider;
  const atLimit = custom.length >= MAX_CUSTOM_PROVIDERS;
  const testOrigin = zeroDatumGps
    ? { latitude: zeroDatumGps.latitude, longitude: zeroDatumGps.longitude, source: 'project' as const }
    : { ...config.map.satellite_gps_origin, source: 'origin' as const };

  const options = useMemo<SelectOption[]>(() => {
    // A service that is not offered is still listed while it is the one in use,
    // so the dropdown never shows a blank selection.
    const listed = (builtins ?? []).filter((p) => isServiceOffered(p.service) || p.name === selected);
    const list: SelectOption[] = listed.map((p) => ({
      value: p.name,
      label: p.available ? p.display_label : t('settings.map.satellite.providerUnavailable', { provider: p.display_label }),
      icon: <ProviderIcon kind={providerIconKind(p.service)} />,
    }));
    for (const p of custom) {
      const name = p.name || t('settings.map.providers.panel.unnamed');
      list.push({
        value: p.id,
        label: name,
        // In the list only: the selected entry's panel says Incomplete itself.
        // The leading space is for the text a screen reader reads; the row's
        // gap spaces it on screen.
        labelSuffix: customProviderProblem(p) ? (
          <span className="text-text-secondary">{` ${t('settings.map.satellite.incompleteSuffix')}`}</span>
        ) : undefined,
        icon: <ProviderIcon kind={providerIconKind(p.preset)} />,
      });
    }
    list.push({
      value: ADD_PROVIDER_OPTION,
      label: atLimit ? t('settings.map.providers.limit', { count: MAX_CUSTOM_PROVIDERS }) : t('settings.map.providers.add'),
      icon: <PlusIcon size={14} />,
      disabled: atLimit,
    });
    return list;
  }, [builtins, custom, selected, atLimit, t]);

  const setMap = (patch: Partial<typeof config.map>) => onChange({ map: { ...config.map, ...patch } });

  const add = (entry: CustomTileProviderConfig) => {
    setMap({ custom_providers: [...custom, entry], satellite_provider: entry.id });
    setAdding(false);
  };
  // Named apart from the built-in it shares a service with, and from the
  // user's other entries, so the closed dropdown says which one is in use.
  const addPreset = (preset: ImageryPresetInfo) => {
    const entry = presetProvider(preset, newCustomProviderId(custom));
    const taken = [...(builtins ?? []).map((p) => p.display_label), ...custom.map((p) => p.name)];
    const name = t('settings.map.providers.addDialog.entryName', { name: entry.name });
    add({ ...entry, name: uniqueProviderName(name, taken) });
  };
  const pick = (choice: ProviderChoice) =>
    choice.kind === 'preset' ? addPreset(choice.preset) : add(blankCustomProvider(newCustomProviderId(custom)));

  const update = (id: string, patch: Partial<CustomTileProviderConfig>) =>
    setMap({ custom_providers: custom.map((p) => (p.id === id ? { ...p, ...patch } : p)) });
  const remove = (id: string) =>
    setMap({
      custom_providers: custom.filter((p) => p.id !== id),
      satellite_provider: selected === id ? DEFAULT_PROVIDER : selected,
    });

  const selectedBuiltin = builtins?.find((p) => p.name === selected) ?? null;
  const selectedCustom = custom.find((p) => p.id === selected) ?? null;
  const changed = isFieldChanged(changedFields, 'map.satellite_provider') || isFieldChanged(changedFields, 'map.custom_providers');
  const panelBase = { presets, cacheOn: config.cache.tile_cache_enabled, globalDays: config.cache.tile_ttl_days };

  return (
    <>
      <SettingRow
        label={t('settings.map.satellite.provider.label')}
        helpText={t('settings.map.satellite.provider.help')}
        isChanged={isFieldChanged(changedFields, 'map.satellite_provider')}
        data-testid="setting-satellite-provider"
        onReset={() => setMap({ satellite_provider: defaultConfig.map.satellite_provider })}
        isDefault={selected === defaultConfig.map.satellite_provider}
      >
        <Select
          value={selected}
          onChange={(value) => (value === ADD_PROVIDER_OPTION ? setAdding(true) : setMap({ satellite_provider: value }))}
          options={options}
          showSelectedIcon
          className="w-72"
          aria-label={t('settings.map.satellite.provider.aria')}
          data-testid="select-satellite-provider"
          disabled={builtins === null}
        />
      </SettingRow>

      <div
        className={`mb-2 rounded border border-border p-3 ${changed ? 'bg-accent-5' : ''}`}
        data-testid="map-provider-panel"
      >
        {selectedCustom ? (
          <CustomProviderPanel
            key={selectedCustom.id}
            entry={selectedCustom}
            testOrigin={testOrigin}
            onChange={(patch) => update(selectedCustom.id, patch)}
            onRemove={() => remove(selectedCustom.id)}
            {...panelBase}
          />
        ) : selectedBuiltin ? (
          <BuiltinProviderPanel
            key={selectedBuiltin.name}
            info={selectedBuiltin}
            onAddOwnKey={atLimit || !isServiceOffered(selectedBuiltin.service) ? null : addPreset}
            {...panelBase}
          />
        ) : (
          <p className="text-xs text-text-secondary">{t('settings.map.providers.panel.loading')}</p>
        )}
      </div>

      {adding && <AddProviderDialog presets={offeredPresets} onPick={pick} onCancel={() => setAdding(false)} />}
    </>
  );
}

export default ImageryProviders;
