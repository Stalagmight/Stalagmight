/**
 * #649 - a project saved by a newer Stalagmight is refused by the backend with
 * `NEWER_SCHEMA`. Retry and repair cannot help, so the load hands it to the
 * error dialog with the one remedy (update) instead of the loading panel.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../../i18n';
import { useProjectStore } from '../projectStore';
import { useUIStore } from '../uiStore';

const invokeIpcMock = vi.hoisted(() => vi.fn());
const loadBinaryMock = vi.hoisted(() => vi.fn());

vi.mock('../../utils/ipc', () => ({ invokeIpc: invokeIpcMock }));
vi.mock('../../utils/loadProjectBinary', () => ({ loadProjectFullBinary: loadBinaryMock }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));

/** The one wording, as the backend's `NewerSchema` Display and `en.json` both say it. */
const WORDING =
  '"cave.stalx" was saved by a newer version of Stalagmight (file format 19; this version reads up to 18). Update Stalagmight to open it.';

/** The backend's refusal, in the shape `parseLoadError` reads. */
const REFUSAL = {
  code: 'NEWER_SCHEMA',
  message: WORDING,
  details: '/surveys/cave.stalx',
  newerSchema: { file: 'cave.stalx', found: 19, supported: 18 },
};

beforeEach(() => {
  vi.clearAllMocks();
  loadBinaryMock.mockRejectedValue(REFUSAL);
  invokeIpcMock.mockImplementation(async (command: string) => {
    if (command === 'list_recent_projects') return [];
    return undefined;
  });
  useUIStore.setState({ activeDialog: null, dialogData: {}, view: 'global' });
  useProjectStore.setState({
    project: null,
    loading: { loadingId: 0n, clientOpId: 0, isLoading: false, overallProgress: 0 },
  });
});

describe('loadProject NEWER_SCHEMA (#649)', () => {
  it('opens the error dialog naming the update, and leaves no loading panel', async () => {
    const result = await useProjectStore.getState().loadProject('/surveys/cave.stalx');

    expect(result.success).toBe(false);
    const ui = useUIStore.getState();
    expect(ui.activeDialog).toBe('error');
    expect(ui.dialogData).toEqual({
      title: i18n.t('newerSchema.open.title'),
      message: WORDING,
      hideReportHint: true,
    });
    // Rendered from the localized string with the payload's values, not relayed.
    expect(i18n.t('newerSchema.open.title')).not.toBe('newerSchema.open.title');
    const { loading } = useProjectStore.getState();
    expect(loading.isLoading).toBe(false);
    expect(loading.error).toBeUndefined();
    expect(ui.view).toBe('global');
  });

  it('interpolates the payload rather than relaying the backend text', async () => {
    loadBinaryMock.mockRejectedValue({
      ...REFUSAL,
      message: 'backend text',
      newerSchema: { file: 'other.stalx', found: 25, supported: 18 },
    });

    await useProjectStore.getState().loadProject('/surveys/other.stalx');

    expect(useUIStore.getState().dialogData.message).toBe(
      '"other.stalx" was saved by a newer version of Stalagmight (file format 25; this version reads up to 18). Update Stalagmight to open it.'
    );
  });

  it('falls back to the backend wording when the payload is missing', async () => {
    loadBinaryMock.mockRejectedValue({ ...REFUSAL, newerSchema: undefined });

    await useProjectStore.getState().loadProject('/surveys/cave.stalx');

    expect(useUIStore.getState().dialogData.message).toBe(WORDING);
  });

  it('stays quiet when a newer load took over', async () => {
    loadBinaryMock.mockImplementation(async () => {
      useProjectStore.setState((s) => ({ loading: { ...s.loading, clientOpId: s.loading.clientOpId + 99 } }));
      throw REFUSAL;
    });

    const result = await useProjectStore.getState().loadProject('/surveys/cave.stalx');

    expect(result.success).toBe(false);
    expect(useUIStore.getState().activeDialog).toBeNull();
  });
});

describe('project load refusals', () => {
  const cases = [
    { code: 'TOO_LARGE', title: 'Project file is too large', message: 'The file exceeds 256 MiB.' },
    { code: 'TOO_COMPLEX', title: "Project exceeds this version's limits", message: 'The file holds more than 100000 lines.' },
    { code: 'UNSUPPORTED_CONVENTIONS', title: 'Unsupported survey conventions', message: 'Length in feet is unsupported.' },
  ];

  it.each(cases)('explains $code without offering repair or a bug report', async ({ code, title, message }) => {
    loadBinaryMock.mockRejectedValue(JSON.stringify({ code, message, details: REFUSAL.details }));
    const open = vi.spyOn(useUIStore.getState(), 'openDialog');
    try {
      const result = await useProjectStore.getState().loadProject(REFUSAL.details);

      expect(result.success).toBe(false);
      expect(open).toHaveBeenCalledExactlyOnceWith('error', {
        title,
        message: expect.stringContaining(message),
        hideReportHint: true,
      });
      expect(useUIStore.getState().activeDialog).toBe('error');
      expect(useProjectStore.getState().loading.isLoading).toBe(false);
      expect(useProjectStore.getState().loading.error).toBeUndefined();
    } finally {
      open.mockRestore();
    }
  });

  it.each(cases)('ignores a superseded $code refusal', async ({ code, message }) => {
    loadBinaryMock.mockImplementation(async () => {
      useProjectStore.setState(s => ({ loading: { ...s.loading, clientOpId: s.loading.clientOpId + 1 } }));
      throw { code, message, details: REFUSAL.details };
    });

    await useProjectStore.getState().loadProject(REFUSAL.details);
    expect(useUIStore.getState().activeDialog).toBeNull();
    expect(useProjectStore.getState().loading.isLoading).toBe(true);
  });

  it.each(['CANNOT_CONVERT', 'UNSAFE_FILE', 'TIMEOUT', 'IO'])('keeps %s in the loading panel', async code => {
    const error = { message: 'Could not open this file.', details: REFUSAL.details };
    loadBinaryMock.mockRejectedValue({ code, ...error });
    await useProjectStore.getState().loadProject(REFUSAL.details);
    expect(useUIStore.getState().activeDialog).toBeNull();
    expect(useProjectStore.getState().loading.error).toEqual(error);
  });

  it('still offers recovery for a corrupt file', async () => {
    loadBinaryMock.mockRejectedValue({ code: 'CORRUPT', message: 'Truncated JSON', details: REFUSAL.details });
    await useProjectStore.getState().loadProject(REFUSAL.details);
    expect(useUIStore.getState().activeDialog).toBe('corruption-recovery');
    expect(useUIStore.getState().dialogData.corruptPath).toBe(REFUSAL.details);
  });
});
