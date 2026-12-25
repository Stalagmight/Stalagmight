import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../common/Button';
import { PlusIcon, TrashIcon } from '../../common/icons';
import { ProviderIcon, providerIconKind } from './ProviderIcon';
import { EndpointFields, KeyField, NameField } from './ProviderFields';
import { ProviderTest, type TestOrigin } from './ProviderTest';
import { ProviderCache } from './ProviderCache';
import {
  customProviderProblem,
  providerCacheLimit,
  providerHost,
  type ProviderProblem,
} from '../../../utils/mapProviders';
import type { CustomTileProviderConfig, ImageryPresetInfo, TileProviderInfo } from '../../../types/tile';

/** Which field a problem belongs to, so its message sits under that field. */
const PROBLEM_FIELD: Record<Exclude<ProviderProblem, 'no_token'>, 'name' | 'url' | 'key'> = {
  missing_name: 'name',
  missing_url: 'url',
  bad_scheme: 'url',
  missing_placeholders: 'url',
  missing_key: 'key',
};

function StatusPill({ children, testId, title }: { children: string; testId: string; title?: string | undefined }) {
  return (
    <span className="shrink-0 rounded bg-warning-10 px-1.5 py-0.5 text-xs text-warning-text" title={title} data-testid={testId}>
      {children}
    </span>
  );
}

interface PanelBase {
  presets: readonly ImageryPresetInfo[] | null;
  /** `cache.tile_cache_enabled`. */
  cacheOn: boolean;
  /** `cache.tile_ttl_days`. */
  globalDays: number;
}

function Header({
  kind,
  name,
  subtitle,
  pill,
}: {
  kind: ReturnType<typeof providerIconKind>;
  name: string;
  subtitle: string;
  pill?: { text: string; title?: string | undefined; testId: string } | null;
}) {
  return (
    <div className="flex items-start gap-3">
      <ProviderIcon kind={kind} size={28} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-text-primary" data-testid="map-provider-panel-name">
          {name}
        </p>
        <p className="truncate text-xs text-text-secondary" data-testid="map-provider-panel-kind">
          {subtitle}
        </p>
      </div>
      {pill && (
        <StatusPill testId={pill.testId} title={pill.title}>
          {pill.text}
        </StatusPill>
      )}
    </div>
  );
}

/**
 * A built-in provider: what it is, whether this build can use it, the credit
 * it draws with, and its cache. Nothing to edit: its key is the app's.
 */
export function BuiltinProviderPanel({
  info,
  presets,
  cacheOn,
  globalDays,
  onAddOwnKey,
}: PanelBase & {
  info: TileProviderInfo;
  /** Add this service as a provider of the user's own, with their key. */
  onAddOwnKey: ((preset: ImageryPresetInfo) => void) | null;
}) {
  const { t } = useTranslation();
  const preset = presets?.find((p) => p.id === info.service) ?? null;
  const serviceName = preset?.name ?? info.display_label;
  return (
    <div className="space-y-3" data-testid={`map-provider-panel-${info.name}`}>
      <Header
        kind={providerIconKind(info.service)}
        name={info.display_label}
        subtitle={t('settings.map.providers.panel.builtIn')}
        pill={
          info.available
            ? null
            : {
                text: t('settings.map.providers.unavailable'),
                title: info.problem ? t(`settings.map.providers.problems.${info.problem}`, { service: serviceName }) : undefined,
                testId: `map-provider-status-${info.name}`,
              }
        }
      />
      {!info.available && (
        <div className="space-y-2 rounded border border-warning-20 bg-warning-10 p-3 text-sm" data-testid="map-provider-unavailable">
          <p className="text-text-primary">{t('settings.map.providers.panel.noKey', { service: serviceName })}</p>
          {preset && onAddOwnKey && (
            <Button
              variant="secondary"
              size="sm"
              icon={<PlusIcon />}
              onClick={() => onAddOwnKey(preset)}
              data-testid="map-provider-add-own-key"
            >
              {t('settings.map.providers.panel.addOwnKey', { service: serviceName })}
            </Button>
          )}
        </div>
      )}
      <p className="text-xs text-text-secondary" data-testid="map-provider-credit">
        {t('settings.map.providers.panel.credit', { credit: info.attribution })}
      </p>
      <ProviderCache
        providerId={info.name}
        serviceName={serviceName}
        limit={{ days: info.cache_limit_days, headerBound: info.cache_header_bound }}
        termsUrl={preset?.terms_url}
        cacheOn={cacheOn}
        globalDays={globalDays}
      />
    </div>
  );
}

/**
 * One of the user's providers: a known service with their key (a preset) or a
 * custom endpoint. Every edit goes to the Settings draft at once.
 */
export function CustomProviderPanel({
  entry,
  presets,
  cacheOn,
  globalDays,
  testOrigin,
  onChange,
  onRemove,
}: PanelBase & {
  entry: CustomTileProviderConfig;
  testOrigin: TestOrigin;
  onChange: (patch: Partial<CustomTileProviderConfig>) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  // A field's problem is shown once it has been edited (or Test was refused):
  // a just-added provider is not wrong, only unfinished.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const preset = entry.preset ? (presets?.find((p) => p.id === entry.preset) ?? null) : null;
  const problem = customProviderProblem(entry);
  const problemText = problem ? t(`settings.map.providers.problems.${problem}`) : null;
  const problemField = problem && problem !== 'no_token' ? PROBLEM_FIELD[problem] : null;
  const fieldError = (field: 'name' | 'url' | 'key') => (problemField === field && touched.has(field) ? problemText : null);
  // Until the problem sits under the field it belongs to, say it here.
  const nextStep = problem && !(problemField && touched.has(problemField)) ? problemText : null;
  const edit = (field: 'name' | 'url' | 'key' | null) => (patch: Partial<CustomTileProviderConfig>) => {
    if (field) setTouched((prev) => (prev.has(field) ? prev : new Set(prev).add(field)));
    onChange(patch);
  };
  const host = providerHost(entry.url_template);
  const subtitle = preset
    ? t('settings.map.providers.panel.ownKey', { service: preset.name })
    : host
      ? t('settings.map.providers.panel.endpointAt', { host })
      : t('settings.map.providers.panel.endpoint');

  return (
    <div className="space-y-3" data-testid={`map-provider-panel-${entry.id}`}>
      <Header
        kind={providerIconKind(entry.preset)}
        name={entry.name || t('settings.map.providers.panel.unnamed')}
        subtitle={subtitle}
        pill={problem ? { text: t('settings.map.providers.incomplete'), title: problemText ?? undefined, testId: `map-provider-status-${entry.id}` } : null}
      />
      {nextStep && (
        <p className="text-xs text-text-secondary" data-testid="map-provider-next-step">
          {nextStep}
        </p>
      )}

      <NameField entry={entry} onChange={edit('name')} error={fieldError('name')} />
      {preset ? (
        <>
          <KeyField
            entry={entry}
            onChange={edit('key')}
            error={fieldError('key')}
            help={t('settings.map.providers.panel.keyHelp', { host: host || preset.endpoint })}
            keyUrl={preset.key_url}
            serviceName={preset.name}
          />
          <p className="text-xs text-text-secondary" data-testid="map-provider-preset-endpoint">
            {t('settings.map.providers.panel.presetEndpoint', { host: host || preset.endpoint, service: preset.name })}
          </p>
        </>
      ) : (
        <>
          <EndpointFields entry={entry} onChange={edit('url')} error={fieldError('url')} />
          <KeyField entry={entry} onChange={edit('key')} error={fieldError('key')} help={t('settings.map.providers.editor.key.help')} />
        </>
      )}

      <ProviderTest entry={entry} origin={testOrigin} blockedReason={problemText} />

      <ProviderCache
        providerId={entry.id}
        serviceName={preset?.name ?? null}
        limit={providerCacheLimit(entry, presets)}
        termsUrl={preset?.terms_url}
        cacheOn={cacheOn}
        globalDays={globalDays}
        entry={entry}
        onChange={onChange}
      />

      <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
        <span className="text-xs text-text-secondary">{t('settings.map.providers.unsaved')}</span>
        <Button
          variant="ghost"
          size="sm"
          icon={<TrashIcon />}
          onClick={onRemove}
          aria-label={t('settings.map.providers.removeAria', { name: entry.name || entry.id })}
          data-testid="map-provider-remove"
        >
          {t('settings.map.providers.remove')}
        </Button>
      </div>
    </div>
  );
}
