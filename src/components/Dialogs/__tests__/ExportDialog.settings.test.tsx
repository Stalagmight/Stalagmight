/** The Export dialog starts from Settings > Export, and keeps its own copy from there. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock('../../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ipc')>()),
  invokeIpc: vi.fn(async () => undefined),
}));

import '../../../i18n';
import ExportDialog from '../ExportDialog';
import { useExportStore } from '../../../store/exportStore';
import { useProjectStore } from '../../../store/projectStore';
import { defaultConfig, type ExportConfig } from '../../../types/config';

const initialExportState = useExportStore.getState();
const initialProjectState = useProjectStore.getState();

const saveExportSettings = (overrides: Partial<ExportConfig>) =>
  useProjectStore.getState().setConfig({ ...defaultConfig, export: { ...defaultConfig.export, ...overrides } });

async function openOnMapImage() {
  const view = render(<ExportDialog />);
  await userEvent.click(screen.getByTestId('export-type-image'));
  await userEvent.click(screen.getByTestId('export-labels-options-toggle'));
  return view;
}

beforeEach(() => {
  // The Select scrolls its trigger into view on open; jsdom has no scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn();
  useExportStore.setState(initialExportState, true);
});
afterEach(() => useProjectStore.setState(initialProjectState, true));

describe('ExportDialog', () => {
  it('opens with the saved resolution and labels', async () => {
    saveExportSettings({ default_dpi: 600, default_include_labels: false });
    await openOnMapImage();
    expect(screen.getByTestId('image-format-select')).toHaveTextContent('PNG');
    expect(screen.getByTestId('resolution-select')).toHaveTextContent('Print (600 DPI)');
    expect(screen.getByTestId('export-show-labels')).not.toBeChecked();
  });

  it('opens with the saved format', async () => {
    saveExportSettings({ default_image_format: 'svg' });
    await openOnMapImage();
    expect(screen.getByTestId('image-format-select')).toHaveTextContent('SVG');
    expect(screen.queryByTestId('resolution-select')).toBeNull();
  });

  it('names a saved resolution that is not on the menu, and offers it again after another pick', async () => {
    saveExportSettings({ default_dpi: 200 });
    await openOnMapImage();
    const resolution = screen.getByTestId('resolution-select');
    expect(resolution).toHaveTextContent('Custom (200 DPI)');

    await userEvent.click(resolution);
    await userEvent.click(screen.getByRole('option', { name: 'Low (72 DPI)' }));
    expect(resolution).toHaveTextContent('Low (72 DPI)');
    await userEvent.click(resolution);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Low (72 DPI)', 'Medium (150 DPI)', 'Custom (200 DPI)', 'High (300 DPI)', 'Print (600 DPI)',
    ]);
  });

  it('starts over from the settings each time, whatever was picked before or in Export mode', async () => {
    saveExportSettings({ default_include_labels: false });
    const store = useExportStore.getState();
    store.setImageOptions({ ...store.imageOptions, format: 'pdf', show_penetration_labels: true });

    const first = await openOnMapImage();
    expect(screen.getByTestId('image-format-select')).toHaveTextContent('PNG');
    await userEvent.click(screen.getByTestId('export-show-labels'));
    expect(screen.getByTestId('export-show-labels')).toBeChecked();
    first.unmount();

    await openOnMapImage();
    expect(screen.getByTestId('export-show-labels')).not.toBeChecked();
    expect(useExportStore.getState().imageOptions.format).toBe('pdf');
  });
});
