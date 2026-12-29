import { create } from 'zustand';
import type { AdjustmentReport } from '../types/ipc/AdjustmentReport';
import type { Station } from '../types/project';
import { invokeIpc } from '../utils/ipc';

/**
 * What the Closures Computed View left out (#737): the loop closures it skips
 * because they span a single shot, and the parts of the survey whose solve
 * failed and are shown measured. Fetched right after the adjusted geometry
 * loads (`projectStore.loadAdjustedGeometry`), because the backend reports a
 * failure only from the solve it has just memoized.
 *
 * Kept beside, not inside, `projectStore`: the report belongs to ONE adjusted
 * geometry, so it records which (`forStations`) and consumers read it through
 * `useCurrentAdjustmentReport`, which drops it the moment `stationsAdjusted` is
 * replaced or cleared. That way it is cleared everywhere the adjusted geometry
 * is, without a second clear at each of those sites.
 */
export interface AdjustmentReportState {
  report: AdjustmentReport | null;
  /** The `stationsAdjusted` array the report was fetched for. */
  forStations: readonly Station[] | null;
  /**
   * Whether the latest solve for the open project reported failures. Preserved
   * across in-session refreshes (`invalidateForRefresh`) so the next clean
   * solve still refreshes the Warnings tab to drop a cleared failure entry.
   */
  hadFailures: boolean;
  /**
   * Fetch the report for `forStations`. `onFailures` runs when it names a
   * failed part, or the report it replaces did, so the Warnings tab (whose
   * failure entry is read from the same solve) gains or drops that entry.
   */
  load: (forStations: readonly Station[], onFailures?: () => Promise<void> | void) => Promise<void>;
  /** Drop report/station retainers during an in-session refresh while keeping `hadFailures`. */
  invalidateForRefresh: () => void;
  /** Full reset for project close or project replacement. */
  clear: () => void;
}

/** Bumped by every load and clear, so an answer that arrives late is dropped. */
let requestSeq = 0;

export const useAdjustmentReportStore = create<AdjustmentReportState>((set, get) => ({
  report: null,
  forStations: null,
  hadFailures: false,
  load: async (forStations, onFailures) => {
    const seq = ++requestSeq;
    try {
      const report = await invokeIpc<AdjustmentReport>('get_adjustment_report', undefined, {
        purpose: 'report what the closure-adjusted view left out',
      });
      if (seq !== requestSeq) return;
      const hadFailures = get().hadFailures || (get().report?.failures?.length ?? 0) > 0;
      const hasFailures = (report?.failures?.length ?? 0) > 0;
      set({ report, forStations, hadFailures: hasFailures });
      if (hadFailures || hasFailures) await onFailures?.();
    } catch (e) {
      if (seq !== requestSeq) return;
      console.warn('Failed to load the adjustment report:', e);
      set({ report: null, forStations: null });
    }
  },
  invalidateForRefresh: () => {
    requestSeq += 1;
    set((s) => ({
      report: null,
      forStations: null,
      hadFailures: s.hadFailures || (s.report?.failures.length ?? 0) > 0,
    }));
  },
  clear: () => {
    requestSeq += 1;
    set({ report: null, forStations: null, hadFailures: false });
  },
}));
