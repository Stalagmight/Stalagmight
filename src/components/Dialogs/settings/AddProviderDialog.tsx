import { useTranslation } from 'react-i18next';
import { DialogWrapper } from '../DialogWrapper';
import { ProviderIcon, providerIconKind } from './ProviderIcon';
import type { ImageryPresetInfo } from '../../../types/tile';

/** What the user picked: a known service's id, or a custom endpoint. */
export type ProviderChoice = { kind: 'preset'; preset: ImageryPresetInfo } | { kind: 'custom' };

/**
 * Add provider: pick a known service to use with your own key, or a custom
 * endpoint. Picking one adds it to the Settings draft and opens its settings.
 */
export function AddProviderDialog({
  presets,
  onPick,
  onCancel,
}: {
  /** The known services, or `null` while they load (only Custom endpoint is offered). */
  presets: readonly ImageryPresetInfo[] | null;
  onPick: (choice: ProviderChoice) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const card =
    'flex w-full items-start gap-3 rounded border border-border p-3 text-left hover:border-accent hover:bg-accent-5 focus:outline-none focus-visible:ring-1 focus-visible:ring-accent';
  return (
    <DialogWrapper title={t('settings.map.providers.addDialog.title')} onClose={onCancel} size="md" data-testid="map-provider-add-dialog">
      <div className="space-y-3">
        <p className="text-sm text-text-secondary">{t('settings.map.providers.addDialog.intro')}</p>
        <ul className="space-y-2">
          {(presets ?? []).map((preset) => (
            <li key={preset.id}>
              <button
                type="button"
                className={card}
                onClick={() => onPick({ kind: 'preset', preset })}
                data-testid={`map-provider-preset-${preset.id}`}
              >
                <ProviderIcon kind={providerIconKind(preset.id)} size={28} />
                <span className="min-w-0 space-y-0.5">
                  <span className="block text-sm font-medium text-text-primary">{preset.template.name}</span>
                  <span className="block text-xs text-text-secondary">
                    {t('settings.map.providers.addDialog.presetHelp', { service: preset.name })}
                  </span>
                  <span className="block font-mono text-xs text-text-secondary">{preset.endpoint.replace(/^https:\/\//, '')}</span>
                </span>
              </button>
            </li>
          ))}
          <li>
            <button type="button" className={card} onClick={() => onPick({ kind: 'custom' })} data-testid="map-provider-preset-custom">
              <ProviderIcon kind="custom" size={28} />
              <span className="min-w-0 space-y-0.5">
                <span className="block text-sm font-medium text-text-primary">{t('settings.map.providers.addDialog.custom')}</span>
                <span className="block text-xs text-text-secondary">{t('settings.map.providers.addDialog.customHelp')}</span>
              </span>
            </button>
          </li>
        </ul>
      </div>
    </DialogWrapper>
  );
}
