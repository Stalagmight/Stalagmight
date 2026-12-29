import { describe, it, expect, beforeEach, vi } from 'vitest';
import { CLOSURE_REMOVED_ACROSS_ONE_SHOT, CLOSURE_REMOVED_MERGED_ENDS } from '../../utils/closureRemovalToast';
import { TOAST_KEYS } from '../../utils/toastKeys';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { useProjectStore } from '../projectStore';
import { useUIStore } from '../uiStore';

describe('projectStore.executeBatch removed-closure toast', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useUIStore.setState({ toasts: [] });
  });

  it('toasts CLOSURE_REMOVED_ACROSS_ONE_SHOT and CLOSURE_REMOVED_MERGED_ENDS on success', async () => {
    const acrossMsg = 'Removed loop closure Line B / 1 to Line A / 0: the merge left its two stations at the two ends of one shot.';
    const mergedMsg = 'Removed loop closure Line B / 0 to Line A / 0: the merge made its two stations one point.';
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'execute_batch') {
        return {
          success: true,
          warnings: [
            { code: CLOSURE_REMOVED_ACROSS_ONE_SHOT, message: acrossMsg, severity: 'warning' },
            { code: CLOSURE_REMOVED_MERGED_ENDS, message: mergedMsg, severity: 'warning' },
          ],
        };
      }
      return null;
    });

    const res = await useProjectStore.getState().executeBatch([]);
    expect(res.success).toBe(true);
    const toasts = useUIStore.getState().toasts.filter((t) => t.key === TOAST_KEYS.CLOSURE_REMOVED);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.kind).toBe('warning');
    expect(toasts[0]?.message).toContain(acrossMsg);
    expect(toasts[0]?.message).toContain(mergedMsg);
  });

  it('does not toast when executeBatch fails', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'execute_batch') {
        return {
          success: false,
          error: 'Batch failed',
          warnings: [
            { code: CLOSURE_REMOVED_ACROSS_ONE_SHOT, message: 'should not toast', severity: 'warning' },
          ],
        };
      }
      return null;
    });

    const res = await useProjectStore.getState().executeBatch([]);
    expect(res.success).toBe(false);
    expect(useUIStore.getState().toasts.filter((t) => t.key === TOAST_KEYS.CLOSURE_REMOVED)).toHaveLength(0);
  });
});
