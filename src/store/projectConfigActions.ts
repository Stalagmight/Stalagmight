import type { StoreApi } from 'zustand';
import { useAdjustmentReportStore } from './adjustmentReportStore';
import { invokeIpc } from '../utils/ipc';
import type { Config } from '../types/config';
import type { GasConfig } from '../types/ipc.generated';
import type { CommandResult } from '../types/commands';
import { useExportStore } from './exportStore';
import { emptyCommandResult, type ProjectStore } from './projectStore';

/**
 * Split out of `projectStore.ts` rather than rebaselined (#157: split at an API
 * boundary instead of raising the ratchet). This is a clean one: these four
 * actions form the whole config read/write surface and nothing else in the
 * store needs their internals, so they're a plain `(set, get)` factory spread
 * into `create<ProjectStore>`, matching how `create()` itself hands `set`/`get`
 * to the store body - the least invasive shape given no other store here
 * already slices itself this way.
 */
export interface ProjectConfigActions {
  loadConfig: () => Promise<void>;
  updateConfig: (config: Config) => Promise<CommandResult>;
  /**
   * Persist ONLY the `[gas]` block. Plan-mode gas controls must not go through
   * `updateConfig`: that posts the whole `Config` built from this store's
   * snapshot, which is refreshed only after a write completes, so it silently
   * reverted any other partial save that landed in between (#357 item 2).
   */
  updateGasConfig: (gas: GasConfig) => Promise<CommandResult>;
  /** Update config state without persisting to disk */
  setConfig: (config: Config) => void;
}

export function createProjectConfigActions(
  set: StoreApi<ProjectStore>['setState'],
  get: StoreApi<ProjectStore>['getState']
): ProjectConfigActions {
  /** Every whole config enters the store here, so Settings > Export always reaches the export options. */
  const takeConfig = (config: Config, rest: Partial<ProjectStore> = {}): void => {
    set({ config, ...rest });
    useExportStore.getState().applySettings(config.export);
  };

  return {
    loadConfig: async () => {
      try {
        const config = await invokeIpc<Config>('get_config', undefined, {
          purpose: 'load user configuration',
        });
        takeConfig(config);
      } catch (e) {
        console.error('Failed to load config:', e);
      }
    },

    updateConfig: async (config: Config) => {
      try {
        const prevConfig = get().config;
        const routingBefore = prevConfig?.gas.include_reference_legs;
        const undoLimitBefore = prevConfig?.general.undo_history_limit;
        const undoModeBefore = prevConfig?.speleodb.undo_mode;
        await invokeIpc<void>(
          'update_config',
          { config },
          { purpose: 'persist user settings' },
        );
        // Re-fetch config to get backend-normalized values (e.g., zoom_step clamped to valid range)
        await get().loadConfig();
        // The closure-adjustment sigmas feed the adjusted solve, so a settings change
        // can change the adjusted geometry. Drop the cached set; the map re-fetches
        // lazily (the backend memo is keyed on the config, so a stale config would
        // otherwise keep rendering the old weighted solve until an unrelated edit).
        set({ stationsAdjusted: null, surveyDataAdjusted: null });
        useAdjustmentReportStore.getState().invalidateForRefresh();
        // `gas.include_reference_legs` decides whether penetration routes through
        // reference ties, and `stats.penetration_distance` is computed inside
        // `get_project_state` - not lazily like the geometry above. Nothing else
        // here re-runs it, so without this the Detail panel keeps showing the old
        // figure while the distance overlay and ruler (both keyed on the setting)
        // have already switched, until some unrelated command refreshes state.
        // Gated on an actual change: this is a full project refetch, too heavy to
        // fire on every unrelated settings tweak.
        const nextConfig = get().config;
        const effectiveConfig = nextConfig && nextConfig !== prevConfig ? nextConfig : config;
        if (effectiveConfig.gas.include_reference_legs !== routingBefore) {
          await get().refreshProjectState();
        } else if (
          get().project &&
          (effectiveConfig.general.undo_history_limit !== undoLimitBefore ||
            effectiveConfig.speleodb.undo_mode !== undoModeBefore)
        ) {
          // Lowering `undo_history_limit` (or changing `speleodb.undo_mode`) trims
          // the live stack immediately in the backend; refresh toolbar undo/redo
          // availability when a project is open so `canUndo`/`canRedo` stay honest.
          await get().refreshUndoState();
        }
        return emptyCommandResult(true, null);
      } catch (e) {
        return emptyCommandResult(false, String(e));
      }
    },

    updateGasConfig: async (gas: GasConfig) => {
      try {
        const routingBefore = get().config?.gas.include_reference_legs;
        await invokeIpc('update_gas_config', { gas }, { purpose: 'persist gas planning settings' });
        // Re-fetch to pick up the backend-normalized values, same as updateConfig.
        await get().loadConfig();
        // Same reasoning as updateConfig's copy of this: `include_reference_legs`
        // decides whether penetration routes through reference ties, and
        // `stats.penetration_distance` is computed eagerly inside get_project_state.
        if (get().config?.gas.include_reference_legs !== routingBefore) {
          await get().refreshProjectState();
        }
        // Deliberately does NOT drop `stationsAdjusted` / `surveyDataAdjusted` the
        // way updateConfig does. That drop is there for the closure-adjustment
        // sigmas, which feed the least-squares solve; nothing in `[gas]` does, and
        // these writes are debounced-but-frequent while typing in a gas field.
        return emptyCommandResult(true, null);
      } catch (e) {
        return emptyCommandResult(false, String(e));
      }
    },

    setConfig: (config: Config) => {
      // Replacing the config (e.g. Settings ▸ Advanced "Reload from disk") can change
      // the closure-adjustment sigmas, so drop the cached adjusted geometry here too -
      // this is the shared config-replacement path that `updateConfig` doesn't use.
      takeConfig(config, { stationsAdjusted: null, surveyDataAdjusted: null });
      useAdjustmentReportStore.getState().invalidateForRefresh();
    },
  };
}
