import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SurveyGeometry } from '../../types/survey';

const invokeIpc = vi.fn();
vi.mock('../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/ipc')>()),
  invokeIpc: (...args: unknown[]) => invokeIpc(...args),
}));

import { useGlobalViewStore } from '../globalViewStore';

const ALPHA = '/projects/alpha.stalx';
const BETA = '/projects/beta.stalx';

function makeGeometry(length: number): SurveyGeometry {
  return {
    origin: [-87.46, 20.21],
    shots: [
      {
        from: [-87.46, 20.21],
        to: [-87.46 + length * 0.0001, 20.21],
        kind: 'Normal',
        line_id: 1,
      },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  useGlobalViewStore.setState({
    generation: 0,
    fileGenerations: new Map(),
    invalidationVersion: 0,
    geometryStates: new Map(),
    geometryData: new Map(),
    selectedSystemIds: new Set(),
  });
});

describe('useGlobalViewStore.invalidateGeometry', () => {
  it('removes only the invalidated file from geometry cache and bumps invalidationVersion', async () => {
    const geomA = makeGeometry(80);
    const geomB = makeGeometry(200);
    invokeIpc.mockImplementation(async (_cmd: string, args: { path: string }) =>
      args.path === ALPHA ? geomA : geomB,
    );

    await useGlobalViewStore.getState().loadGeometry(ALPHA);
    await useGlobalViewStore.getState().loadGeometry(BETA);

    expect(useGlobalViewStore.getState().geometryData.get(ALPHA)).toEqual(geomA);
    expect(useGlobalViewStore.getState().geometryData.get(BETA)).toEqual(geomB);

    const versionBefore = useGlobalViewStore.getState().invalidationVersion;
    useGlobalViewStore.getState().invalidateGeometry(ALPHA);

    const after = useGlobalViewStore.getState();
    expect(after.geometryData.has(ALPHA)).toBe(false);
    expect(after.getLoadingState(ALPHA)).toBe('idle');
    expect(after.geometryData.get(BETA)).toEqual(geomB);
    expect(after.getLoadingState(BETA)).toBe('loaded');
    expect(after.invalidationVersion).toBe(versionBefore + 1);
  });

  it('clears a cached error state so a subsequent load retries cleanly', async () => {
    invokeIpc.mockRejectedValueOnce('Corrupt file');
    await useGlobalViewStore.getState().loadGeometry(ALPHA);
    expect(useGlobalViewStore.getState().getLoadingState(ALPHA)).toBe('error');

    useGlobalViewStore.getState().invalidateGeometry(ALPHA);
    expect(useGlobalViewStore.getState().getLoadingState(ALPHA)).toBe('idle');

    const repaired = makeGeometry(20);
    invokeIpc.mockResolvedValueOnce(repaired);
    await useGlobalViewStore.getState().loadGeometry(ALPHA);
    expect(useGlobalViewStore.getState().getLoadingState(ALPHA)).toBe('loaded');
    expect(useGlobalViewStore.getState().geometryData.get(ALPHA)).toEqual(repaired);
  });

  it('discards stale in-flight resolution for the invalidated path while keeping unrelated loads', async () => {
    const staleA = deferred<SurveyGeometry>();
    const freshA = deferred<SurveyGeometry>();
    const inflightB = deferred<SurveyGeometry>();

    let alphaCalls = 0;
    invokeIpc.mockImplementation((_cmd: string, args: { path: string }) => {
      if (args.path === ALPHA) {
        alphaCalls += 1;
        return alphaCalls === 1 ? staleA.promise : freshA.promise;
      }
      return inflightB.promise;
    });

    const pStaleA = useGlobalViewStore.getState().loadGeometry(ALPHA);
    const pB = useGlobalViewStore.getState().loadGeometry(BETA);
    expect(useGlobalViewStore.getState().getLoadingState(ALPHA)).toBe('loading');
    expect(useGlobalViewStore.getState().getLoadingState(BETA)).toBe('loading');

    // Invalidate ALPHA mid-flight and kick off a fresh load for the restored file.
    useGlobalViewStore.getState().invalidateGeometry(ALPHA);
    expect(useGlobalViewStore.getState().getLoadingState(ALPHA)).toBe('idle');
    expect(useGlobalViewStore.getState().getLoadingState(BETA)).toBe('loading');

    const pFreshA = useGlobalViewStore.getState().loadGeometry(ALPHA);
    expect(useGlobalViewStore.getState().getLoadingState(ALPHA)).toBe('loading');

    // The fresh post-restore geometry arrives first; then the old pre-restore one lands late.
    const newGeomA = makeGeometry(20);
    const oldGeomA = makeGeometry(80);
    const geomB = makeGeometry(200);

    freshA.resolve(newGeomA);
    await pFreshA;
    staleA.resolve(oldGeomA);
    await pStaleA;
    inflightB.resolve(geomB);
    await pB;

    const finalState = useGlobalViewStore.getState();
    expect(finalState.geometryData.get(ALPHA)).toEqual(newGeomA);
    expect(finalState.getLoadingState(ALPHA)).toBe('loaded');
    expect(finalState.geometryData.get(BETA)).toEqual(geomB);
    expect(finalState.getLoadingState(BETA)).toBe('loaded');
  });

  it('discards a stale in-flight rejection after invalidation', async () => {
    const staleA = deferred<SurveyGeometry>();
    invokeIpc.mockReturnValueOnce(staleA.promise);

    const pStaleA = useGlobalViewStore.getState().loadGeometry(ALPHA);
    useGlobalViewStore.getState().invalidateGeometry(ALPHA);

    staleA.reject('Pre-restore error');
    await pStaleA;

    expect(useGlobalViewStore.getState().getLoadingState(ALPHA)).toBe('idle');
    expect(useGlobalViewStore.getState().geometryStates.has(ALPHA)).toBe(false);
  });

  it('clearGeometryCache clears state without bumping invalidationVersion', async () => {
    invokeIpc.mockResolvedValueOnce(makeGeometry(80));
    await useGlobalViewStore.getState().loadGeometry(ALPHA);
    const versionBefore = useGlobalViewStore.getState().invalidationVersion;

    useGlobalViewStore.getState().clearGeometryCache();

    const after = useGlobalViewStore.getState();
    expect(after.geometryData.size).toBe(0);
    expect(after.geometryStates.size).toBe(0);
    expect(after.invalidationVersion).toBe(versionBefore);
  });
});
