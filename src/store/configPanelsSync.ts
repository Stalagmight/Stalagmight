import type { PanelsConfig } from '../types/config';
import type { PanelMode, SizedPanelId } from './uiStore';
import { PANEL_SIZE_BOUNDS } from '../components/SingleSystemView/layoutConstants';
import { clampRound } from '../utils/clamp';
import { invokeIpc } from '../utils/ipc';

let syncConfigPanelsCallback: ((patch: Partial<PanelsConfig>) => void) | null = null;
let readConfigPanelsCallback: (() => PanelsConfig | null) | null = null;

/** Per-field monotonic sequence numbers so a failed older IPC never rolls back a newer write. */
const fieldWriteSeq: Partial<Record<keyof PanelsConfig, number>> = {};

/**
 * Registered by `projectStore` at module load so `savePanelSizes` and
 * `savePanelLayout` keep `projectStore.config.panels` in sync without creating
 * a circular import or requiring `uiStore` mocks in tests to expose a hook (#671).
 */
export function registerConfigPanelsSync(
  sync: (patch: Partial<PanelsConfig>) => void,
  read?: () => PanelsConfig | null,
): void {
  syncConfigPanelsCallback = sync;
  readConfigPanelsCallback = read ?? null;
}

const IPC_SIZE_FIELD_BY_PANEL: Record<SizedPanelId, string> = {
  sections: 'sectionsPanelWidth',
  detail: 'detailPanelWidth',
  'data-table': 'dataTableHeight',
  'wizard-map': 'wizardMapPanelWidth',
};

const CONFIG_SIZE_FIELD_BY_PANEL: Record<SizedPanelId, keyof PanelsConfig> = {
  sections: 'sections_panel_width',
  detail: 'detail_panel_width',
  'data-table': 'data_table_height',
  'wizard-map': 'wizard_map_panel_width',
};

export type PanelLayoutFields = {
  sectionsPanelOpen: boolean;
  sectionsPanelMode: PanelMode;
  detailPanelOpen: boolean;
  detailPanelMode: PanelMode;
  dataTableOpen: boolean;
  dataTableMode: PanelMode;
};

function beginOptimisticPanelWrite(patch: Partial<PanelsConfig>): () => void {
  const before = readConfigPanelsCallback?.() ?? null;
  const capturedSeqs: Array<[keyof PanelsConfig, number]> = [];
  for (const key of Object.keys(patch) as Array<keyof PanelsConfig>) {
    const nextSeq = (fieldWriteSeq[key] ?? 0) + 1;
    fieldWriteSeq[key] = nextSeq;
    capturedSeqs.push([key, nextSeq]);
  }
  syncConfigPanelsCallback?.(patch);
  return () => {
    if (!before) return;
    const rollback: Partial<PanelsConfig> = {};
    let hasRollback = false;
    for (const [key, seq] of capturedSeqs) {
      if (fieldWriteSeq[key] === seq) {
        (rollback as Record<string, unknown>)[key] = before[key];
        hasRollback = true;
      }
    }
    if (hasRollback) {
      syncConfigPanelsCallback?.(rollback);
    }
  };
}

export async function persistPanelSize(panel: SizedPanelId, size: number): Promise<void> {
  // Persists as a Rust `u32`. clampRound guarantees whole pixels within bounds
  // so sub-pixel webview sizes or degenerate 0s never hit serde or disk.
  const { min, max } = PANEL_SIZE_BOUNDS[panel];
  const clamped = clampRound(size, min, max);
  const fields = { [IPC_SIZE_FIELD_BY_PANEL[panel]]: clamped };
  const rollback = beginOptimisticPanelWrite({ [CONFIG_SIZE_FIELD_BY_PANEL[panel]]: clamped });
  try {
    await invokeIpc('update_panel_sizes', fields, { purpose: 'persist panel layout', fields });
  } catch (e) {
    rollback();
    console.error('Failed to save panel sizes:', e);
  }
}

export async function persistPanelLayout(fields: PanelLayoutFields): Promise<void> {
  const rollback = beginOptimisticPanelWrite({
    sections_panel_open: fields.sectionsPanelOpen,
    sections_panel_mode: fields.sectionsPanelMode,
    detail_panel_open: fields.detailPanelOpen,
    detail_panel_mode: fields.detailPanelMode,
    data_table_open: fields.dataTableOpen,
    data_table_mode: fields.dataTableMode,
  });
  try {
    await invokeIpc('update_panel_layout', fields, {
      purpose: 'persist panel reveal layout',
      fields,
    });
  } catch (e) {
    rollback();
    console.error('Failed to save panel layout:', e);
  }
}
