import { create } from 'zustand';

/** Typed transport failure causes emitted by the backend on `tile-transport-error`. */
export type TileTransportCause =
  | 'timeout'
  | 'tls'
  | 'dns'
  | 'refused'
  | 'dropped'
  | 'unknown';

/** Why imagery is currently unavailable, or `null` when online. */
export type OfflineReason = 'browser-offline' | TileTransportCause;

const TILE_TRANSPORT_CAUSES: ReadonlySet<string> = new Set<TileTransportCause>([
  'timeout',
  'tls',
  'dns',
  'refused',
  'dropped',
  'unknown',
]);

/** Parse an untrusted `tile-transport-error` payload into a known cause. */
export function parseTileTransportCause(payload: unknown): TileTransportCause {
  if (payload && typeof payload === 'object' && 'cause' in payload) {
    const raw = (payload as { cause?: unknown }).cause;
    if (typeof raw === 'string' && TILE_TRANSPORT_CAUSES.has(raw)) {
      return raw as TileTransportCause;
    }
  }
  return 'unknown';
}

interface NetworkStore {
  isOnline: boolean;
  /** Why the app considers imagery unreachable, or `null` while online. */
  offlineReason: OfflineReason | null;
  /** Bumped on each offline -> online transition to trigger stale tile reload */
  tileReloadGeneration: number;
  setOnline: (online: boolean, reason?: OfflineReason | null) => void;
  triggerTileReload: () => void;
}

const initialOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

export const useNetworkStore = create<NetworkStore>((set) => ({
  isOnline: initialOnline,
  offlineReason: initialOnline ? null : 'browser-offline',
  tileReloadGeneration: 0,
  setOnline: (online, reason) =>
    set({
      isOnline: online,
      offlineReason: online ? null : (reason ?? 'browser-offline'),
    }),
  triggerTileReload: () =>
    set((state) => ({ tileReloadGeneration: state.tileReloadGeneration + 1 })),
}));
