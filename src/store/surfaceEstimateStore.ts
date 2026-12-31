import { create } from 'zustand';
import type { StationRef } from '../types/project';
import type { SurfaceEstimate } from '../types/ipc/SurfaceEstimate';
import { invokeIpc } from '../utils/ipc';

/**
 * The surface estimate of the station the Details panel shows, shared with the
 * map, which draws its circle. The panel loads it and clears it on the way out.
 */
interface SurfaceEstimateState {
  estimate: SurfaceEstimate | null;
  load: (station: StationRef) => Promise<void>;
  clear: () => void;
}

/** Bumped by every load and clear, so an answer that arrives late is dropped. */
let requestSeq = 0;

export const useSurfaceEstimateStore = create<SurfaceEstimateState>((set) => ({
  estimate: null,
  load: async (station) => {
    const seq = ++requestSeq;
    set({ estimate: null });
    try {
      const estimate = await invokeIpc<SurfaceEstimate | null>(
        'get_surface_estimate',
        { station },
        { purpose: 'estimate the surface position of the selected station' },
      );
      if (seq === requestSeq) set({ estimate });
    } catch (e) {
      console.warn('Failed to estimate the surface position:', e);
    }
  },
  clear: () => {
    requestSeq += 1;
    set({ estimate: null });
  },
}));
