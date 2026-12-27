/**
 * The Ariane export's notes reach the user.
 *
 * `export_tml` returns a note (a CODE and, for one that counts things, how
 * many) for what the `.tml` format cannot carry: mixed north references, a GPS
 * fix's accuracy, an entrance station's comment, ... Each changes what
 * the file MEANS relative to the project, and the export is the only moment
 * the user is looking at it.
 *
 * Before this, the only surface was a `tracing::warn` in the backend - which is
 * to say, none. The assertions below are about the wiring, not the copy: that a
 * code becomes a toast, that it is translated rather than shown raw, and that an
 * ordinary export stays silent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeIpcMock = vi.hoisted(() => vi.fn());
const showToastMock = vi.hoisted(() => vi.fn());

vi.mock('../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
  getErrorMessage: (e: unknown) => String(e),
}));

import { useProjectStore } from '../projectStore';
import { useUIStore } from '../uiStore';
import { TOAST_KEYS } from '../../utils/toastKeys';
import type { ExportNote } from '../../types/commands';

const note = (code: string, count: number | null = null): ExportNote => ({ code, count });

describe('exportTml surfaces the backend notes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(useUIStore.getState(), 'showToast').mockImplementation(showToastMock);
  });

  it('says nothing for an ordinary project', async () => {
    invokeIpcMock.mockResolvedValue([]);

    await useProjectStore.getState().exportTml('/tmp/cave.tml');

    expect(invokeIpcMock).toHaveBeenCalledWith(
      'export_tml',
      { path: '/tmp/cave.tml' },
      expect.anything(),
    );
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it('raises a warning toast, translated', async () => {
    invokeIpcMock.mockResolvedValue([note('azimuth-rotated-to-true')]);

    await useProjectStore.getState().exportTml('/tmp/cave.tml');

    expect(showToastMock).toHaveBeenCalledTimes(1);
    const [message, key, kind] = showToastMock.mock.calls[0] as [string, string, string];
    expect(key).toBe(TOAST_KEYS.EXPORT_NOTE);
    // `warning`, per docs/notifications.md: the export SUCCEEDED, with a caveat.
    expect(kind).toBe('warning');
    // Translated, not the raw code - a code on screen is the defect this asserts
    // against, and the i18n key has to exist for the message to differ from it.
    expect(message).not.toBe('azimuth-rotated-to-true');
    expect(message.length).toBeGreaterThan(0);
  });

  it('translates the unresolved-mix note too', async () => {
    invokeIpcMock.mockResolvedValue([note('azimuth-mixed-unresolved')]);

    await useProjectStore.getState().exportTml('/tmp/cave.tml');

    const [message] = showToastMock.mock.calls[0] as [string];
    expect(message).not.toBe('azimuth-mixed-unresolved');
  });

  /**
   * Demo issue N-14: a comment on an entrance station has no place in the
   * file (its row is a START), so the export says it left it out.
   */
  it('translates the left-out station comments note', async () => {
    invokeIpcMock.mockResolvedValue([note('station-comments-not-written', 2)]);

    await useProjectStore.getState().exportTml('/tmp/cave.tml');

    const [message, key, kind] = showToastMock.mock.calls[0] as [string, string, string];
    expect(message).not.toBe('station-comments-not-written');
    expect(message).toContain('entrance stations');
    expect(key).toBe(TOAST_KEYS.EXPORT_NOTE);
    expect(kind).toBe('warning');
  });

  /**
   * XML 1.0 illegal characters removed during Ariane export surface as a
   * non-blocking warning toast.
   */
  it('translates the invalid XML characters removed note', async () => {
    invokeIpcMock.mockResolvedValue([note('invalid-xml-chars-removed', 3)]);

    await useProjectStore.getState().exportTml('/tmp/cave.tml');

    const [message, key, kind] = showToastMock.mock.calls[0] as [string, string, string];
    expect(message).not.toBe('invalid-xml-chars-removed');
    expect(message.length).toBeGreaterThan(0);
    expect(key).toBe(TOAST_KEYS.EXPORT_NOTE);
    expect(kind).toBe('warning');
  });

  /**
   * Ariane pins every GPS fix, so one the app only pulls the survey
   * toward (it has an accuracy) can bend the survey much harder there. The
   * words are asserted whole: the count picks the singular or the plural, and
   * a missing form would show the code or a bare "{{count}}".
   */
  it.each([
    [1, 'Ariane pins 1 GPS fix exactly, ignoring its accuracy'],
    [2, 'Ariane pins 2 GPS fixes exactly, ignoring their accuracy'],
    [12, 'Ariane pins 12 GPS fixes exactly, ignoring their accuracy'],
  ])('counts the GPS fixes whose accuracy Ariane ignores: %i', async (count, words) => {
    invokeIpcMock.mockResolvedValue([note('gps-accuracy-not-written', count)]);

    await useProjectStore.getState().exportTml('/tmp/cave.tml');

    expect(showToastMock.mock.calls).toEqual([
      [words, TOAST_KEYS.EXPORT_NOTE, 'warning'],
    ]);
  });

  /**
   * A backend that grows another note must not crash the export: an unknown
   * code falls back to itself rather than rendering the i18n key path.
   */
  it('falls back to the code for a note this build does not know', async () => {
    invokeIpcMock.mockResolvedValue([note('azimuth-something-new')]);

    await useProjectStore.getState().exportTml('/tmp/cave.tml');

    const [message] = showToastMock.mock.calls[0] as [string];
    expect(message).toBe('azimuth-something-new');
  });

  /**
   * Several notes from ONE export are one toast, a line each: a small window
   * shows two toasts at most, so a toast each would push the first ones out.
   */
  it('says every note of one export in one toast', async () => {
    invokeIpcMock.mockResolvedValue([
      note('azimuth-rotated-to-true'),
      note('gps-accuracy-not-written', 2),
      note('azimuth-something-new'),
    ]);

    await useProjectStore.getState().exportTml('/tmp/cave.tml');

    expect(showToastMock.mock.calls).toEqual([
      [
        'Bearings rotated to true north for Ariane\n' +
          'Ariane pins 2 GPS fixes exactly, ignoring their accuracy\n' +
          'azimuth-something-new',
        TOAST_KEYS.EXPORT_NOTE,
        'warning',
      ],
    ]);
  });

  /** A command that returns nothing at all (an older backend) is not a crash. */
  it('tolerates a missing notes array', async () => {
    invokeIpcMock.mockResolvedValue(undefined);

    await expect(useProjectStore.getState().exportTml('/tmp/cave.tml')).resolves.toBeUndefined();
    expect(showToastMock).not.toHaveBeenCalled();
  });
});
