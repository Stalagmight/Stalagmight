import { describe, it, expect } from 'vitest';
import { rebasePanelFields } from '../SettingsDialog';
import { defaultConfig, type PanelsConfig } from '../../../types/config';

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
      sections_panel_width: 420, // explicitly edited in Advanced Settings
      data_table_height: 280, // explicitly edited in Advanced Settings
    };
    const result = rebasePanelFields(draft, saved, BASE);
    expect(result).toEqual({
      ...saved,
      sections_panel_width: 420,
      detail_panel_width: 360, // untouched in draft -> keeps live dock resize
      data_table_height: 280,
    });
  });
});
