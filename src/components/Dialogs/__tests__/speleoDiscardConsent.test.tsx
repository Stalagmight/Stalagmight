/**
 * #840 S7, the frontend half: every dialog that asks about discarding reads what is
 * on screen when the question appears, sends THAT with the answer however late it
 * comes, and after a refusal over a changed project stays up, says so, and asks
 * about the project as it is now.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { ipc } = vi.hoisted(() => ({ ipc: vi.fn() }));
vi.mock('../../../utils/ipc', async (original) => ({
  ...(await original<typeof import('../../../utils/ipc')>()), invokeIpc: ipc,
}));

import SpeleoDiscardChangesDialog from '../SpeleoDiscardChangesDialog';
import SpeleoDivergenceDialog from '../SpeleoDivergenceDialog';
import SpeleoExitDialog from '../SpeleoExitDialog';
import SpeleoReleaseFailedDialog from '../SpeleoReleaseFailedDialog';
import SpeleoRestoreDialog from '../SpeleoRestoreDialog';
import SpeleoUnwoundPushDialog from '../SpeleoUnwoundPushDialog';
import SpeleoUnpushedLocalDialog from '../SpeleoUnpushedLocalDialog';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useUIStore } from '../../../store/uiStore';
import { askSpeleoExit, resetSpeleoExitPromptForTests } from '../../../utils/speleoExit';
import { askReleaseFailure, resetReleaseFailurePromptForTests } from '../../../utils/speleoReleaseFailure';

const CHANGED = { message: 'the project changed', action: 'Retry', status: null, project_changed: true };
/** The open project's edits, as the backend counts them. */
let edits = 12;
const asked = (at: number) => ({ project_edits: `${at}.0` });
let answers: Array<() => unknown>;

beforeEach(() => {
  edits = 12;
  answers = [];
  ipc.mockReset().mockImplementation(async (cmd: string) => {
    if (cmd === 'speleodb_project_access_at') return { release_context: asked(edits) };
    if (cmd === 'speleodb_link_status' || cmd === 'has_unsaved_changes') return null;
    return answers.shift()?.() ?? null;
  });
  resetSpeleoExitPromptForTests();
  resetReleaseFailurePromptForTests();
  useProjectStore.setState({
    project: { name: 'Cave', file_path: '/p1.stalx', zero_datums: [] } as never, isDirty: false,
    refreshProjectState: vi.fn(async () => {}) as never, checkFileStatus: vi.fn(async () => {}) as never,
    checkHistoryDiscarded: vi.fn(async () => {}),
  });
  useSpeleoStore.setState({
    remoteProjectId: 'p1', busy: false, divergence: null, refreshLinkStatus: vi.fn(async () => {}),
    link: { editState: 'editing', hasUnpushedEdits: true, unwound: false, lockHolder: 'me@x' } as never,
  });
});

const click = (id: string) => userEvent.click(screen.getByTestId(id));
const refuse = () => { throw CHANGED; };

interface Surface {
  Dialog: ComponentType;
  /** Put the question on screen. */
  ask: () => Promise<void> | void;
  confirm: () => Promise<void>;
  /** The refusal, on screen. */
  told: string;
  command: string;
  refusal?: () => unknown;
}

const RESTORE = { projectId: 'p1', projectName: 'Cave', hexsha: 'abc1234', shortSha: 'abc1234' };
const SURFACES: Record<string, Surface> = {
  'Discard changes': {
    Dialog: SpeleoDiscardChangesDialog,
    ask: () => useUIStore.setState({ activeDialog: 'speleodb-discard-changes', dialogData: {} }),
    confirm: () => click('speleodb-discard-changes-release'),
    told: 'speleodb-discard-changes-changed',
    command: 'speleodb_discard_changes',
  },
  'Discard the older version': {
    Dialog: SpeleoUnwoundPushDialog,
    ask: () => useUIStore.setState({ activeDialog: 'speleodb-unwound-push', dialogData: {} }),
    confirm: () => click('speleodb-unwound-push-discard'),
    told: 'speleodb-unwound-push-changed',
    command: 'speleodb_discard_changes',
  },
  'Take the SpeleoDB version': {
    Dialog: SpeleoDivergenceDialog,
    ask: () => click('speleodb-divergence-take-remote'),
    confirm: () => click('speleodb-take-remote-destroy'),
    told: 'speleodb-take-remote-changed',
    command: 'speleodb_take_remote',
  },
  'the exit prompt': {
    Dialog: SpeleoExitDialog,
    ask: async () => {
      act(() => { void askSpeleoExit('close'); });
      await click('speleodb-exit-discard');
    },
    confirm: () => click('speleodb-exit-discard-confirm'),
    told: 'speleodb-exit-error',
    command: 'close_project',
    refusal: () => ({ success: false, error: 'The project changed after you were asked', warnings: [], line_ids: [] }),
  },
  Restore: {
    Dialog: SpeleoRestoreDialog,
    ask: async () => {
      act(() => useUIStore.setState({ activeDialog: 'speleodb-restore', dialogData: RESTORE }));
      answers.push(() => { throw { message: 'x', action: 'UnpushedLocalEdits', status: null, unpushed_local: {
        project_id: 'p1', local_path: '/p1.stalx', last_edit_at: null } }; });
      await click('speleodb-restore-confirm-btn');
      await screen.findByTestId('speleodb-restore-discard-offer-btn');
    },
    confirm: async () => {
      await click('speleodb-restore-discard-offer-btn');
      await click('speleodb-restore-discard-confirm-btn');
    },
    told: 'speleodb-restore-error',
    command: 'speleodb_restore_revision',
  },
};

describe('a discard question is about what was on screen when it was asked', () => {
  it.each(Object.entries(SURFACES))('%s', async (_name, { Dialog, ask, confirm, told, command, refusal }) => {
    const sent = () => ipc.mock.calls.filter(([cmd]) => cmd === command).map(([, args]) => args?.expected)
      .filter((expected) => expected !== undefined);
    if (Dialog === SpeleoDiscardChangesDialog || Dialog === SpeleoUnwoundPushDialog) await ask();
    render(<Dialog />);
    if (Dialog !== SpeleoDiscardChangesDialog && Dialog !== SpeleoUnwoundPushDialog) await ask();
    await waitFor(() => expect(ipc).toHaveBeenCalledWith('speleodb_project_access_at', expect.anything()));

    // Revision 13 lands while the question is up: the answer is still about 12.
    edits = 13;
    answers.push(refusal ?? refuse);
    await confirm();
    await waitFor(() => expect(sent()).toEqual([asked(12)]));
    expect(await screen.findByTestId(told)).toHaveTextContent(/project changed after you were asked/);

    // Still up, and the next press is about 13.
    answers.push(refusal ?? refuse);
    await confirm();
    await waitFor(() => expect(sent()).toEqual([asked(12), asked(13)]));
  });

  it('a cached copy: the prompt says it is asking again', () => {
    useUIStore.setState({ activeDialog: 'speleodb-unpushed-local', dialogData: {
      changed: true, summary: { id: 'p1', name: 'Cave' },
      unpushedLocal: { project_id: 'p1', local_path: '/p1.stalx', last_edit_at: null },
    } });
    render(<SpeleoUnpushedLocalDialog />);
    expect(screen.getByTestId('speleodb-unpushed-local-changed')).toHaveTextContent(/nothing was discarded/);
    // The destructive answer has to be armed again.
    expect(screen.queryByTestId('speleodb-unpushed-local-discard-warning')).toBeNull();
  });
});

describe('the explicit discard and its lock', () => {
  const discard = async (lock: unknown) => {
    const showToast = vi.fn();
    useUIStore.setState({ activeDialog: 'speleodb-discard-changes', dialogData: {}, showToast });
    answers.push(() => ({ kind: 'discarded', local_path: '/p1.stalx', lock }));
    render(<><SpeleoDiscardChangesDialog /><SpeleoReleaseFailedDialog /></>);
    await click('speleodb-discard-changes-release');
    return showToast;
  };

  it('a failed hand-back is not reported as released', async () => {
    const showToast = await discard({ kind: 'hand_back_failed', error: { message: 'HTTP 503', action: 'Retry', status: 503 } });
    expect(await screen.findByTestId('speleodb-release-failed-body')).toHaveTextContent(
      /Your changes were discarded.*could not hand back the SpeleoDB lock/);
    expect(screen.getByTestId('speleodb-release-failed-reason')).toHaveTextContent('HTTP 503');
    // The project stays open, so there is nothing to close and keep the lock of.
    expect(screen.queryByTestId('speleodb-release-failed-keep')).toBeNull();
    expect(screen.getByTestId('speleodb-release-failed-cancel')).toHaveTextContent('Not now');
    expect(showToast).not.toHaveBeenCalled();
    expect(useUIStore.getState().activeDialog).toBeNull();
    await click('speleodb-release-failed-retry');
    await waitFor(() => expect(ipc).toHaveBeenCalledWith('speleodb_release_lock', { projectId: 'p1' }));
    await waitFor(() => expect(screen.queryByTestId('speleodb-release-failed-dialog')).toBeNull());
  });

  it('a lock this session did not hold is not claimed as released', async () => {
    const showToast = await discard({ kind: 'not_held' });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining('no write lock'), expect.any(String), 'success'));
  });

  it('a history that forks leaves the slot to the divergence dialog', async () => {
    useUIStore.setState({ activeDialog: 'speleodb-discard-changes', dialogData: {} });
    // Already recorded: App's own effect does not fire again, and must not have to.
    useSpeleoStore.setState({ divergence: 'update' });
    answers.push(() => ({ kind: 'divergence_needed' }));
    render(<SpeleoDiscardChangesDialog />);
    await click('speleodb-discard-changes-keep');
    await waitFor(() => expect(useUIStore.getState().activeDialog).toBe('speleodb-divergence'));
  });

  it('leaving a project still offers Close and keep the lock', () => {
    render(<SpeleoReleaseFailedDialog />);
    act(() => { void askReleaseFailure('close', 'x', async () => ({ ok: true })); });
    expect(screen.getByTestId('speleodb-release-failed-keep')).toBeInTheDocument();
  });
});
