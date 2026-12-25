import { beforeEach, describe, expect, it } from 'vitest';
import { useProjectStore } from '../../store/projectStore';
import { useSpeleoStore } from '../../store/speleoStore';
import { useUIStore } from '../../store/uiStore';
import { openDivergencePrompt, pendingDivergenceReturn, restoreDivergencePrompt, returnAfterDivergence } from '../divergencePrompt';

const link = (editState: 'editing' | 'read-only') => ({ editState }) as never;

/** #840 S9: work refused over a lost write lock is carried across the prompt. */
describe('the divergence prompt over refused work', () => {
  const work = { dialog: 'import', data: { typed: 1 }, refusal: { submitError: 'lost' } };
  const openedAndClosed = (returnTo: Parameters<typeof openDivergencePrompt>[0]) => {
    openDivergencePrompt(returnTo);
    expect(useUIStore.getState().activeDialog).toBe('speleodb-divergence');
    const pending = pendingDivergenceReturn();
    useSpeleoStore.setState({ divergence: null });
    useUIStore.getState().closeDialog();
    return pending;
  };

  beforeEach(() => {
    useProjectStore.setState({ project: { created_at: 'p1' } as never, projectOpenGeneration: 3 });
    useSpeleoStore.setState({ divergence: 'reverify', link: link('read-only') });
    useUIStore.setState({ activeDialog: null, dialogData: {} });
  });

  it('comes back with the reason while the project is still read-only', () => {
    returnAfterDivergence(openedAndClosed(work));
    expect(useUIStore.getState()).toMatchObject({
      activeDialog: 'import',
      dialogData: { typed: 1, submitError: 'lost' },
    });
  });

  it('comes back without the reason once editing was resumed', () => {
    const pending = openedAndClosed(work);
    useSpeleoStore.setState({ link: link('editing') });
    returnAfterDivergence(pending);
    expect(useUIStore.getState().dialogData).toEqual({ typed: 1 });
  });

  it('stays with the prompt, work and all, when resuming found SpeleoDB diverged', () => {
    const pending = openedAndClosed(work);
    // App opened the prompt for the new divergence first, without the work.
    useSpeleoStore.setState({ divergence: 'start' });
    useUIStore.getState().openDialog('speleodb-divergence');
    returnAfterDivergence(pending);
    expect(useUIStore.getState().activeDialog).toBe('speleodb-divergence');
    expect(pendingDivergenceReturn()).toEqual(pending);
  });

  it('drops work that names lines of a survey that was reloaded, and keeps the rest', () => {
    const pending = openedAndClosed(work);
    const typed = { ...pending!, survivesReload: true };
    useProjectStore.setState({ projectOpenGeneration: 4 });
    returnAfterDivergence(pending);
    expect(useUIStore.getState().activeDialog).toBeNull();
    expect(useUIStore.getState().toasts.map((t) => t.message)).toEqual([expect.stringContaining('was closed')]);
    returnAfterDivergence(typed);
    expect(useUIStore.getState().activeDialog).toBe('import');
  });

  it('brings the prompt back with the work after an error window took its place', () => {
    openDivergencePrompt(work);
    const pending = pendingDivergenceReturn();
    restoreDivergencePrompt(pending); // still up: nothing to restore
    useUIStore.getState().openDialog('error', { message: 'disk full' });
    restoreDivergencePrompt(pending);
    expect(useUIStore.getState().activeDialog).toBe('error');
    useUIStore.getState().closeDialog();
    expect(useUIStore.getState().activeDialog).toBe('speleodb-divergence');
    expect(pendingDivergenceReturn()).toEqual(pending);
  });

  it('waits for a dialog that opened meanwhile, and never opens in another project', () => {
    const pending = openedAndClosed({ ...work, survivesReload: true });
    useUIStore.setState({ activeDialog: 'settings' });
    returnAfterDivergence(pending);
    expect(useUIStore.getState().activeDialog).toBe('settings');
    useUIStore.getState().closeDialog();
    expect(useUIStore.getState().activeDialog).toBe('import');
    useUIStore.setState({ activeDialog: null });
    useProjectStore.setState({ project: { created_at: 'p2' } as never });
    returnAfterDivergence(pending);
    useProjectStore.setState({ project: null });
    returnAfterDivergence(pending);
    expect(useUIStore.getState().activeDialog).toBeNull();
  });
});
