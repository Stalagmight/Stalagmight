import { useEffect, useId, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { openUrl } from '@tauri-apps/plugin-opener';
import { IconButton } from '../../common/Button';
import { Select } from '../../common/Select';
import { EyeIcon, EyeOffIcon } from '../../common/icons';
import { hasInlineCredential, MAX_CUSTOM_ZOOM, sendsKeyInClear } from '../../../utils/mapProviders';
import type { CustomTileProviderConfig } from '../../../types/tile';

/**
 * The form fields of a user's imagery provider (Settings > Map > Satellite):
 * the name and key every entry has, and the endpoint fields only a custom
 * endpoint shows. Every edit goes straight to the Settings draft through
 * `onChange`, so it is kept or dropped with the dialog's other changes.
 */

export const FIELD_CLASS =
  'px-2 py-1 bg-panel border border-border rounded text-sm placeholder:text-text-secondary focus:outline-none focus:ring-1 focus:ring-accent';
const INPUT_CLASS = `w-full ${FIELD_CLASS}`;

export function Field({
  id,
  label,
  help,
  error,
  warnings = [],
  warningTestId,
  children,
}: {
  id: string;
  label: string;
  help?: ReactNode;
  error?: string | null | undefined;
  /** Advice that does not block saving, shown under the help text. */
  warnings?: readonly string[];
  warningTestId?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium text-text-primary">
        {label}
      </label>
      {children}
      {error ? (
        <p role="alert" className="text-xs text-error" data-testid={`${id}-error`}>
          {error}
        </p>
      ) : (
        help && <p className="text-xs text-text-secondary">{help}</p>
      )}
      {warnings.map((warning) => (
        <p key={warning} className="text-xs text-warning-text" data-testid={warningTestId}>
          {warning}
        </p>
      ))}
    </div>
  );
}

/**
 * A whole-number box that keeps what is typed and only commits (clamped to
 * `min`..`max`) on blur or Enter: clamping each keystroke turned "18" typed
 * over a lowest zoom of 5 into 5, then 24.
 */
export function CommitNumberInput({
  id,
  value,
  min,
  max,
  onCommit,
  ariaLabel,
  testId,
  disabled,
}: {
  id?: string;
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
  ariaLabel: string;
  testId: string;
  disabled?: boolean;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number.parseInt(text, 10);
    const next = Number.isNaN(n) ? value : Math.max(min, Math.min(n, max));
    setText(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <input
      id={id}
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      value={text}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') commit();
      }}
      className={`${FIELD_CLASS} w-16 text-right disabled:opacity-50`}
      aria-label={ariaLabel}
      data-testid={testId}
    />
  );
}

/** `null` for an empty optional field, so "cleared" round-trips as "unset". */
function optional(value: string): string | null {
  return value.trim() === '' ? null : value;
}

/** Open a link in the system browser (the webview never navigates away). */
export function openExternal(e: MouseEvent<HTMLAnchorElement>, url: string) {
  e.preventDefault();
  void openUrl(url).catch((err: unknown) => console.error('[ProviderFields] could not open the link:', err));
}

interface EntryFieldProps {
  entry: CustomTileProviderConfig;
  onChange: (patch: Partial<CustomTileProviderConfig>) => void;
  /** The message for this field's problem, once the user has touched it. */
  error?: string | null | undefined;
}

export function NameField({ entry, onChange, error }: EntryFieldProps) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <Field id={id} label={t('settings.map.providers.editor.name.label')} error={error}>
      <input
        id={id}
        type="text"
        value={entry.name}
        placeholder={t('settings.map.providers.editor.name.placeholder')}
        onChange={(e) => onChange({ name: e.target.value })}
        className={INPUT_CLASS}
        autoComplete="off"
        data-testid="map-provider-name"
      />
    </Field>
  );
}

/**
 * The masked API key, with a Show toggle. `keyUrl` adds a "Get a key" link to
 * the service's own sign-up page.
 */
export function KeyField({
  entry,
  onChange,
  error,
  help,
  keyUrl,
  serviceName,
}: EntryFieldProps & { help: string; keyUrl?: string | undefined; serviceName?: string | undefined }) {
  const { t } = useTranslation();
  const id = useId();
  const [showKey, setShowKey] = useState(false);
  const label = t('settings.map.providers.editor.key.label');
  return (
    <Field
      id={id}
      label={label}
      error={error}
      help={
        <>
          {help}
          {keyUrl && serviceName && (
            <>
              {' '}
              <a
                href={keyUrl}
                onClick={(e) => openExternal(e, keyUrl)}
                className="text-accent hover:underline"
                data-testid="map-provider-key-link"
              >
                {t('settings.map.providers.panel.getKey', { service: serviceName })}
              </a>
            </>
          )}
        </>
      }
    >
      <div className="flex items-center gap-1">
        <input
          id={id}
          type={showKey ? 'text' : 'password'}
          value={entry.api_key}
          onChange={(e) => onChange({ api_key: e.target.value })}
          className={`${INPUT_CLASS} font-mono text-xs`}
          autoComplete="off"
          spellCheck={false}
          data-testid="map-provider-key"
        />
        <IconButton
          icon={showKey ? <EyeOffIcon /> : <EyeIcon />}
          size="sm"
          onClick={() => setShowKey((v) => !v)}
          aria-label={t(showKey ? 'settings.map.providers.editor.key.hide' : 'settings.map.providers.editor.key.show')}
          tooltip={t(showKey ? 'settings.map.providers.editor.key.hide' : 'settings.map.providers.editor.key.show')}
          aria-pressed={showKey}
          data-testid="map-provider-key-toggle"
        />
      </div>
    </Field>
  );
}

/**
 * The endpoint of a custom provider: its tile URL, credit, tile size, zoom
 * range and the ArcGIS extras. A preset never shows these: they are its
 * service's. `children` (the key field) goes above the collapsed extras, so
 * it never reads as one of them.
 */
export function EndpointFields({ entry, onChange, error, children }: EntryFieldProps & { children?: ReactNode }) {
  const { t } = useTranslation();
  const idBase = useId();
  const [advancedOpen, setAdvancedOpen] = useState(
    !!(entry.attribution_notice || entry.attribution_url || entry.service_info_url || entry.tilemap_url_template),
  );
  const urlWarnings = [
    ...(hasInlineCredential(entry.url_template) ? [t('settings.map.providers.editor.url.inlineKey')] : []),
    ...(sendsKeyInClear(entry) ? [t('settings.map.providers.editor.url.cleartextKey')] : []),
  ];
  const tileSizeOptions = useMemo(
    () => [256, 512].map((size) => ({ value: String(size), label: t('settings.map.providers.editor.tileSize.option', { size }) })),
    [t],
  );
  const ids = {
    url: `${idBase}-url`,
    attribution: `${idBase}-attribution`,
    notice: `${idBase}-notice`,
    noticeUrl: `${idBase}-notice-url`,
    serviceInfo: `${idBase}-service-info`,
    tilemap: `${idBase}-tilemap`,
    minZoom: `${idBase}-min-zoom`,
  };
  const optionalUrl = (
    id: string,
    field: 'attribution_url' | 'service_info_url' | 'tilemap_url_template',
    key: 'noticeUrl' | 'serviceInfo' | 'tilemap',
    testId: string,
  ) => (
    <Field id={id} label={t(`settings.map.providers.editor.${key}.label`)} help={t(`settings.map.providers.editor.${key}.help`)}>
      <input
        id={id}
        type="url"
        value={entry[field] ?? ''}
        onChange={(e) => onChange({ [field]: optional(e.target.value) })}
        className={`${INPUT_CLASS} font-mono text-xs`}
        autoComplete="off"
        spellCheck={false}
        data-testid={testId}
      />
    </Field>
  );

  return (
    <>
      <Field
        id={ids.url}
        label={t('settings.map.providers.editor.url.label')}
        help={t('settings.map.providers.editor.url.help')}
        error={error}
        warnings={urlWarnings}
        warningTestId="map-provider-url-warning"
      >
        <input
          id={ids.url}
          type="url"
          value={entry.url_template}
          placeholder={t('settings.map.providers.editor.url.placeholder')}
          onChange={(e) => onChange({ url_template: e.target.value })}
          className={`${INPUT_CLASS} font-mono text-xs`}
          autoComplete="off"
          spellCheck={false}
          data-testid="map-provider-url"
        />
      </Field>

      <Field
        id={ids.attribution}
        label={t('settings.map.providers.editor.attribution.label')}
        help={t('settings.map.providers.editor.attribution.help')}
      >
        <input
          id={ids.attribution}
          type="text"
          value={entry.attribution}
          placeholder={t('settings.map.providers.editor.attribution.placeholder')}
          onChange={(e) => onChange({ attribution: e.target.value })}
          className={INPUT_CLASS}
          autoComplete="off"
          data-testid="map-provider-attribution"
        />
      </Field>

      <div className="flex flex-wrap items-start gap-x-8 gap-y-3">
        <div className="space-y-1">
          <span className="block text-sm font-medium text-text-primary">{t('settings.map.providers.editor.tileSize.label')}</span>
          <Select
            value={String(entry.tile_size)}
            onChange={(v) => onChange({ tile_size: Number(v) })}
            options={tileSizeOptions}
            className="w-28"
            aria-label={t('settings.map.providers.editor.tileSize.aria')}
            data-testid="map-provider-tile-size"
          />
        </div>
        <div className="space-y-1 flex-1 min-w-[14rem]">
          <label htmlFor={ids.minZoom} className="block text-sm font-medium text-text-primary">
            {t('settings.map.providers.editor.zoom.label')}
          </label>
          <div className="flex items-center gap-2 text-sm">
            <CommitNumberInput
              id={ids.minZoom}
              value={entry.min_zoom}
              min={0}
              max={entry.max_zoom}
              onCommit={(n) => onChange({ min_zoom: n })}
              ariaLabel={t('settings.map.providers.editor.zoom.minAria')}
              testId="map-provider-min-zoom"
            />
            <span className="text-text-secondary">{t('settings.map.providers.editor.zoom.to')}</span>
            <CommitNumberInput
              value={entry.max_zoom}
              min={entry.min_zoom}
              max={MAX_CUSTOM_ZOOM}
              onCommit={(n) => onChange({ max_zoom: n })}
              ariaLabel={t('settings.map.providers.editor.zoom.maxAria')}
              testId="map-provider-max-zoom"
            />
          </div>
          <p className="text-xs text-text-secondary">{t('settings.map.providers.editor.zoom.help')}</p>
        </div>
      </div>

      {children}

      <details
        open={advancedOpen}
        onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
        className="rounded border border-border"
      >
        <summary className="cursor-pointer select-none px-3 py-1.5 text-sm font-medium" data-testid="map-provider-advanced">
          {t('settings.map.providers.editor.advanced')}
        </summary>
        <div className="space-y-3 px-3 pb-3 pt-1">
          <Field id={ids.notice} label={t('settings.map.providers.editor.notice.label')} help={t('settings.map.providers.editor.notice.help')}>
            <input
              id={ids.notice}
              type="text"
              value={entry.attribution_notice ?? ''}
              onChange={(e) => onChange({ attribution_notice: optional(e.target.value) })}
              className={INPUT_CLASS}
              autoComplete="off"
              data-testid="map-provider-notice"
            />
          </Field>
          {optionalUrl(ids.noticeUrl, 'attribution_url', 'noticeUrl', 'map-provider-notice-url')}
          {optionalUrl(ids.serviceInfo, 'service_info_url', 'serviceInfo', 'map-provider-service-info')}
          {optionalUrl(ids.tilemap, 'tilemap_url_template', 'tilemap', 'map-provider-tilemap')}
        </div>
      </details>
    </>
  );
}
