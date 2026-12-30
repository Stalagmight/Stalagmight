import type { PanelsConfig } from '../types/config';
import type { PanelMode, SizedPanelId } from './uiStore';

let syncConfigPanelsCallback: ((patch: Partial<PanelsConfig>) => void) | null = null;

/**
 * Registered by `projectStore` at module load so `savePanelSizes` and
 * `savePanelLayout` keep `projectStore.config.panels` in sync without creating
 * a circular import or requiring `uiStore` mocks in tests to expose a hook (#671).
 */
export function registerConfigPanelsSync(cb: (patch: Partial<PanelsConfig>) => void): void {
  syncConfigPanelsCallback = cb;
}

const SIZE_FIELD_BY_PANEL: Record<SizedPanelId, keyof PanelsConfig> = {
  sections: 'sections_panel_width',
  detail: 'detail_panel_width',
  'data-table': 'data_table_height',
  'wizard-map': 'wizard_map_panel_width',
};

export function syncConfigPanelSize(panel: SizedPanelId, size: number): void {
  syncConfigPanelsCallback?.({ [SIZE_FIELD_BY_PANEL[panel]]: size });
}

export function syncConfigPanelLayout(layout: {
  sectionsPanelOpen: boolean;
  sectionsPanelMode: PanelMode;
  detailPanelOpen: boolean;
  detailPanelMode: PanelMode;
  dataTableOpen: boolean;
  dataTableMode: PanelMode;
}): void {
  syncConfigPanelsCallback?.({
    sections_panel_open: layout.sectionsPanelOpen,
    sections_panel_mode: layout.sectionsPanelMode,
    detail_panel_open: layout.detailPanelOpen,
    detail_panel_mode: layout.detailPanelMode,
    data_table_open: layout.dataTableOpen,
    data_table_mode: layout.dataTableMode,
  });
}
