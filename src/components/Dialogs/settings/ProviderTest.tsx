import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../common/Button';
import { invokeIpc, getErrorMessage } from '../../../utils/ipc';
import type { CustomTileProviderConfig, TileProviderTestResult } from '../../../types/tile';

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

/**
 * Test one of the user's providers as it stands in the Settings draft: fetch
 * one tile from it (nothing cached, no tile counted), so a typo or a refused
 * key shows up before Save. Any edit to the entry clears the last result, as
 * it no longer describes it.
 */
export function ProviderTest({
  entry,
  origin,
  blockedReason,
}: {
  entry: CustomTileProviderConfig;
  origin: TestOrigin;
  /** Why the entry cannot be tested yet, or `null`. */
  blockedReason: string | null;
}) {
  const { t } = useTranslation();
  const [test, setTest] = useState<TestState>({ kind: 'idle' });
  const testRun = useRef(0);
  // What the Test fetched with: how long the tiles are cached does not change
  // what the provider answers, so editing it keeps the result.
  const fingerprint = JSON.stringify({ ...entry, cache_enabled: null, cache_ttl_days: null });

  useEffect(() => {
    testRun.current += 1;
    setTest({ kind: 'idle' });
  }, [fingerprint]);

  // A preview Blob URL outlives nothing: drop it with the result it belongs to.
  const previewUrl = test.kind === 'done' ? test.previewUrl : null;
  useEffect(() => {
    if (!previewUrl) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);
  // A Test still running when the panel goes must not mint a Blob URL that
  // nothing would revoke: its answer no longer belongs to any run.
  useEffect(() => () => {
    testRun.current += 1;
  }, []);

  const runTest = async () => {
    const run = ++testRun.current;
    setTest({ kind: 'testing' });
    try {
      const result = await invokeIpc<TileProviderTestResult>(
        'test_tile_provider',
        { provider: entry, latitude: origin.latitude, longitude: origin.longitude },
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

  return (
    <div className="space-y-2">
      <Button
        variant="secondary"
        size="sm"
        onClick={() => void runTest()}
        disabled={!!blockedReason || test.kind === 'testing'}
        title={blockedReason ?? undefined}
        data-testid="map-provider-test"
      >
        {test.kind === 'testing' ? t('settings.map.providers.editor.testing') : t('settings.map.providers.editor.test')}
      </Button>
      <TestOutcome state={test} name={entry.name} origin={origin} />
    </div>
  );
}

/** What the last Test found, with the tile it fetched when there was one. */
function TestOutcome({ state, name, origin }: { state: TestState; name: string; origin: TestOrigin }) {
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
