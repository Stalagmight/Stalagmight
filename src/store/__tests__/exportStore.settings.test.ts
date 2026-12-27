/**
 * Settings > Export decides what a map image export starts with.
 *
 * Driven through `projectStore`'s config actions rather than `applySettings`
 * alone: the settings are worth nothing if a config can enter the store without
 * reaching the export options.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
  getErrorMessage: (e: unknown) => String(e),
}));

import { defaultConfig, type Config, type ExportConfig } from '../../types/config';
import { DISPLAY_DEFAULTS } from '../displaySelectors';
import { DEFAULT_IMAGE_OPTIONS, useExportStore } from '../exportStore';
import { useProjectStore } from '../projectStore';
import { useUIStore } from '../uiStore';

const withExport = (overrides: Partial<ExportConfig>): Config => ({
  ...defaultConfig,
  export: { ...defaultConfig.export, ...overrides },
});
const PDF_600_NO_LABELS = withExport({
  default_image_format: 'pdf',
  default_dpi: 600,
  default_include_labels: false,
});
const options = () => useExportStore.getState().imageOptions;
const initialProjectState = useProjectStore.getState();
const initialExportState = useExportStore.getState();

/** What the backend holds: `update_config` writes it, `get_config` reads it back. */
let stored: Config;

beforeEach(() => {
  stored = defaultConfig;
  invokeIpcMock.mockReset();
  invokeIpcMock.mockImplementation(async (command: string, args?: { config?: Config }) => {
    if (command === 'get_config') return stored;
    if (command === 'update_config' && args?.config) stored = args.config;
    if (command === 'close_project') return { success: true };
    return undefined;
  });
  useExportStore.setState(initialExportState, true);
});

afterEach(() => {
  useProjectStore.setState(initialProjectState, true);
});

describe('Settings > Export reaches the export options', () => {
  it('ships as the backend default export', async () => {
    await useProjectStore.getState().loadConfig();
    expect(options()).toEqual(DEFAULT_IMAGE_OPTIONS);
  });

  it.each([
    ['the config loaded at startup', async () => { stored = PDF_600_NO_LABELS; await useProjectStore.getState().loadConfig(); }],
    ['a Settings save', async () => { await useProjectStore.getState().updateConfig(PDF_600_NO_LABELS); }],
    ['a config reloaded from disk', async () => { useProjectStore.getState().setConfig(PDF_600_NO_LABELS); }],
  ])('from %s', async (_name, take) => {
    await take();
    const expected = { ...DEFAULT_IMAGE_OPTIONS, format: 'pdf', dpi: 600, show_penetration_labels: false };
    expect(options()).toEqual(expected);
    expect(useExportStore.getState().imageDefaults).toEqual(expected);
  });

  it('keeps an option already changed for the open project, and moves the others', async () => {
    useExportStore.getState().setImageOptions({ ...options(), format: 'svg', branching_threshold: 7, show_line_names: true });

    await useProjectStore.getState().updateConfig(PDF_600_NO_LABELS);

    expect(options()).toEqual({
      ...DEFAULT_IMAGE_OPTIONS,
      format: 'svg',
      dpi: 600,
      show_penetration_labels: false,
      branching_threshold: 7,
      show_line_names: true,
    });
  });

  it.each([
    ['a default passes through its value', async () => {
      useExportStore.getState().setImageOptions({ ...options(), format: 'svg' });
      await useProjectStore.getState().updateConfig(withExport({ default_image_format: 'svg' }));
    }, 'svg'],
    ['it was picked back to the default', async () => {
      useExportStore.getState().setImageOptions({ ...options(), format: 'svg' });
      useExportStore.getState().setImageOptions({ ...options(), format: 'png' });
    }, 'png'],
  ])('keeps a changed option even when %s', async (_name, change, kept) => {
    await change();
    await useProjectStore.getState().updateConfig(PDF_600_NO_LABELS);
    expect(options()).toMatchObject({ format: kept, dpi: 600 });

    // The next project starts clean.
    useExportStore.getState().reset();
    await useProjectStore.getState().updateConfig(withExport({ default_image_format: 'svg' }));
    expect(options()).toMatchObject({ format: 'svg', dpi: 300 });
  });

  it('leaves the options untouched when some other setting is saved', async () => {
    await useProjectStore.getState().updateConfig(PDF_600_NO_LABELS);
    const before = options();

    await useProjectStore.getState().updateConfig({
      ...PDF_600_NO_LABELS,
      general: { ...PDF_600_NO_LABELS.general, auto_save: false },
    });

    // Identity, not equality: a new object makes the preview render again.
    expect(options()).toBe(before);
  });

  it.each([
    ['opening another project', async () => {
      useUIStore.getState().applyDisplaySettings({ ...DISPLAY_DEFAULTS, geometryMode: 'measured', hiddenSections: [] });
    }],
    ['closing the project', async () => { await useProjectStore.getState().closeProject(); }],
  ])('%s goes back to the settings, not to the shipped options', async (_name, leave) => {
    await useProjectStore.getState().updateConfig(PDF_600_NO_LABELS);
    useExportStore.getState().setImageOptions({ ...options(), format: 'svg', dpi: 72, branching_threshold: 9 });

    await leave();

    expect(options()).toEqual({ ...DEFAULT_IMAGE_OPTIONS, format: 'pdf', dpi: 600, show_penetration_labels: false });
  });

  it('falls back to PNG for a format no export screen offers', () => {
    useProjectStore.getState().setConfig(withExport({ default_image_format: 'bmp', default_dpi: 150 }));
    expect(options()).toMatchObject({ format: 'png', dpi: 150 });
  });
});
