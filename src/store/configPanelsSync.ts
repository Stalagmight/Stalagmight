import type { Config, PanelsConfig } from '../types/config';
import type { PanelMode, SizedPanelId } from './uiStore';
import { PANEL_SIZE_BOUNDS } from '../components/SingleSystemView/layoutConstants';
import { clampRound } from '../utils/clamp';
import { invokeIpc } from '../utils/ipc';

let syncConfigPanelsCallback: ((patch: Partial<PanelsConfig>) => void) | null = null;
let readConfigPanelsCallback: (() => PanelsConfig | null) | null = null;

/** Per-field monotonic sequence numbers so an older failed IPC never rolls back a newer write. */
const fieldWriteSeq: Partial<Record<keyof PanelsConfig, number>> = {};
/** Highest sequence number acknowledged by the backend per field. */
const fieldConfirmedSeq: Partial<Record<keyof PanelsConfig, number>> = {};
/** Active in-flight IPC count per field. */
const fieldInFlightCount: Partial<Record<keyof PanelsConfig, number>> = {};
/** Last backend-confirmed value per field, so overlapping rejections restore the real persisted value. */
const fieldLastConfirmed: Partial<Record<keyof PanelsConfig, unknown>> = {};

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

/** One-line store binder so `projectStore` stays compact and below its file-size ratchet. */
export function bindProjectStoreConfigPanels(store: {
  getState: () => { config: Config | null };
  setState: (partial: { config: Config }) => void;
}): void {
  registerConfigPanelsSync(
    (patch) => {
      const current = store.getState().config;
      if (!current) return;
      store.setState({
        config: {
          ...current,
          panels: { ...current.panels, ...patch },
        },
      });
    },
    () => store.getState().config?.panels ?? null,
  );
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

function beginOptimisticPanelWrite(patch: Partial<PanelsConfig>): {
  commit: () => void;
  rollback: () => void;
} {
  const before = readConfigPanelsCallback?.() ?? null;
  const captured: Array<[keyof PanelsConfig, number, unknown]> = [];
  for (const key of Object.keys(patch) as Array<keyof PanelsConfig>) {
    const active = fieldInFlightCount[key] ?? 0;
    if (active === 0 && before) {
      fieldLastConfirmed[key] = before[key];
    }
    fieldInFlightCount[key] = active + 1;
    const nextSeq = (fieldWriteSeq[key] ?? 0) + 1;
    fieldWriteSeq[key] = nextSeq;
    captured.push([key, nextSeq, patch[key]]);
  }
  syncConfigPanelsCallback?.(patch);

  return {
    commit: () => {
      for (const [key, seq, value] of captured) {
        fieldInFlightCount[key] = Math.max(0, (fieldInFlightCount[key] ?? 1) - 1);
        // Track the newest acknowledged write independently from issued writes,
        // so if write 1 succeeds while write 2 is pending and write 2 later
        // fails, rollback restores write 1's persisted value rather than pre-1.
        if (seq > (fieldConfirmedSeq[key] ?? 0)) {
          fieldConfirmedSeq[key] = seq;
          fieldLastConfirmed[key] = value;
        }
      }
    },
    rollback: () => {
      const revert: Partial<PanelsConfig> = {};
      let hasRevert = false;
      for (const [key, seq] of captured) {
        fieldInFlightCount[key] = Math.max(0, (fieldInFlightCount[key] ?? 1) - 1);
        if (fieldWriteSeq[key] === seq && key in fieldLastConfirmed) {
          (revert as Record<string, unknown>)[key] = fieldLastConfirmed[key];
          hasRevert = true;
        }
      }
      if (hasRevert) {
        syncConfigPanelsCallback?.(revert);
      }
    },
  };
}

export async function persistPanelSize(panel: SizedPanelId, size: number): Promise<void> {
  // Persists as a Rust `u32`. clampRound guarantees whole pixels within bounds
  // so sub-pixel webview sizes or degenerate 0s never hit serde or disk.
  const { min, max } = PANEL_SIZE_BOUNDS[panel];
  const clamped = clampRound(size, min, max);
  const fields = { [IPC_SIZE_FIELD_BY_PANEL[panel]]: clamped };
  const write = beginOptimisticPanelWrite({ [CONFIG_SIZE_FIELD_BY_PANEL[panel]]: clamped });
  try {
    await invokeIpc('update_panel_sizes', fields, { purpose: 'persist panel layout', fields });
    write.commit();
  } catch (e) {
    write.rollback();
    console.error('Failed to save panel sizes:', e);
  }
}

export async function persistPanelLayout(fields: PanelLayoutFields): Promise<void> {
  const write = beginOptimisticPanelWrite({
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
    write.commit();
  } catch (e) {
    write.rollback();
    console.error('Failed to save panel layout:', e);
  }
}
