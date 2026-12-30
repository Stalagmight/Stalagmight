import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, screen, act, waitFor } from '@testing-library/react';
import SettingsDialog, { rebasePanelFields } from '../SettingsDialog';
import { defaultConfig, type Config, type PanelsConfig } from '../../../types/config';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue({}),
}));

const BASE: PanelsConfig = {
  ...defaultConfig.panels,
  sections_panel_width: 240,
  detail_panel_width: 320,
  data_table_height: 220,
  wizard_map_panel_width: 400,
  sections_panel_open: true,
  sections_panel_mode: 'pin',
  detail_panel_open: true,
  detail_panel_mode: 'pin',
  data_table_open: false,
  data_table_mode: 'hover',
};

describe('rebasePanelFields (#671)', () => {
  it('preserves live dock resizes and layout changes when Settings did not edit panel dimensions', () => {
    const saved: PanelsConfig = {
      ...BASE,
      sections_panel_width: 380,
      sections_panel_open: false,
      sections_panel_mode: 'hover',
      wizard_map_panel_width: 460,
    };
    const result = rebasePanelFields(BASE, saved, BASE);
    expect(result).toEqual(saved);
  });

  it('honours panel dimensions explicitly edited or reset in Advanced Settings while preserving live dock layout', () => {
    const saved: PanelsConfig = {
      ...BASE,
      sections_panel_width: 300,
      detail_panel_width: 360,
      detail_panel_open: false,
      detail_panel_mode: 'hover',
    };
    const draft: PanelsConfig = {
      ...BASE,
      sections_panel_width: 420,
      data_table_height: 280,
    };
    const result = rebasePanelFields(draft, saved, BASE);
    expect(result).toEqual({
      ...saved,
      sections_panel_width: 420,
      detail_panel_width: 360,
      data_table_height: 280,
    });
  });
});

describe('SettingsDialog mounted panel rebase (#671)', () => {
  const updateConfigMock = vi.fn().mockResolvedValue({ success: true });

  beforeEach(() => {
    updateConfigMock.mockClear();
    const initial: Config = { ...defaultConfig, panels: { ...BASE } };
    useProjectStore.setState({
      config: initial,
      updateConfig: updateConfigMock,
    });
    useUIStore.setState({
      activeDialog: 'settings',
      dialogData: {},
    });
  });

  it('preserves a live dock resize that happens while Settings is open when saving an unrelated preference', async () => {
    render(<SettingsDialog />);

    // Live dock resize arrives in projectStore while Settings is open.
    act(() => {
      const current = useProjectStore.getState().config!;
      useProjectStore.setState({
        config: {
          ...current,
          panels: { ...current.panels, sections_panel_width: 380 },
        },
      });
    });

    // Change an unrelated preference (auto-save interval) and click Save.
    const intervalInput = screen.getByTestId('input-auto-save-interval');
    fireEvent.change(intervalInput, { target: { value: '45' } });
    fireEvent.click(screen.getByTestId('settings-save-button'));

    await waitFor(() => expect(updateConfigMock).toHaveBeenCalledOnce());
    const submitted = updateConfigMock.mock.calls[0]?.[0] as Config;
    expect(submitted.panels.sections_panel_width).toBe(380);
  });
});
