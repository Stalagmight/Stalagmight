import { describe, it, expect, vi, beforeEach } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import { useUIStore } from '../uiStore';
import { useProjectStore } from '../projectStore';
import type { Config } from '../../types/config';

describe('configPanelsSync (#671)', () => {
  beforeEach(() => {
    invokeMock.mockClear();
    useProjectStore.setState({
      config: {
        panels: {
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
        },
      } as unknown as Config,
    });
  });

  it('keeps projectStore.config.panels in sync when savePanelSizes persists a resized width', async () => {
    await useUIStore.getState().savePanelSizes('sections', 380);
    expect(useProjectStore.getState().config?.panels.sections_panel_width).toBe(380);
    expect(invokeMock).toHaveBeenCalledWith('update_panel_sizes', { sectionsPanelWidth: 380 });
  });

  it('keeps projectStore.config.panels in sync when savePanelLayout persists open/mode changes', async () => {
    useUIStore.setState({
      sectionsPanelOpen: false,
      sectionsPanelMode: 'hover',
      detailPanelOpen: true,
      detailPanelMode: 'pin',
      dataTableOpen: true,
      dataTableMode: 'pin',
    });
    await useUIStore.getState().savePanelLayout();
    expect(useProjectStore.getState().config?.panels).toMatchObject({
      sections_panel_open: false,
      sections_panel_mode: 'hover',
      detail_panel_open: true,
      detail_panel_mode: 'pin',
      data_table_open: true,
      data_table_mode: 'pin',
    });
  });
});
