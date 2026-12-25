import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { openUrl } from '@tauri-apps/plugin-opener';
import { DialogWrapper } from '../DialogWrapper';
import { Button, IconButton } from '../../common/Button';
import { Select } from '../../common/Select';
import { EyeIcon, EyeOffIcon } from '../../common/icons';
import { invokeIpc, getErrorMessage } from '../../../utils/ipc';
import {
  customProviderProblem,
  hasInlineCredential,
  MAX_CUSTOM_ZOOM,
  PROVIDER_TEMPLATES,
  type ProviderProblem,
  type ProviderTemplate,
  sendsKeyInClear,
} from '../../../utils/mapProviders';
import type { CustomTileProviderConfig, TileProviderTestResult } from '../../../types/tile';

const BLANK_TEMPLATE: ProviderTemplate = PROVIDER_TEMPLATES.find((p) => p.id === 'blank') as ProviderTemplate;

/** Which field a problem belongs to, so its message sits under that field. */
const PROBLEM_FIELD: Record<Exclude<ProviderProblem, 'no_token'>, 'name' | 'url' | 'key'> = {
  missing_name: 'name',
  missing_url: 'url',
  bad_scheme: 'url',
  missing_placeholders: 'url',
  missing_key: 'key',
};

const FIELD_CLASS =
  'px-2 py-1 bg-panel border border-border rounded text-sm placeholder:text-text-tertiary focus:outline-none focus:ring-1 focus:ring-accent';
const INPUT_CLASS = `w-full ${FIELD_CLASS}`;

/** Where Test asks for a tile, and what that place is. */
export interface TestOrigin {
  latitude: number;
  longitude: number;
  /** `project`: the open project's zero datum; `origin`: the satellite GPS origin. */
  source: 'project' | 'origin';
}

type TestState =
  | { kind: 'idle' }
  | { kind: 'testing' }
  | { kind: 'done'; result: TileProviderTestResult; previewUrl: string | null }
  | { kind: 'failed'; message: string };

export interface MapProviderEditorProps {
  /** The entry to edit; a new one arrives blank, with its id already minted. */
  initial: CustomTileProviderConfig;
  /** `true` when adding: offers the templates and "use this provider". */
  isNew: boolean;
  /** Where the Test button asks for a tile (the project's location, else the GPS origin). */
  testOrigin: TestOrigin;
  onCancel: () => void;
  /** `useNow`: also select the provider for satellite imagery. */
  onSave: (entry: CustomTileProviderConfig, useNow: boolean) => void;
}

function Field({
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
  help?: string;
  error?: string | null;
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
 * A zoom level box. It keeps what is typed and only commits (clamped to
 * `min`..`max`) on blur or Enter: clamping each keystroke turned "18" typed
 * over a lowest level of 5 into 5, then 24.
 */
function ZoomInput({
  id,
  value,
  min,
  max,
  onCommit,
  ariaLabel,
  testId,
}: {
  id?: string;
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
  ariaLabel: string;
  testId: string;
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
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') commit();
      }}
      className={`${FIELD_CLASS} w-16 text-right`}
      aria-label={ariaLabel}
      data-testid={testId}
    />
  );
}

/** `null` for an empty optional field, so "cleared" round-trips as "unset". */
function optional(value: string): string | null {
  return value.trim() === '' ? null : value;
}

/**
 * Add or edit one user-defined imagery provider (`map.custom_providers`).
 *
 * Nothing here is saved: Add/Done hands the entry to the Settings draft, and
 * the Settings dialog's own Save persists it, like every other setting. Test
 * runs the entry as typed against the backend, so a typo shows up before the
 * user leaves the form.
 */
export function MapProviderEditor({ initial, isNew, testOrigin, onCancel, onSave }: MapProviderEditorProps) {
  const { t } = useTranslation();
  const idBase = useId();
  const [entry, setEntry] = useState<CustomTileProviderConfig>(initial);
  const [templateId, setTemplateId] = useState<ProviderTemplate['id']>('blank');
  const [licenseConfirmed, setLicenseConfirmed] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [useNow, setUseNow] = useState(true);
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [advancedOpen, setAdvancedOpen] = useState(
    !!(initial.attribution_notice || initial.attribution_url || initial.service_info_url || initial.tilemap_url_template),
  );
  const [test, setTest] = useState<TestState>({ kind: 'idle' });
  const testRun = useRef(0);

  const template = PROVIDER_TEMPLATES.find((p) => p.id === templateId) ?? BLANK_TEMPLATE;
  const needsLicense = isNew && template.licensor !== null;
  const problem = customProviderProblem(entry);
  const problemText = problem ? t(`settings.map.providers.problems.${problem}`) : null;
  const blockedReason = problemText ?? (needsLicense && !licenseConfirmed ? t('settings.map.providers.editor.confirmLicenseFirst') : null);
  const dirty = JSON.stringify(entry) !== JSON.stringify(initial);
  const urlWarnings = [
    ...(hasInlineCredential(entry.url_template) ? [t('settings.map.providers.editor.url.inlineKey')] : []),
    ...(sendsKeyInClear(entry) ? [t('settings.map.providers.editor.url.cleartextKey')] : []),
  ];

  // A preview Blob URL outlives nothing: drop it with the result it belongs to.
  const previewUrl = test.kind === 'done' ? test.previewUrl : null;
  useEffect(() => {
    if (!previewUrl) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);
  // A Test still running when the form closes must not mint a Blob URL that
  // nothing would revoke: its answer no longer belongs to any run.
  useEffect(() => () => {
    testRun.current += 1;
  }, []);

  /** Edit one field. The last test result no longer describes the entry. */
  const update = (patch: Partial<CustomTileProviderConfig>, field?: string) => {
    setEntry((prev) => ({ ...prev, ...patch }));
    if (field) setTouched((prev) => (prev.has(field) ? prev : new Set(prev).add(field)));
    testRun.current += 1;
    setTest({ kind: 'idle' });
  };

  const applyTemplate = (id: string) => {
    const next = PROVIDER_TEMPLATES.find((p) => p.id === id);
    if (!next) return;
    setTemplateId(next.id);
    setLicenseConfirmed(false);
    setEntry({ ...next.fields, id: entry.id });
    setTouched(new Set());
    setAdvancedOpen(next.id !== 'blank');
    testRun.current += 1;
    setTest({ kind: 'idle' });
  };

  const fieldError = (field: 'name' | 'url' | 'key') =>
    problem && problem !== 'no_token' && PROBLEM_FIELD[problem] === field && touched.has(field) ? problemText : null;

  const runTest = async () => {
    const run = ++testRun.current;
    setTest({ kind: 'testing' });
    try {
      const result = await invokeIpc<TileProviderTestResult>(
        'test_tile_provider',
        { provider: entry, latitude: testOrigin.latitude, longitude: testOrigin.longitude },
        { purpose: 'test a map imagery provider' },
      );
      if (run !== testRun.current) return;
      const url =
        result.ok && result.image
          ? URL.createObjectURL(new Blob([new Uint8Array(result.image)], { type: result.content_type ?? 'image/png' }))
          : null;
      setTest({ kind: 'done', result, previewUrl: url });
    } catch (e) {
      if (run !== testRun.current) return;
      setTest({ kind: 'failed', message: getErrorMessage(e) });
    }
  };

  const save = () => {
    if (blockedReason) {
      setTouched(new Set(['name', 'url', 'key']));
      return;
    }
    onSave(
      {
        ...entry,
        name: entry.name.trim(),
        url_template: entry.url_template.trim(),
        api_key: entry.api_key.trim(),
        attribution: entry.attribution.trim(),
      },
      isNew && useNow,
    );
  };

  const openTerms = (e: MouseEvent<HTMLAnchorElement>, url: string) => {
    e.preventDefault();
    void openUrl(url).catch((err: unknown) => console.error('[MapProviderEditor] could not open the link:', err));
  };

  const tileSizeOptions = useMemo(
    () => [256, 512].map((size) => ({ value: String(size), label: t('settings.map.providers.editor.tileSize.option', { size }) })),
    [t],
  );
  const templateOptions = useMemo(
    () => PROVIDER_TEMPLATES.map((p) => ({ value: p.id, label: t(p.labelKey) })),
    [t],
  );

  const ids = {
    name: `${idBase}-name`,
    url: `${idBase}-url`,
    key: `${idBase}-key`,
    attribution: `${idBase}-attribution`,
    notice: `${idBase}-notice`,
    noticeUrl: `${idBase}-notice-url`,
    serviceInfo: `${idBase}-service-info`,
    tilemap: `${idBase}-tilemap`,
    minZoom: `${idBase}-min-zoom`,
  };

  return (
    <DialogWrapper
      title={t(isNew ? 'settings.map.providers.editor.titleAdd' : 'settings.map.providers.editor.titleEdit')}
      onClose={onCancel}
      isDirty={dirty}
      size="lg"
      data-testid="map-provider-editor"
    >
      {({ requestClose }) => (
        <div className="space-y-4">
          {isNew && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-4">
                <span className="text-sm font-medium text-text-primary">{t('settings.map.providers.templates.label')}</span>
                <Select
                  value={templateId}
                  onChange={applyTemplate}
                  options={templateOptions}
                  className="w-56"
                  aria-label={t('settings.map.providers.templates.aria')}
                  data-testid="map-provider-template"
                />
              </div>
              {needsLicense && template.licensor && (
                <div className="p-3 bg-warning-10 border border-warning-20 rounded text-sm space-y-2" data-testid="map-provider-license">
                  <p className="text-text-primary">
                    {template.licenseKey && t(template.licenseKey)}{' '}
                    {template.termsUrl && (
                      <a
                        href={template.termsUrl}
                        onClick={(e) => openTerms(e, template.termsUrl as string)}
                        className="text-accent hover:underline"
                        data-testid="map-provider-license-terms"
                      >
                        {t('settings.map.providers.license.terms', { licensor: template.licensor })}
                      </a>
                    )}
                  </p>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={licenseConfirmed}
                      onChange={(e) => setLicenseConfirmed(e.target.checked)}
                      className="rounded border-border"
                      data-testid="map-provider-license-confirm"
                    />
                    <span>{t('settings.map.providers.license.confirm', { licensor: template.licensor })}</span>
                  </label>
                </div>
              )}
            </div>
          )}

          <Field id={ids.name} label={t('settings.map.providers.editor.name.label')} error={fieldError('name')}>
            <input
              id={ids.name}
              type="text"
              value={entry.name}
              placeholder={t('settings.map.providers.editor.name.placeholder')}
              onChange={(e) => update({ name: e.target.value }, 'name')}
              className={INPUT_CLASS}
              autoComplete="off"
              data-testid="map-provider-name"
            />
          </Field>

          <Field
            id={ids.url}
            label={t('settings.map.providers.editor.url.label')}
            help={t('settings.map.providers.editor.url.help')}
            error={fieldError('url')}
            warnings={urlWarnings}
            warningTestId="map-provider-url-warning"
          >
            <input
              id={ids.url}
              type="url"
              value={entry.url_template}
              placeholder={t('settings.map.providers.editor.url.placeholder')}
              onChange={(e) => update({ url_template: e.target.value }, 'url')}
              className={`${INPUT_CLASS} font-mono text-xs`}
              autoComplete="off"
              spellCheck={false}
              data-testid="map-provider-url"
            />
          </Field>

          <Field
            id={ids.key}
            label={t('settings.map.providers.editor.key.label')}
            help={t('settings.map.providers.editor.key.help')}
            error={fieldError('key')}
          >
            <div className="flex items-center gap-1">
              <input
                id={ids.key}
                type={showKey ? 'text' : 'password'}
                value={entry.api_key}
                onChange={(e) => update({ api_key: e.target.value }, 'key')}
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
              onChange={(e) => update({ attribution: e.target.value })}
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
                onChange={(v) => update({ tile_size: Number(v) })}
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
                <ZoomInput
                  id={ids.minZoom}
                  value={entry.min_zoom}
                  min={0}
                  max={entry.max_zoom}
                  onCommit={(n) => update({ min_zoom: n })}
                  ariaLabel={t('settings.map.providers.editor.zoom.minAria')}
                  testId="map-provider-min-zoom"
                />
                <span className="text-text-secondary">{t('settings.map.providers.editor.zoom.to')}</span>
                <ZoomInput
                  value={entry.max_zoom}
                  min={entry.min_zoom}
                  max={MAX_CUSTOM_ZOOM}
                  onCommit={(n) => update({ max_zoom: n })}
                  ariaLabel={t('settings.map.providers.editor.zoom.maxAria')}
                  testId="map-provider-max-zoom"
                />
              </div>
              <p className="text-xs text-text-secondary">{t('settings.map.providers.editor.zoom.help')}</p>
            </div>
          </div>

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
                  onChange={(e) => update({ attribution_notice: optional(e.target.value) })}
                  className={INPUT_CLASS}
                  autoComplete="off"
                  data-testid="map-provider-notice"
                />
              </Field>
              <Field id={ids.noticeUrl} label={t('settings.map.providers.editor.noticeUrl.label')} help={t('settings.map.providers.editor.noticeUrl.help')}>
                <input
                  id={ids.noticeUrl}
                  type="url"
                  value={entry.attribution_url ?? ''}
                  onChange={(e) => update({ attribution_url: optional(e.target.value) })}
                  className={`${INPUT_CLASS} font-mono text-xs`}
                  autoComplete="off"
                  spellCheck={false}
                  data-testid="map-provider-notice-url"
                />
              </Field>
              <Field id={ids.serviceInfo} label={t('settings.map.providers.editor.serviceInfo.label')} help={t('settings.map.providers.editor.serviceInfo.help')}>
                <input
                  id={ids.serviceInfo}
                  type="url"
                  value={entry.service_info_url ?? ''}
                  onChange={(e) => update({ service_info_url: optional(e.target.value) })}
                  className={`${INPUT_CLASS} font-mono text-xs`}
                  autoComplete="off"
                  spellCheck={false}
                  data-testid="map-provider-service-info"
                />
              </Field>
              <Field id={ids.tilemap} label={t('settings.map.providers.editor.tilemap.label')} help={t('settings.map.providers.editor.tilemap.help')}>
                <input
                  id={ids.tilemap}
                  type="url"
                  value={entry.tilemap_url_template ?? ''}
                  onChange={(e) => update({ tilemap_url_template: optional(e.target.value) })}
                  className={`${INPUT_CLASS} font-mono text-xs`}
                  autoComplete="off"
                  spellCheck={false}
                  data-testid="map-provider-tilemap"
                />
              </Field>
            </div>
          </details>

          {isNew && (
            <label className="flex items-center gap-2 cursor-pointer text-sm">
              <input
                type="checkbox"
                checked={useNow}
                onChange={(e) => setUseNow(e.target.checked)}
                className="rounded border-border"
                data-testid="map-provider-use-now"
              />
              <span>{t('settings.map.providers.editor.useNow')}</span>
            </label>
          )}

          {/* Pinned to the bottom of the scrolling body, with the last Test
              result above the buttons: the form is taller than most windows,
              and a result that landed below the fold looked like no answer. */}
          <div className="sticky -bottom-4 -mx-4 -mb-4 space-y-3 border-t border-border bg-panel px-4 py-3" data-testid="map-provider-footer">
            <TestOutcome state={test} name={entry.name} origin={testOrigin} />

            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" onClick={requestClose} data-testid="map-provider-cancel">
                {t('settings.map.providers.editor.cancel')}
              </Button>
              <Button
                variant="secondary"
                onClick={() => void runTest()}
                disabled={!!blockedReason || test.kind === 'testing'}
                title={blockedReason ?? undefined}
                data-testid="map-provider-test"
              >
                {test.kind === 'testing' ? t('settings.map.providers.editor.testing') : t('settings.map.providers.editor.test')}
              </Button>
              <Button
                variant="primary"
                onClick={save}
                disabled={!!blockedReason}
                title={blockedReason ?? undefined}
                data-testid="map-provider-save"
              >
                {t(isNew ? 'settings.map.providers.editor.saveAdd' : 'settings.map.providers.editor.saveEdit')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </DialogWrapper>
  );
}

/** What the last Test found, with the tile it fetched when there was one. */
function TestOutcome({
  state,
  name,
  origin,
}: {
  state: TestState;
  name: string;
  origin: TestOrigin;
}) {
  const { t } = useTranslation();
  if (state.kind === 'idle' || state.kind === 'testing') return null;
  if (state.kind === 'failed') {
    return (
      <p role="alert" className="text-sm text-error" data-testid="map-provider-test-result">
        {t('settings.map.providers.editor.testResult.failed', { message: state.message })}
      </p>
    );
  }
  const { result, previewUrl } = state;
  const known = ['ok', 'denied', 'not_found', 'rate_limited', 'http_error', 'unreachable', 'not_image'];
  const message = known.includes(result.code)
    ? t(`settings.map.providers.editor.testResult.${result.code}`, { status: result.status ?? '' })
    : t(`settings.map.providers.problems.${result.code}`, {
        defaultValue: t('settings.map.providers.editor.testResult.http_error', { status: result.status ?? '' }),
      });
  return (
    <div
      className={`flex items-start gap-3 rounded border p-2 text-sm ${result.ok ? 'border-success-20 bg-success-10' : 'border-error-20 bg-error-10'}`}
      data-testid="map-provider-test-result"
      data-code={result.code}
    >
      {previewUrl && (
        <img
          src={previewUrl}
          alt={t('settings.map.providers.editor.previewAlt', { name })}
          className="h-24 w-24 shrink-0 rounded border border-border object-cover"
          data-testid="map-provider-test-preview"
        />
      )}
      <div className="space-y-1">
        <p className={result.ok ? 'text-text-primary' : 'text-error'}>{message}</p>
        <p className="text-xs text-text-secondary">
          {t('settings.map.providers.editor.testAt', {
            z: result.z,
            latitude: origin.latitude.toFixed(4),
            longitude: origin.longitude.toFixed(4),
            where: t(`settings.map.providers.editor.testWhere.${origin.source}`),
          })}
        </p>
      </div>
    </div>
  );
}

export default MapProviderEditor;
