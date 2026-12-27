import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import '../../../i18n';
import { ExportSettings } from './ExportSettings';
import { defaultConfig, type ExportConfig } from '../../../types/config';

function renderPanel(overrides: Partial<ExportConfig> = {}) {
  const onChange = vi.fn();
  const config = { ...defaultConfig, export: { ...defaultConfig.export, ...overrides } };
  render(
    <ExportSettings config={config} onChange={onChange} changedFields={new Set()} onValidationError={vi.fn()} panelIdBase="settings" />,
  );
  return { onChange, config };
}

// The Select scrolls its trigger into view on open; jsdom has no scrollIntoView.
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

describe('ExportSettings', () => {
  it('offers only what a map image export can honor', () => {
    renderPanel();
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    expect(screen.getByRole('switch', { name: 'Penetration-distance labels' })).toBeChecked();
    expect(screen.queryByText(/satellite|grid/i)).toBeNull();
  });

  it('names the resolutions as the export screens do', async () => {
    const { onChange, config } = renderPanel();
    expect(screen.getByTestId('select-dpi')).toHaveTextContent('High (300 DPI)');
    await userEvent.click(screen.getByTestId('select-dpi'));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Low (72 DPI)', 'Medium (150 DPI)', 'High (300 DPI)', 'Print (600 DPI)',
    ]);
    await userEvent.click(screen.getByRole('option', { name: 'Print (600 DPI)' }));
    expect(onChange).toHaveBeenCalledWith({ export: { ...config.export, default_dpi: 600 } });
  });

  it('shows a hand-edited resolution, in order', async () => {
    renderPanel({ default_dpi: 200 });
    expect(screen.getByTestId('select-dpi')).toHaveTextContent('Custom (200 DPI)');
    await userEvent.click(screen.getByTestId('select-dpi'));
    expect(screen.getAllByRole('option').map((o) => o.textContent)[2]).toBe('Custom (200 DPI)');
  });
});
