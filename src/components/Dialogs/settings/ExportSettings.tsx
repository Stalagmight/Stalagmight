import { useEffect, useRef, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Toggle } from '../../common/Toggle';
import { Select } from '../../common/Select';
import { SettingsSection } from './SettingsSection';
import { SettingRow } from './SettingRow';
import { useExportStore } from '../../../store/exportStore';
import { resolutionOptions } from '../../../utils/exportOptions';
import { getPanelId, getTabId } from '../SettingsSidebar';
import type { SettingsCategoryProps } from './types';
import { isFieldChanged, createNumericHandler, createToggleHandler, createSelectHandler, parseIntRadix10 } from './types';
import { defaultConfig } from '../../../types/config';

/**
 * Export settings category content: what a map image export starts with.
 * `exportStore.applySettings` hands these to both export screens.
 */
export function ExportSettings({
  config,
  onChange,
  changedFields,
  onValidationError,
  panelIdBase,
}: SettingsCategoryProps) {
  const { t } = useTranslation();
  // Validation state
  const hasErrorRef = useRef(false);

  // Validate on mount and when config changes
  useEffect(() => {
    const errors: string[] = [];

    // Validate DPI
    if (config.export.default_dpi < 72 || config.export.default_dpi > 1200) {
      errors.push(t('settings.export.validation.dpi'));
    }

    const hasError = errors.length > 0;
    if (hasError !== hasErrorRef.current) {
      hasErrorRef.current = hasError;
      onValidationError('export', hasError);
    }
  }, [config.export, onValidationError, t]);

  const imageFormatOptions = useMemo(() => [
    { value: 'png', label: t('settings.export.format.options.png') },
    { value: 'svg', label: t('settings.export.format.options.svg') },
    { value: 'pdf', label: t('settings.export.format.options.pdf') },
  ], [t]);

  const savedDpi = useExportStore((s) => s.imageDefaults.dpi);
  const dpiOptions = useMemo(
    () => resolutionOptions(t, config.export.default_dpi, savedDpi),
    [t, config.export.default_dpi, savedDpi],
  );

  const handleFormatChange = createSelectHandler(onChange,
    (v) => ({ export: { ...config.export, default_image_format: v } }));
  const handleDpiChange = createNumericHandler(onChange,
    (n) => ({ export: { ...config.export, default_dpi: n } }), parseIntRadix10);
  const handleIncludeLabelsChange = createToggleHandler(onChange,
    (v) => ({ export: { ...config.export, default_include_labels: v } }));

  return (
    <div
      role="tabpanel"
      id={getPanelId(panelIdBase, 'export')}
      aria-labelledby={getTabId(panelIdBase, 'export')}
      data-testid="settings-panel-export"
    >
      <h2 className="text-lg font-medium mb-4">{t('settings.export.title')}</h2>

      <SettingsSection title={t('settings.export.sections.imageFormat')} data-testid="section-image-format">
        <SettingRow
          label={t('settings.export.format.label')}
          helpText={t('settings.export.format.help')}
          isChanged={isFieldChanged(changedFields, 'export.default_image_format')}
          onReset={() => onChange({ export: { ...config.export, default_image_format: defaultConfig.export.default_image_format } })}
          isDefault={config.export.default_image_format === defaultConfig.export.default_image_format}
          data-testid="setting-image-format"
        >
          <Select
            value={config.export.default_image_format}
            onChange={handleFormatChange}
            options={imageFormatOptions}
            className="w-32"
            aria-label={t('settings.export.format.aria')}
            data-testid="select-image-format"
          />
        </SettingRow>

        <SettingRow
          label={t('settings.export.dpi.label')}
          helpText={t('settings.export.dpi.help')}
          isChanged={isFieldChanged(changedFields, 'export.default_dpi')}
          onReset={() => onChange({ export: { ...config.export, default_dpi: defaultConfig.export.default_dpi } })}
          isDefault={config.export.default_dpi === defaultConfig.export.default_dpi}
          data-testid="setting-dpi"
        >
          <Select
            value={String(config.export.default_dpi)}
            onChange={handleDpiChange}
            options={dpiOptions}
            className="w-48"
            aria-label={t('settings.export.dpi.aria')}
            data-testid="select-dpi"
          />
        </SettingRow>
      </SettingsSection>

      <SettingsSection title={t('settings.export.sections.labels')} data-testid="section-default-labels">
        <SettingRow
          label={t('settings.export.labels.penetration.label')}
          helpText={t('settings.export.labels.penetration.help')}
          isChanged={isFieldChanged(changedFields, 'export.default_include_labels')}
          onReset={() => onChange({ export: { ...config.export, default_include_labels: defaultConfig.export.default_include_labels } })}
          isDefault={config.export.default_include_labels === defaultConfig.export.default_include_labels}
          data-testid="setting-include-labels"
        >
          <Toggle
            checked={config.export.default_include_labels}
            onChange={handleIncludeLabelsChange}
            aria-label={t('settings.export.labels.penetration.aria')}
            data-testid="toggle-include-labels"
          />
        </SettingRow>
      </SettingsSection>
    </div>
  );
}
