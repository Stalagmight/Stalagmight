import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { testIdPart } from '../../../utils/testId';
import { Button } from '../../common/Button';
import { PencilIcon, PlusIcon, TrashIcon } from '../../common/icons';
import { SettingsSection } from './SettingsSection';
import { MapProviderEditor } from './MapProviderEditor';
import { isFieldChanged, type SettingsCategoryProps } from './types';
import { useProjectStore } from '../../../store/projectStore';
import {
  blankCustomProvider,
  customProviderProblem,
  DEFAULT_PROVIDER,
  MAX_CUSTOM_PROVIDERS,
  newCustomProviderId,
  providerHost,
} from '../../../utils/mapProviders';
import type { CustomTileProviderConfig, TileProviderInfo } from '../../../types/tile';

type Editing = { entry: CustomTileProviderConfig; isNew: boolean } | null;

function StatusPill({ tone, children, testId, title }: { tone: 'accent' | 'warning'; children: string; testId: string; title?: string | undefined }) {
  const cls = tone === 'accent' ? 'bg-accent-10 text-accent' : 'bg-warning-10 text-warning-text';
  return (
    <span className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${cls}`} title={title} data-testid={testId}>
      {children}
    </span>
  );
}

/**
 * The list of imagery providers in Settings > Map: the built-in one(s), and the
 * user's own, which they add, edit and remove here. Picking which one draws the
 * imagery is the Satellite section's "Imagery provider" select.
 *
 * Every change goes to the Settings draft (`onChange`), so it is kept or
 * dropped with the rest of the dialog's changes.
 */
export function MapProvidersSection({
  config,
  onChange,
  changedFields,
  builtins,
}: Pick<SettingsCategoryProps, 'config' | 'onChange' | 'changedFields'> & { builtins: TileProviderInfo[] | null }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<Editing>(null);
  const zeroDatumGps = useProjectStore((s) => s.project?.zero_datums?.[0]?.gps ?? null);
  const custom = config.map.custom_providers ?? [];
  const selected = config.map.satellite_provider;
  const atLimit = custom.length >= MAX_CUSTOM_PROVIDERS;
  const testOrigin = zeroDatumGps
    ? { latitude: zeroDatumGps.latitude, longitude: zeroDatumGps.longitude, source: 'project' as const }
    : { ...config.map.satellite_gps_origin, source: 'origin' as const };

  const setProviders = (next: CustomTileProviderConfig[], provider = selected) => {
    onChange({ map: { ...config.map, custom_providers: next, satellite_provider: provider } });
  };

  const remove = (id: string) => {
    setProviders(
      custom.filter((p) => p.id !== id),
      selected === id ? DEFAULT_PROVIDER : selected,
    );
  };

  const save = (entry: CustomTileProviderConfig, useNow: boolean) => {
    const exists = custom.some((p) => p.id === entry.id);
    const next = exists ? custom.map((p) => (p.id === entry.id ? entry : p)) : [...custom, entry];
    setProviders(next, useNow ? entry.id : selected);
    setEditing(null);
  };

  const changed = isFieldChanged(changedFields, 'map.custom_providers');

  /** Switch the draft to `id`, from its row: the list is where people look. */
  const use = (id: string) => onChange({ map: { ...config.map, satellite_provider: id } });
  const useButton = (id: string, name: string) => (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => use(id)}
      aria-label={t('settings.map.providers.useAria', { name })}
      data-testid={`map-provider-use-${testIdPart(id)}`}
    >
      {t('settings.map.providers.use')}
    </Button>
  );

  return (
    <SettingsSection title={t('settings.map.sections.providers')} data-testid="section-map-providers">
      <p className="text-xs text-text-secondary pb-2">{t('settings.map.providers.intro')}</p>

      <ul className={`divide-y divide-border rounded border border-border ${changed ? 'bg-accent-5' : ''}`} data-testid="map-provider-list">
        {(builtins ?? []).map((p) => (
          <li key={p.name} className="flex items-center gap-2 px-3 py-2" data-testid={`map-provider-row-${p.name}`}>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm text-text-primary">{p.display_label}</p>
              <p className="text-xs text-text-secondary">{t('settings.map.providers.builtIn')}</p>
            </div>
            {!p.available && (
              <StatusPill
                tone="warning"
                testId={`map-provider-status-${p.name}`}
                title={p.problem ? t(`settings.map.providers.problems.${p.problem}`) : undefined}
              >
                {t('settings.map.providers.unavailable')}
              </StatusPill>
            )}
            {selected === p.name ? (
              <StatusPill tone="accent" testId={`map-provider-in-use-${p.name}`}>
                {t('settings.map.providers.inUse')}
              </StatusPill>
            ) : (
              p.available && useButton(p.name, p.display_label)
            )}
          </li>
        ))}
        {custom.map((p) => {
          const problem = customProviderProblem(p);
          return (
            <li key={p.id} className="flex items-center gap-2 px-3 py-2" data-testid={`map-provider-row-${p.id}`}>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-text-primary" data-testid={`map-provider-row-name-${p.id}`}>{p.name}</p>
                <p className="truncate text-xs text-text-secondary font-mono">{providerHost(p.url_template)}</p>
              </div>
              {problem && (
                <StatusPill tone="warning" testId={`map-provider-status-${p.id}`} title={t(`settings.map.providers.problems.${problem}`)}>
                  {t('settings.map.providers.incomplete')}
                </StatusPill>
              )}
              {selected === p.id ? (
                <StatusPill tone="accent" testId={`map-provider-in-use-${p.id}`}>
                  {t('settings.map.providers.inUse')}
                </StatusPill>
              ) : (
                !problem && useButton(p.id, p.name)
              )}
              <Button
                variant="ghost"
                size="sm"
                icon={<PencilIcon />}
                onClick={() => setEditing({ entry: p, isNew: false })}
                aria-label={t('settings.map.providers.editAria', { name: p.name })}
                data-testid={`map-provider-edit-${p.id}`}
              >
                {t('settings.map.providers.edit')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                icon={<TrashIcon />}
                onClick={() => remove(p.id)}
                aria-label={t('settings.map.providers.removeAria', { name: p.name })}
                data-testid={`map-provider-remove-${p.id}`}
              >
                {t('settings.map.providers.remove')}
              </Button>
            </li>
          );
        })}
        {custom.length === 0 && (
          <li className="px-3 py-2 text-xs text-text-secondary" data-testid="map-provider-empty">
            {t('settings.map.providers.empty')}
          </li>
        )}
      </ul>

      <div className="flex items-center gap-3 pt-2">
        <Button
          variant="secondary"
          size="sm"
          icon={<PlusIcon />}
          onClick={() => setEditing({ entry: blankCustomProvider(newCustomProviderId(custom)), isNew: true })}
          disabled={atLimit}
          title={atLimit ? t('settings.map.providers.limit', { count: MAX_CUSTOM_PROVIDERS }) : undefined}
          data-testid="map-provider-add"
        >
          {t('settings.map.providers.add')}
        </Button>
        {changed && <span className="text-xs text-text-secondary">{t('settings.map.providers.unsaved')}</span>}
      </div>

      {editing && (
        <MapProviderEditor
          initial={editing.entry}
          isNew={editing.isNew}
          testOrigin={testOrigin}
          onCancel={() => setEditing(null)}
          onSave={save}
        />
      )}
    </SettingsSection>
  );
}

export default MapProvidersSection;
