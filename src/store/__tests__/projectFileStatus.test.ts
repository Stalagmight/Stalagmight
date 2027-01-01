/**
 * The open FILE's status on the `.stalx` v2 model (plan 6.4, 6.5, 7.2.10):
 * - a file made with a newer Stalagmight is read-only, and the editing gate
 *   says so (`'project'`);
 * - the old-format conversion notice is taken once and kept until dismissed;
 * - a warning ignore rides the save, so it dirties the project.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectStore } from '../projectStore';
import { useSpeleoStore } from '../speleoStore';
import { useUIStore } from '../uiStore';
import { editingBlockedReasonNow, isEditingBlockedNow } from '../../hooks/useEditingBlocked';
import {
  FILE_STATUS_CLEARED,
  FORMAT_UPGRADE_DIALOG,
  selectOnlyConversionUnsaved,
  selectProjectModified,
} from '../projectFileStatusActions';
import { READ_ONLY_FILE_NOTICE } from '../../utils/editErrors';
import type { ConversionNoticeView } from '../../types/ipc/ConversionNoticeView';
import type { ReadOnlyReasonView } from '../../types/ipc/ReadOnlyReasonView';

const ipc = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ipc', () => ({ invokeIpc: ipc }));

beforeEach(() => {
  ipc.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  useProjectStore.setState({
    ...FILE_STATUS_CLEARED,
    project: { file_path: '/a.stalx', created_at: 't0' } as never,
    isDirty: false,
  });
  // A confirmed-local project in Survey: nothing else blocks editing.
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' } as never);
  useUIStore.setState({ appMode: 'survey', geometryMode: 'measured' } as never);
});

describe('checkFileStatus', () => {
  it('reads why a file is read-only and blocks editing on it', async () => {
    ipc.mockImplementation(async (command: string) =>
      command === 'project_read_only_reason'
        ? { text: 'made with a newer Stalagmight; it requires features this version does not know: lofts', awaiting_upgrade: null }
        : null,
    );
    expect(isEditingBlockedNow()).toBe(false);

    await useProjectStore.getState().checkFileStatus();

    expect(useProjectStore.getState().fileReadOnlyReason).toContain('lofts');
    expect(isEditingBlockedNow()).toBe(true);
    expect(editingBlockedReasonNow()).toBe('project');
  });

  it('keeps the conversion notice a second (StrictMode) check cannot take again', async () => {
    let notice: ConversionNoticeView | null = {
      source: 'old_format',
      changes: ['3 stations moved by up to 0.42 m'],
      details: [],
      change_parts: [[]],
      detail_parts: [],
      brings_back: false,
      merges_opened: false,
      unsaved: false,
      file: 'not_yet_saved',
    };
    ipc.mockImplementation(async (command: string) => {
      if (command !== 'take_conversion_notice') return null;
      const taken = notice;
      notice = null;
      return taken;
    });

    await useProjectStore.getState().checkFileStatus();
    await useProjectStore.getState().checkFileStatus();

    expect(useProjectStore.getState().conversionNotice?.changes).toEqual(['3 stations moved by up to 0.42 m']);
    useProjectStore.getState().dismissConversionNotice();
    expect(useProjectStore.getState().conversionNotice).toBeNull();
  });

  it("does not paint one file's status over the next one opened meanwhile", async () => {
    let release: (v: ReadOnlyReasonView) => void = () => {};
    ipc.mockImplementation((command: string) =>
      command === 'project_read_only_reason' ? new Promise<ReadOnlyReasonView>((r) => (release = r)) : Promise.resolve(null),
    );
    const pending = useProjectStore.getState().checkFileStatus();
    useProjectStore.setState({ project: { file_path: '/b.stalx', created_at: 't1' } as never });
    release({ text: 'made with a newer Stalagmight', awaiting_upgrade: null });
    await pending;

    expect(useProjectStore.getState().fileReadOnlyReason).toBeNull();
  });
});

/**
 * An older-format project waits read-only for the user's upgrade: the open
 * asks (the dialog), the edit gate says why, and the accept makes it
 * editable with the kept original named. Injection: drop the dialog open
 * from checkFileStatus, or the field clears from acceptFormatUpgrade, and
 * these fail.
 */
describe('the format upgrade', () => {
  const awaiting: ReadOnlyReasonView = {
    text: 'in an older format, awaiting upgrade',
    awaiting_upgrade: { mismatch: null, held_by_speleodb: false, can_upgrade: true, backups_dir: '/backups' },
  };

  beforeEach(() => {
    useUIStore.setState({ activeDialog: null } as never);
  });

  const saved = { success: true, saved_path: '/a.stalx', error: null, warnings: [], line_ids: [], legacy_converted: 'saved' };

  it('asks on open, and Upgrade saves it in the new format', async () => {
    ipc.mockImplementation(async (command: string) => {
      if (command === 'project_read_only_reason') return awaiting;
      if (command === 'project_file_is_legacy') return true;
      if (command === 'accept_format_upgrade') return { kept_path: '/backups/a.pre-v2.stalx', saved };
      return null;
    });
    const showToast = vi.spyOn(useUIStore.getState(), 'showToast');

    await useProjectStore.getState().checkFileStatus();

    expect(useUIStore.getState().activeDialog).toBe(FORMAT_UPGRADE_DIALOG);
    expect(useProjectStore.getState().formatUpgrade?.can_upgrade).toBe(true);
    expect(isEditingBlockedNow()).toBe(true);
    expect(READ_ONLY_FILE_NOTICE()).toContain('older format');

    expect(await useProjectStore.getState().acceptFormatUpgrade(false)).toBe(true);

    expect(ipc).toHaveBeenCalledWith('accept_format_upgrade', { acknowledgeMismatch: false }, expect.anything());
    const state = useProjectStore.getState();
    expect(state.formatUpgrade).toBeNull();
    expect(state.fileReadOnlyReason).toBeNull();
    expect(state.formatUpgradeKept).toBe('/backups/a.pre-v2.stalx');
    expect(state.legacyFileOnDisk).toBe(false);
    expect(isEditingBlockedNow()).toBe(false);
    expect(useUIStore.getState().activeDialog).toBeNull();
    // The kept banner says it was upgraded: no toast says it again.
    expect(showToast).not.toHaveBeenCalled();
  });

  it('leaves it editable on the old file, and says why, when the save fails', async () => {
    ipc.mockImplementation(async (command: string) => {
      if (command === 'project_read_only_reason') return awaiting;
      if (command === 'project_file_is_legacy') return true;
      if (command === 'accept_format_upgrade') {
        return {
          kept_path: '/backups/a.pre-v2.stalx',
          saved: { success: false, error: 'Failed to save project: disk full', warnings: [], line_ids: [] },
        };
      }
      return null;
    });
    await useProjectStore.getState().checkFileStatus();

    expect(await useProjectStore.getState().acceptFormatUpgrade(false)).toBe(false);

    const state = useProjectStore.getState();
    expect(state.formatUpgrade).toBeNull();
    expect(isEditingBlockedNow()).toBe(false);
    expect(state.formatUpgradeKept).toBeNull();
    expect(state.legacyFileOnDisk).toBe(true);
    expect(useUIStore.getState().activeDialog).toBe('error');
  });

  it('drops an accept that answers after another project opened', async () => {
    let answer: (value: unknown) => void = () => {};
    ipc.mockImplementation(async (command: string) => {
      if (command === 'project_read_only_reason') return awaiting;
      if (command === 'accept_format_upgrade') return new Promise((resolve) => (answer = resolve));
      return null;
    });
    await useProjectStore.getState().checkFileStatus();

    const accepting = useProjectStore.getState().acceptFormatUpgrade(false);
    useProjectStore.setState({ project: { file_path: '/b.stalx', created_at: 't1' } as never });
    answer({ kept_path: '/backups/a.pre-v2.stalx', saved });

    expect(await accepting).toBe(false);
    expect(useProjectStore.getState().formatUpgradeKept).toBeNull();
    expect(useProjectStore.getState().formatUpgrade).not.toBeNull();
  });

  it('asks the linked server on open, and asks again once it accepts the new format', async () => {
    const held = { ...awaiting.awaiting_upgrade!, held_by_speleodb: true, can_upgrade: false };
    let accepts = false;
    ipc.mockImplementation(async (command: string) => {
      if (command === 'project_read_only_reason') return { ...awaiting, awaiting_upgrade: held };
      if (command === 'check_format_upgrade') {
        return { ...awaiting, awaiting_upgrade: { ...held, can_upgrade: accepts } };
      }
      return null;
    });

    await useProjectStore.getState().checkFileStatus();
    await vi.waitFor(() => expect(ipc).toHaveBeenCalledWith('check_format_upgrade', undefined, expect.anything()));
    useUIStore.setState({ activeDialog: null } as never);

    accepts = true;
    await useProjectStore.getState().refreshReadOnlyReason();

    expect(useProjectStore.getState().formatUpgrade?.can_upgrade).toBe(true);
    expect(useUIStore.getState().activeDialog).toBe(FORMAT_UPGRADE_DIALOG);
  });

  it('forgets why the file was read-only once the store is cleared', async () => {
    ipc.mockImplementation(async (command: string) => (command === 'project_read_only_reason' ? awaiting : null));
    await useProjectStore.getState().checkFileStatus();
    expect(READ_ONLY_FILE_NOTICE()).toContain('older format');

    useProjectStore.setState({ ...FILE_STATUS_CLEARED, fileReadOnlyReason: 'made with a newer Stalagmight' });

    expect(READ_ONLY_FILE_NOTICE()).not.toContain('older format');
  });

  it('keeps the project read-only when the backend refuses', async () => {
    ipc.mockImplementation(async (command: string) => {
      if (command === 'project_read_only_reason') return awaiting;
      if (command === 'accept_format_upgrade') throw new Error('UPGRADE_REFUSED: not yet');
      return null;
    });
    await useProjectStore.getState().checkFileStatus();

    await expect(useProjectStore.getState().acceptFormatUpgrade(false)).rejects.toThrow('UPGRADE_REFUSED');

    expect(useProjectStore.getState().formatUpgrade).not.toBeNull();
    expect(isEditingBlockedNow()).toBe(true);
  });

  it('does not open the prompt over another dialog', async () => {
    useUIStore.setState({ activeDialog: 'settings' } as never);
    ipc.mockImplementation(async (command: string) => (command === 'project_read_only_reason' ? awaiting : null));

    await useProjectStore.getState().checkFileStatus();

    expect(useUIStore.getState().activeDialog).toBe('settings');
    expect(useProjectStore.getState().formatUpgrade).not.toBeNull();
  });
});

describe('a warning ignore rides the save', () => {
  it('dirties the project when the backend says the ignore is unsaved', async () => {
    ipc.mockImplementation(async (command: string) => {
      if (command === 'has_unsaved_changes') return true;
      if (command === 'get_project_warnings') return [];
      return undefined;
    });

    await useProjectStore.getState().resolveWarning(1, 100000, 'LONG_SHOT');

    expect(useProjectStore.getState().isDirty).toBe(true);
    expect(ipc).toHaveBeenCalledWith('has_unsaved_changes', undefined, expect.anything());
  });

  it('leaves a clean project clean when the backend has nothing unsaved', async () => {
    ipc.mockImplementation(async (command: string) => {
      if (command === 'has_unsaved_changes') return false;
      if (command === 'get_project_warnings') return [];
      return undefined;
    });

    await useProjectStore.getState().unresolveWarning(1, 100000, 'LONG_SHOT');

    expect(useProjectStore.getState().isDirty).toBe(false);
  });

  it('assumes unsaved when the flag cannot be read', async () => {
    ipc.mockImplementation(async (command: string) => {
      if (command === 'has_unsaved_changes') throw new Error('gone');
      if (command === 'get_project_warnings') return [];
      return undefined;
    });

    await useProjectStore.getState().resolveWarning(1, 100000, 'LONG_SHOT');

    expect(useProjectStore.getState().isDirty).toBe(true);
  });
});

/**
 * The save that converts a project opened from a 0.6.0 file (demo issue I-5):
 * the banner stops promising that the next save will, and says it was saved;
 * with no banner showing, a toast says so instead (one event, one surface).
 * Injection: drop the `legacy_converted` branch from the save action and the
 * banner keeps "the next time you save" after the save, and no toast shows.
 */
describe('the converting save', () => {
  const notice: ConversionNoticeView = {
    source: 'old_format',
    changes: ['1 station moved by 0.40 m'],
    details: [],
    change_parts: [[]],
    detail_parts: [],
    brings_back: false,
    merges_opened: false,
    unsaved: false,
    file: 'not_yet_saved',
  };
  const saving = (legacy_converted?: 'saved' | 'saved_as_new_file') =>
    ipc.mockImplementation(async (command: string) =>
      command === 'save_project'
        ? { success: true, saved_path: '/a.stalx', warnings: [], error: null, line_ids: [], legacy_converted }
        : null,
    );

  it('turns the banner to saved, with no toast', async () => {
    const toast = vi.spyOn(useUIStore.getState(), 'showToast');
    useProjectStore.setState({ conversionNotice: notice });
    saving('saved');
    await useProjectStore.getState().saveProject();
    expect(useProjectStore.getState().conversionNotice?.file).toBe('saved');
    expect(toast).not.toHaveBeenCalledWith(expect.anything(), 'legacy-converted', expect.anything());
  });

  it('says a Save As elsewhere left the original as it was', async () => {
    useProjectStore.setState({ conversionNotice: notice });
    saving('saved_as_new_file');
    await useProjectStore.getState().saveProject('/b.stalx');
    expect(useProjectStore.getState().conversionNotice?.file).toBe('saved_as_new_file');
  });

  it('confirms with a toast when no banner shows', async () => {
    const toast = vi.fn();
    useUIStore.setState({ showToast: toast } as never);
    saving('saved');
    await useProjectStore.getState().saveProject();
    expect(useProjectStore.getState().conversionNotice).toBeNull();
    expect(toast).toHaveBeenCalledWith(
      'Saved in the new format; the original is kept in Recent Projects',
      'legacy-converted',
      'success',
    );
  });

  it('says nothing for a save that converted nothing', async () => {
    const toast = vi.fn();
    useUIStore.setState({ showToast: toast } as never);
    useProjectStore.setState({ conversionNotice: { ...notice, file: 'saved' } });
    saving(undefined);
    await useProjectStore.getState().saveProject();
    expect(useProjectStore.getState().conversionNotice?.file).toBe('saved');
    expect(toast).not.toHaveBeenCalled();
  });
});

/**
 * Demo issue N-6: the status bar said "Saved" while the file on disk was still
 * the 0.6.0 file, including for a conversion that raised no notice at all. The
 * file status now reads whether the file is still a 0.6.0 file (a peek), and
 * the converting save (to the file or a Save As elsewhere) clears it.
 * Injection: dropping the `project_file_is_legacy` read from checkFileStatus,
 * or the clear from noteLegacyConverted, fails these.
 */
describe('the old format on disk', () => {
  const legacyOpen = (legacy: boolean) =>
    ipc.mockImplementation(async (command: string) => {
      if (command === 'project_file_is_legacy') return legacy;
      if (command === 'save_project') {
        return { success: true, saved_path: '/a.stalx', warnings: [], error: null, line_ids: [], legacy_converted: 'saved' };
      }
      return null;
    });

  it('is read with the file status, even when the conversion raised no notice', async () => {
    legacyOpen(true);
    await useProjectStore.getState().checkFileStatus();
    expect(useProjectStore.getState().legacyFileOnDisk).toBe(true);
    expect(useProjectStore.getState().conversionNotice).toBeNull();
    expect(ipc).toHaveBeenCalledWith('project_file_is_legacy', undefined, expect.anything());
  });

  it('is false for a version 2 file', async () => {
    legacyOpen(false);
    await useProjectStore.getState().checkFileStatus();
    expect(useProjectStore.getState().legacyFileOnDisk).toBe(false);
  });

  it('ends with the converting save', async () => {
    legacyOpen(true);
    await useProjectStore.getState().checkFileStatus();
    await useProjectStore.getState().saveProject();
    expect(useProjectStore.getState().legacyFileOnDisk).toBe(false);
  });

  it('is cleared with the rest of the file status on load, create and close', () => {
    expect(FILE_STATUS_CLEARED.legacyFileOnDisk).toBe(false);
  });
});

/**
 * Opening the old file changed its survey (a torn merge became a loop closure,
 * a line moved): the project is modified though nobody edited it, until the
 * converting save. `isDirty` stays out of it, because it arms autosave, which
 * would convert a file the user has only looked at.
 * Injection: drop `conversionUnsaved` from checkFileStatus and the project
 * reads as unmodified; set `isDirty` there instead and the second case fails.
 */
describe('a survey the open changed', () => {
  const opened: ConversionNoticeView = {
    source: 'old_format',
    changes: ['the merge of Main / 4 and Side / 3, 12.04 m apart, is now a loop closure'],
    details: [],
    change_parts: [[]],
    detail_parts: [],
    brings_back: false,
    merges_opened: true,
    unsaved: true,
    file: 'not_yet_saved',
  };
  const opening = (notice: ConversionNoticeView | null) => {
    let left = notice;
    ipc.mockImplementation(async (command: string) => {
      if (command === 'project_file_is_legacy') return true;
      if (command === 'take_conversion_notice') {
        const taken = left;
        left = null;
        return taken;
      }
      if (command === 'save_project') {
        return { success: true, saved_path: '/a.stalx', warnings: [], error: null, line_ids: [], legacy_converted: 'saved' };
      }
      return null;
    });
  };
  const modified = () => selectProjectModified(useProjectStore.getState());

  it('is modified, also after a second check and a dismissed banner', async () => {
    opening(opened);
    await useProjectStore.getState().checkFileStatus();
    await useProjectStore.getState().checkFileStatus();
    useProjectStore.getState().dismissConversionNotice();
    expect(modified()).toBe(true);
    expect(selectOnlyConversionUnsaved(useProjectStore.getState())).toBe(true);
  });

  it('leaves isDirty, which arms autosave, alone', async () => {
    opening(opened);
    await useProjectStore.getState().checkFileStatus();
    expect(useProjectStore.getState().isDirty).toBe(false);
  });

  it('ends with the converting save', async () => {
    opening(opened);
    await useProjectStore.getState().checkFileStatus();
    await useProjectStore.getState().saveProject();
    expect(modified()).toBe(false);
  });

  it('is the user\'s own change once they edit', async () => {
    opening(opened);
    await useProjectStore.getState().checkFileStatus();
    useProjectStore.setState({ isDirty: true });
    expect(modified()).toBe(true);
    expect(selectOnlyConversionUnsaved(useProjectStore.getState())).toBe(false);
  });

  it('is not claimed for a conversion that only shows names differently', async () => {
    opening({ ...opened, merges_opened: false, unsaved: false });
    await useProjectStore.getState().checkFileStatus();
    expect(useProjectStore.getState().conversionNotice).not.toBeNull();
    expect(modified()).toBe(false);
  });

  it('belongs to the project it was read for', async () => {
    opening(opened);
    const check = useProjectStore.getState().checkFileStatus();
    useProjectStore.setState({ ...FILE_STATUS_CLEARED, project: { file_path: '/b.stalx', created_at: 't1' } as never });
    await check;
    expect(modified()).toBe(false);
  });
});
