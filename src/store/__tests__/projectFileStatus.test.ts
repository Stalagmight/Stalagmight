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
import { FILE_STATUS_CLEARED, selectOnlyConversionUnsaved, selectProjectModified } from '../projectFileStatusActions';
import { askAboutUnrecognisedShotKinds } from '../unrecognisedShotKinds';
import { applySpeleoTreeReplacement } from '../../utils/speleoTreeReplacement';
import type { ConversionNoticeView } from '../../types/ipc/ConversionNoticeView';
import type { UnrecognisedShotKind } from '../../types/ipc/UnrecognisedShotKind';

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
      command === 'project_read_only_reason' ? 'made with a newer Stalagmight; it requires features this version does not know: lofts' : null,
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
    let release: (v: string) => void = () => {};
    ipc.mockImplementation((command: string) =>
      command === 'project_read_only_reason' ? new Promise<string>((r) => (release = r)) : Promise.resolve(null),
    );
    const pending = useProjectStore.getState().checkFileStatus();
    useProjectStore.setState({ project: { file_path: '/b.stalx', created_at: 't1' } as never });
    release('made with a newer Stalagmight');
    await pending;

    expect(useProjectStore.getState().fileReadOnlyReason).toBeNull();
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

describe('unrecognised shot kinds IPC serialization', () => {
  const sampleShot: UnrecognisedShotKind = {
    line_id: 0,
    shot_id: 1,
    shot_number: 2,
    line_name: 'Main',
    raw_value: '7',
  };

  it('serializes loadingId as a JSON-safe number from both checkFileStatus and bigint callers', async () => {
    const payloads: string[] = [];
    ipc.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      const encoded = JSON.stringify(args ?? null);
      if (command === 'take_unrecognised_shot_kinds') {
        payloads.push(encoded);
        return [sampleShot];
      }
      return null;
    });

    useUIStore.setState({ activeDialog: null, dialogData: {} });
    await useProjectStore.getState().checkFileStatus();
    expect(payloads).toEqual(['{"loadingId":0}']);
    expect(useUIStore.getState().activeDialog).toBe('unrecognised-shot-kind');
    expect(useUIStore.getState().dialogData.shots).toEqual([sampleShot]);

    useUIStore.setState({ activeDialog: null, dialogData: {} });
    await askAboutUnrecognisedShotKinds(42n, () => true);
    expect(payloads).toEqual(['{"loadingId":0}', '{"loadingId":42}']);
    expect(useUIStore.getState().activeDialog).toBe('unrecognised-shot-kind');
    expect(useUIStore.getState().dialogData.shots).toEqual([sampleShot]);
  });

  it('skips IPC when loadingId is outside the safe non-negative integer range', async () => {
    ipc.mockImplementation(async (_command: string, args?: Record<string, unknown>) => {
      JSON.stringify(args ?? null);
      return [sampleShot];
    });
    useUIStore.setState({ activeDialog: null, dialogData: {} });

    await askAboutUnrecognisedShotKinds(BigInt(Number.MAX_SAFE_INTEGER) + 1n, () => true);
    await askAboutUnrecognisedShotKinds(-1n, () => true);
    await askAboutUnrecognisedShotKinds(Number.NaN, () => true);

    expect(ipc).not.toHaveBeenCalled();
    expect(useUIStore.getState().activeDialog).toBeNull();
  });

  it('overlapping checkFileStatus calls still open the dialog when the first take resolves last', async () => {
    let releaseFirstTake: (shots: UnrecognisedShotKind[]) => void = () => {};
    let takeCalls = 0;
    ipc.mockImplementation((command: string) => {
      if (command === 'take_unrecognised_shot_kinds') {
        takeCalls += 1;
        if (takeCalls === 1) {
          return new Promise<UnrecognisedShotKind[]>((resolve) => {
            releaseFirstTake = resolve;
          });
        }
        return Promise.resolve([]);
      }
      return Promise.resolve(null);
    });

    useUIStore.setState({ activeDialog: null, dialogData: {} });
    const first = useProjectStore.getState().checkFileStatus();
    // Wait until the first check has issued its take_unrecognised_shot_kinds call.
    for (let i = 0; i < 10 && takeCalls === 0; i += 1) {
      await Promise.resolve();
    }
    expect(takeCalls).toBe(1);

    const second = useProjectStore.getState().checkFileStatus();
    await second;
    expect(takeCalls).toBe(2);
    expect(useUIStore.getState().activeDialog).toBeNull();

    releaseFirstTake([sampleShot]);
    await first;
    expect(useUIStore.getState().activeDialog).toBe('unrecognised-shot-kind');
    expect(useUIStore.getState().dialogData.shots).toEqual([sampleShot]);
  });

  it('checkUnrecognisedShotKinds opens the dialog without draining take_conversion_notice', async () => {
    const called: string[] = [];
    ipc.mockImplementation(async (command: string) => {
      called.push(command);
      if (command === 'take_unrecognised_shot_kinds') return [sampleShot];
      return null;
    });

    useUIStore.setState({ activeDialog: null, dialogData: {} });
    await useProjectStore.getState().checkUnrecognisedShotKinds();

    expect(called).toEqual(['take_unrecognised_shot_kinds']);
    expect(useUIStore.getState().activeDialog).toBe('unrecognised-shot-kind');
    expect(useUIStore.getState().dialogData.shots).toEqual([sampleShot]);

    // Switching projects before the reply lands suppresses the stale dialog.
    let releaseStale: (shots: UnrecognisedShotKind[]) => void = () => {};
    ipc.mockImplementation((command: string) =>
      command === 'take_unrecognised_shot_kinds'
        ? new Promise<UnrecognisedShotKind[]>((resolve) => {
            releaseStale = resolve;
          })
        : Promise.resolve(null),
    );
    useUIStore.setState({ activeDialog: null, dialogData: {} });
    const pending = useProjectStore.getState().checkUnrecognisedShotKinds();
    useProjectStore.setState({ project: { file_path: '/other.stalx', created_at: 't2' } as never });
    releaseStale([sampleShot]);
    await pending;
    expect(useUIStore.getState().activeDialog).toBeNull();
  });

  it('preserves one-shot conversionNotice across fast_forwarded start-editing unlock and tree replacement', async () => {
    let pendingNotice: ConversionNoticeView | null = {
      source: 'old_format',
      changes: ['1 station moved by 0.25 m'],
      details: [],
      change_parts: [[]],
      detail_parts: [],
      brings_back: false,
      merges_opened: false,
      unsaved: false,
      file: 'not_yet_saved',
    };
    let takeNoticeCalls = 0;
    ipc.mockImplementation(async (command: string) => {
      if (command === 'take_conversion_notice') {
        takeNoticeCalls += 1;
        const taken = pendingNotice;
        pendingNotice = null;
        return taken;
      }
      if (command === 'take_unrecognised_shot_kinds') return [];
      return null;
    });

    const origRefresh = useProjectStore.getState().refreshProjectState;
    const origHistory = useProjectStore.getState().checkHistoryDiscarded;
    const origLink = useSpeleoStore.getState().refreshLinkStatus;
    useProjectStore.setState({
      refreshProjectState: vi.fn(async () => {}) as never,
      checkHistoryDiscarded: vi.fn(async () => {}) as never,
    });
    useSpeleoStore.setState({
      projectLinkKind: 'linked',
      link: { editState: 'read_only' } as never,
      refreshLinkStatus: vi.fn(async () => {}) as never,
    } as never);

    try {
      // Simulate fast_forwarded unlock: applyStartEditing flips speleoCanEdit
      // to true, which runs checkUnrecognisedShotKinds (NOT checkFileStatus).
      useSpeleoStore.getState().applyStartEditing({ kind: 'fast_forwarded', local_path: '/a.stalx' });
      await useProjectStore.getState().checkUnrecognisedShotKinds();
      expect(takeNoticeCalls).toBe(0);

      // Then applySpeleoTreeReplacement clears FILE_STATUS_CLEARED and runs
      // checkFileStatus(), which takes the notice once and keeps it visible.
      const applied = await applySpeleoTreeReplacement(undefined, true);
      expect(applied).toBe(true);
      await vi.waitFor(() => {
        expect(useProjectStore.getState().conversionNotice?.changes).toEqual(['1 station moved by 0.25 m']);
      });
      expect(takeNoticeCalls).toBe(1);
    } finally {
      useProjectStore.setState({
        refreshProjectState: origRefresh,
        checkHistoryDiscarded: origHistory,
      });
      useSpeleoStore.setState({ refreshLinkStatus: origLink } as never);
    }
  });
});
