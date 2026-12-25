import { beforeEach, describe, expect, it } from 'vitest';
import { useProjectStore } from '../../store/projectStore';
import { useSpeleoStore } from '../../store/speleoStore';
import { isDmpImportUnderWay, useUIStore } from '../../store/uiStore';
import {
  leaveDivergencePrompt,
  openDivergencePrompt,
  pendingDivergenceReturn,
  restoreDivergencePrompt,
  returnAfterDivergence,
} from '../divergencePrompt';
import { openExitPrompt } from '../quit';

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

/**
 * Autosave is held while the project has part of a DMP file in it. A prompt over
 * the wizard is still that import, up to the moment the wizard is back.
 */
describe('a DMP import stays under way behind a prompt', () => {
  const wizard = { dialog: 'dmp-import-new', data: { savedManualPlacingState: {} } };
  /** Run `act`, and return what was up each time the import read as over. */
  const gapsDuring = async (act: () => unknown): Promise<string[]> => {
    const gaps: string[] = [];
    const stop = useUIStore.subscribe((s) => {
      if (!isDmpImportUnderWay(s)) gaps.push(String(s.activeDialog));
    });
    await act();
    stop();
    return gaps;
  };

  beforeEach(() => {
    useProjectStore.setState({ project: { created_at: 'p1' } as never, projectOpenGeneration: 3 });
    useSpeleoStore.setState({ divergence: null, link: link('editing') });
    useUIStore.setState({ activeDialog: null, dialogData: {}, placementMode: null, returningDialogs: [] });
  });

  it('when the prompt is closed', async () => {
    openDivergencePrompt(wizard);
    expect(await gapsDuring(() => leaveDivergencePrompt())).toEqual([]);
    expect(useUIStore.getState()).toMatchObject({ activeDialog: 'dmp-import-new', returningDialogs: [] });
  });

  it('while SpeleoDB is asked for the lock again', async () => {
    openDivergencePrompt(wizard);
    const gaps = await gapsDuring(() => leaveDivergencePrompt(async () => {
      await new Promise((r) => setTimeout(r, 5));
      expect(useUIStore.getState().activeDialog).toBeNull();
      expect(isDmpImportUnderWay(useUIStore.getState())).toBe(true);
    }));
    expect(gaps).toEqual([]);
    expect(useUIStore.getState()).toMatchObject({ activeDialog: 'dmp-import-new', returningDialogs: [] });
  });

  it('while it waits for another window to close', async () => {
    openDivergencePrompt(wizard);
    const gaps = await gapsDuring(async () => {
      await leaveDivergencePrompt(async () => { useUIStore.getState().openDialog('error'); });
      expect(useUIStore.getState().activeDialog).toBe('error');
      useUIStore.getState().closeDialog();
    });
    expect(gaps).toEqual([]);
    expect(useUIStore.getState()).toMatchObject({ activeDialog: 'dmp-import-new', returningDialogs: [] });
  });

  it('while an exit prompt has the slot and can still be cancelled', () => {
    useUIStore.getState().openDialog('dmp-import-new', {});
    openExitPrompt('unsaved-changes', { pendingQuit: true });
    expect(isDmpImportUnderWay(useUIStore.getState())).toBe(true);
  });

  it('and is over once its survey was replaced, or the wait failed', async () => {
    openDivergencePrompt(wizard);
    await leaveDivergencePrompt(async () => { useProjectStore.setState({ projectOpenGeneration: 4 }); });
    expect(isDmpImportUnderWay(useUIStore.getState())).toBe(false);

    openDivergencePrompt(wizard);
    await expect(leaveDivergencePrompt(async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(isDmpImportUnderWay(useUIStore.getState())).toBe(false);
  });
});
