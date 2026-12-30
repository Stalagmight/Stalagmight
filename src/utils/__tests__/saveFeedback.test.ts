import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ipc')>()),
  invokeIpc: vi.fn(),
}));

import {
  autosaveFailureMessage,
  surfaceCommandFailure,
  surfaceSaveFailure,
  surfaceImportFailure,
  completeImportToSingleView,
  finalizeDeferredSaveWarnings,
  deferredSaveWarnings,
  presentImportReceipt,
  finishImportWithoutOrphanSuggestions,
  type ImportDialogUi,
  type ImportReceiptWithUnanchoredCount,
} from '../saveFeedback';
import { importReceiptSummaryParts, partitionImportReceiptNotes } from '../importReceipt';
import { invokeIpc } from '../ipc';
import i18n from '../../i18n';
import {
  EXTERNALLY_MODIFIED,
  FILE_EXISTS,
  FILE_MISSING,
  FS_PATH_NOT_FOUND,
  FS_PATH_TOO_LONG,
  FS_PERMISSION_DENIED,
  IGNORES_UNREADABLE,
  READ_ONLY_FILE,
} from '../saveErrors';
import { useUIStore } from '../../store/uiStore';
import type { ValidationWarning } from '../../types/ipc/ValidationWarning';
import type { ImportReceipt } from '../../types/ipc/ImportReceipt';

const invokeIpcMock = vi.mocked(invokeIpc);

const mockUi = (): ImportDialogUi & { [K in keyof ImportDialogUi]: ReturnType<typeof vi.fn> } => ({
  closeDialog: vi.fn(),
  setView: vi.fn(),
  triggerFitToBounds: vi.fn(),
  openDialog: vi.fn(),
  showToast: vi.fn(),
});

const receiptFixture = (warnings: string[] = []): ImportReceipt => ({
  source_format: 'Ariane TML',
  file_name: 'cave.tml',
  lines_found: 2,
  lines_imported: 2,
  shot_count: 40,
  closures_requested: 0,
  closures_created: 0,
  unit_conversion: null,
  warnings,
  info: [],
  zero_datum_created: null,
});

describe('surfaceSaveFailure', () => {
  it('opens the save prompt for a file another program changed', () => {
    const openDialog = vi.fn();
    const error = `${EXTERNALLY_MODIFIED}: cave.stalx was changed by another program`;

    surfaceSaveFailure(error, openDialog);

    expect(openDialog).toHaveBeenCalledWith('save-conflict', { error });
  });

  // Demo issue N-1: a save of a read-only file is turned away like any edit of
  // it, so it gets the worded warning toast typing and Ctrl+Z get, once, and
  // never the "Save Failed ... report it as a bug" dialog. Injection: dropping
  // the 'read-only-file' branch of surfaceSaveFailure opens the error dialog.
  it('says a read-only file was made with a newer Stalagmight, as a toast and never the error dialog', () => {
    useUIStore.getState().clearToast();
    const openDialog = vi.fn();
    const error = `${READ_ONLY_FILE}: this project was made with a newer Stalagmight`;

    surfaceSaveFailure(error, openDialog);
    surfaceSaveFailure(error, openDialog, { title: 'Detach Failed' });

    expect(openDialog).not.toHaveBeenCalled();
    const toasts = useUIStore.getState().toasts.filter((toast) => toast.key === 'edit-disabled');
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.kind).toBe('warning');
    expect(toasts[0]?.message).toBe(i18n.t('editGate.readOnlyFileNotice'));
    expect(toasts[0]?.message).toContain('made with a newer version of Stalagmight');
    expect(toasts[0]?.message).not.toContain(READ_ONLY_FILE);
    useUIStore.getState().clearToast();
  });

  it('shows the error dialog for a real failure', () => {
    const openDialog = vi.fn();

    surfaceSaveFailure('Disk full', openDialog);

    expect(openDialog).toHaveBeenCalledWith('error', {
      message: 'Disk full',
      title: 'Save Failed',
    });
  });

  // [#517] The refusal when the ignore list cannot be read names its own cause:
  // the error dialog shows the backend's sentence, without its marker.
  it('shows the unreadable-ignore-list refusal', () => {
    const openDialog = vi.fn();

    surfaceSaveFailure(
      `${IGNORES_UNREADABLE}: Can't save: this project's list of ignored warnings could not be read (the resolved_warnings table has no warning_code column). Saving would rewrite the file without them, so nothing was written - the file on disk is unchanged.`,
      openDialog
    );

    const [dialog, data] = openDialog.mock.calls[0] as [string, { message: string }];
    expect(dialog).toBe('error');
    // The marker must never reach the user.
    expect(data.message).not.toContain(IGNORES_UNREADABLE);
    expect(data.message).toContain('list of ignored warnings could not be read');
    expect(data.message).toContain('the file on disk is unchanged');
  });

  it('does nothing when there is no error', () => {
    const openDialog = vi.fn();

    surfaceSaveFailure(undefined, openDialog);

    expect(openDialog).not.toHaveBeenCalled();
  });

  it('leaves a permission denial to the folder-access guidance dialog', () => {
    const openDialog = vi.fn();

    surfaceSaveFailure(`${FS_PERMISSION_DENIED}: Failed to create save file: ...`, openDialog);

    expect(openDialog).not.toHaveBeenCalled();
  });

  it('says the folder is gone instead of relaying SQLite (#429)', () => {
    const openDialog = vi.fn();

    surfaceSaveFailure(
      `${FS_PATH_NOT_FOUND}: Cannot save to Z:\\surveys\\cave.stalx: the folder no longer exists or the drive is not connected`,
      openDialog
    );

    const [dialog, data] = openDialog.mock.calls[0] as [string, { message: string }];
    expect(dialog).toBe('error');
    expect(data.message).not.toContain(FS_PATH_NOT_FOUND);
    expect(data.message).toContain('the folder no longer exists or the drive is not connected');
  });

  it('names the path length for an over-MAX_PATH destination (#429)', () => {
    const openDialog = vi.fn();

    surfaceSaveFailure(
      `${FS_PATH_TOO_LONG}: Failed to create save file: Failed to open database`,
      openDialog
    );

    const [, data] = openDialog.mock.calls[0] as [string, { message: string }];
    expect(data.message).not.toContain(FS_PATH_TOO_LONG);
    expect(data.message).not.toContain('Failed to open database');
    expect(data.message).toContain('too long');
  });
});

describe('autosaveFailureMessage (#429)', () => {
  it('gives each destination failure its own banner line, never the raw marker', () => {
    const gone = autosaveFailureMessage(`${FS_PATH_NOT_FOUND}: Cannot save to Z:\\cave.stalx`);
    const tooLong = autosaveFailureMessage(`${FS_PATH_TOO_LONG}: Failed to create save file`);
    const denied = autosaveFailureMessage(`${FS_PERMISSION_DENIED}: denied`);

    for (const line of [gone, tooLong, denied]) {
      expect(line).toBeTruthy();
      expect(line).not.toContain('FS_');
    }
    expect(new Set([gone, tooLong, denied]).size).toBe(3);
  });

  // [#517] The banner renders this string, so the routing marker has to come
  // off there too - autosave is where this refusal is most likely to be seen.
  it('strips the unreadable-ignore-list marker instead of rendering it', () => {
    const line = autosaveFailureMessage(
      `${IGNORES_UNREADABLE}: Can't save: this project's list of ignored warnings could not be read (x).`
    );

    expect(line).not.toContain(IGNORES_UNREADABLE);
    expect(line).toContain('list of ignored warnings could not be read');
  });

  it('words the v2 refusals for the banner, never the raw marker', () => {
    expect(autosaveFailureMessage(`${EXTERNALLY_MODIFIED}: x`)).toBe(
      i18n.t('banners.autosave.externallyModified'),
    );
    expect(autosaveFailureMessage(`${READ_ONLY_FILE}: x`)).toBe(i18n.t('banners.autosave.readOnlyFile'));
    // A file that is gone is not "changed": the banner says moved or deleted.
    const missing = autosaveFailureMessage(`${EXTERNALLY_MODIFIED}: ${FILE_MISSING}: x`);
    expect(missing).toBe(i18n.t('banners.autosave.externallyMissing'));
    expect(missing).toContain('moved or deleted');
    expect(missing).not.toContain(FILE_MISSING);
    // A file that appeared where a first save goes says so.
    const exists = autosaveFailureMessage(`${EXTERNALLY_MODIFIED}: ${FILE_EXISTS}: x`);
    expect(exists).toBe(i18n.t('banners.autosave.externallyExists'));
    expect(exists).toContain('A different file appeared');
    expect(exists).not.toContain(FILE_EXISTS);
  });

  it('relays an unmarked failure as the backend wrote it', () => {
    expect(autosaveFailureMessage('Disk full: no space left on device')).toBe(
      'Disk full: no space left on device'
    );
    expect(autosaveFailureMessage(null)).toBeTruthy();
  });
});

describe('deferredSaveWarnings (#110)', () => {
  const w = (code: string, message = code): ValidationWarning => ({ code, message, severity: 'warning' });

  it('keeps only the "SYSTEM" deferred-save warning, dropping per-shot validation warnings', () => {
    // The adversarial case the change must get right: a successful import that
    // ALSO carries routine validation warnings must not be treated as a save
    // failure.
    const result = deferredSaveWarnings([
      w('LONG_SHOT', 'Shot Main: 4 \u2192 5 length above threshold'),
      w('SYSTEM', 'Imported, but could not save … please save manually.'),
      w('AZIMUTH_DEVIATION'),
    ]);

    expect(result.map((x) => x.code)).toEqual(['SYSTEM']);
  });

  it('returns empty for a fully-saved import carrying only validation warnings', () => {
    expect(deferredSaveWarnings([w('LONG_SHOT'), w('SHORT_SHOT')])).toEqual([]);
  });

  it('handles empty and undefined', () => {
    expect(deferredSaveWarnings([])).toEqual([]);
    expect(deferredSaveWarnings(undefined)).toEqual([]);
  });
});

describe('finalizeDeferredSaveWarnings (#110)', () => {
  const sys = (message: string): ValidationWarning => ({ code: 'SYSTEM', message, severity: 'warning' });
  const val = (code: string): ValidationWarning => ({ code, message: code, severity: 'warning' });

  it('returns false and surfaces nothing for a fully-saved import with validation warnings', () => {
    const ui = mockUi();

    const handled = finalizeDeferredSaveWarnings([val('LONG_SHOT')], 'tml-import', ui, receiptFixture());

    expect(handled).toBe(false);
    expect(ui.closeDialog).not.toHaveBeenCalled();
    expect(ui.openDialog).not.toHaveBeenCalled();
  });

  it('threads the save warning into the receipt as its LEADING row', () => {
    // The "unsaved" warning must outrank format caveats: it goes first, so the
    // receipt's 3-row visible window can never hide it behind converter notes.
    const ui = mockUi();
    const saveMsg =
      'Imported, but could not save the new project to disk: disk full. ' +
      'Your changes are unsaved - please save manually.';

    const handled = finalizeDeferredSaveWarnings(
      [val('LONG_SHOT'), sys(saveMsg)],
      'tml-import',
      ui,
      receiptFixture(['2 zero-shot lines were skipped']),
    );

    expect(handled).toBe(true);
    expect(ui.closeDialog).toHaveBeenCalled();
    expect(ui.openDialog).toHaveBeenCalledWith('import-receipt', {
      receipt: expect.objectContaining({
        warnings: [saveMsg, '2 zero-shot lines were skipped'],
      }),
    });
  });

  it('falls back to a warning dialog when the result carried no receipt', () => {
    const ui = mockUi();

    const handled = finalizeDeferredSaveWarnings([sys('first'), sys('second')], 'tml-import', ui);

    expect(handled).toBe(true);
    expect(ui.openDialog).toHaveBeenCalledWith('error', {
      title: 'Import Warning',
      message: 'first\n\nsecond',
      hideReportHint: true,
    });
  });
});

describe('presentImportReceipt (#411/#420)', () => {
  it('surfaces a warning-free receipt as a toast, never opens the modal', () => {
    const ui = mockUi();

    presentImportReceipt(receiptFixture(), ui);

    expect(ui.openDialog).not.toHaveBeenCalled();
    expect(ui.showToast).toHaveBeenCalledTimes(1);
    expect(ui.showToast).toHaveBeenCalledWith(expect.stringContaining('Ariane TML'), 'import-receipt', 'success');
  });

  it('keeps the modal for a receipt with even one warning, never toasts', () => {
    const ui = mockUi();

    presentImportReceipt(receiptFixture(['2 zero-shot lines were skipped']), ui);

    expect(ui.showToast).not.toHaveBeenCalled();
    expect(ui.openDialog).toHaveBeenCalledWith('import-receipt', {
      receipt: expect.objectContaining({ warnings: ['2 zero-shot lines were skipped'] }),
    });
  });

  it('keeps the modal for a receipt whose only news is a lost line (#814)', () => {
    const ui = mockUi();
    const lost: ImportReceipt = {
      ...receiptFixture(),
      line_problems: ['Line "A" was not imported: Shot A: 1 \u2192 2 has zero length'],
    };

    presentImportReceipt(lost, ui);

    expect(ui.showToast).not.toHaveBeenCalled();
    expect(ui.openDialog).toHaveBeenCalledWith('import-receipt', { receipt: lost });
  });

  it('keeps the modal for a zero-count receipt even with no warnings (#442)', () => {
    const ui = mockUi();
    const empty: ImportReceipt = { ...receiptFixture(), lines_imported: 0, shot_count: 0 };

    presentImportReceipt(empty, ui);

    expect(ui.showToast).not.toHaveBeenCalled();
    expect(ui.openDialog).toHaveBeenCalledWith('import-receipt', { receipt: empty });
  });

  it('keeps the modal when lines_imported is zero even if shot_count disagrees (#442)', () => {
    // shot_count is summed from the lines the import ATTEMPTED
    // (command_import.rs), lines_imported from what actually landed - they
    // only agree today because the import loop is all-or-nothing. Pin the
    // guard on lines_imported alone so a future partial-drop path can't
    // slip a "nothing landed" receipt through as a toast just because
    // shot_count is stale/nonzero.
    const ui = mockUi();
    const disagreeing: ImportReceipt = { ...receiptFixture(), lines_imported: 0, shot_count: 40 };

    presentImportReceipt(disagreeing, ui);

    expect(ui.showToast).not.toHaveBeenCalled();
    expect(ui.openDialog).toHaveBeenCalledWith('import-receipt', { receipt: disagreeing });
  });

  it('keeps the modal for a unit-converted receipt even with no warnings', () => {
    const ui = mockUi();
    const converted: ImportReceipt = {
      ...receiptFixture(),
      unit_conversion: 'Lengths converted from feet to meters',
    };

    presentImportReceipt(converted, ui);

    expect(ui.showToast).not.toHaveBeenCalled();
    expect(ui.openDialog).toHaveBeenCalledWith('import-receipt', { receipt: converted });
  });

  it('keeps the modal for a receipt naming a created zero datum, even with no warnings (F12c)', () => {
    const ui = mockUi();
    const withZeroDatum: ImportReceipt = {
      ...receiptFixture(),
      zero_datum_created: 'GPS Anchor',
    };

    presentImportReceipt(withZeroDatum, ui);

    expect(ui.showToast).not.toHaveBeenCalled();
    expect(ui.openDialog).toHaveBeenCalledWith('import-receipt', { receipt: withZeroDatum });
  });

  it('keeps the modal for a receipt with restored GPS fixes (#765)', () => {
    const ui = mockUi();
    const withFixes: ImportReceipt = { ...receiptFixture(), unit_conversion: null, gps_fixes_restored: 2 };

    presentImportReceipt(withFixes, ui);

    expect(ui.showToast).not.toHaveBeenCalled();
    expect(ui.openDialog).toHaveBeenCalledWith('import-receipt', { receipt: withFixes });
  });

  it('toasts a warning-free, non-converted receipt (control case)', () => {
    const ui = mockUi();
    const plain: ImportReceipt = { ...receiptFixture(), unit_conversion: null };

    presentImportReceipt(plain, ui);

    expect(ui.openDialog).not.toHaveBeenCalled();
    expect(ui.showToast).toHaveBeenCalledTimes(1);
  });

  it('an info line does not promote a warning-free receipt from toast to dialog (#446)', () => {
    const ui = mockUi();
    // The shape `finishImportWithoutOrphanSuggestions` actually produces:
    // the full sentence rides `info` (for the modal path), the SHORT toast
    // form is driven by `unanchoredCount` (item 5).
    const withInfo: ImportReceiptWithUnanchoredCount = {
      ...receiptFixture(),
      info: ['1 line is not connected to a zero datum'],
      unanchoredCount: 1,
    };

    presentImportReceipt(withInfo, ui);

    expect(ui.openDialog).not.toHaveBeenCalled();
    expect(ui.showToast).toHaveBeenCalledTimes(1);
  });

  it('the toast never carries the full info sentence - only the short scale (#446)', () => {
    const ui = mockUi();
    const withInfo: ImportReceiptWithUnanchoredCount = {
      ...receiptFixture(),
      info: ['3 lines are not connected to a zero datum'],
      unanchoredCount: 3,
    };

    presentImportReceipt(withInfo, ui);

    const [message] = ui.showToast.mock.calls[0] as [string, string, string];
    expect(message).toContain('3 lines unanchored');
    expect(message).not.toContain('3 lines are not connected to a zero datum');
  });

  it('importReceiptSummaryParts returns counts only and never mixes info notes into the summary', () => {
    const withInfo: ImportReceipt = {
      ...receiptFixture(['triggers the modal']),
      closures_requested: 2,
      closures_created: 2,
      info: [
        '3 lines are not connected to a zero datum',
        'Station A1 kept name A1',
      ],
    };

    const parts = importReceiptSummaryParts(withInfo, i18n.t);

    expect(parts).toEqual(['2 lines', '40 shots', '2 loops reconstructed']);
    expect(parts).not.toContain('3 lines are not connected to a zero datum');
    expect(parts).not.toContain('Station A1 kept name A1');
  });

  it('partitionImportReceiptNotes separates backend overflow sentinels from display items', () => {
    expect(partitionImportReceiptNotes(undefined)).toEqual({
      items: [],
      overflowCount: 0,
      totalCount: 0,
    });
    expect(
      partitionImportReceiptNotes(['note 1', 'note 2', '... and 11 more notes']),
    ).toEqual({
      items: ['note 1', 'note 2'],
      overflowCount: 11,
      totalCount: 13,
    });
    expect(
      partitionImportReceiptNotes(['note 1', '... and 1 more note', '... and 3 more notes']),
    ).toEqual({
      items: ['note 1'],
      overflowCount: 4,
      totalCount: 5,
    });
  });
});

describe('finishImportWithoutOrphanSuggestions (#446)', () => {
  beforeEach(() => {
    invokeIpcMock.mockReset();
  });

  it('appends the info line and stamps unanchoredCount when the count is > 0', async () => {
    invokeIpcMock.mockResolvedValue(2);
    const ui = mockUi();

    await finishImportWithoutOrphanSuggestions('tml-import', ui, [1, 2], receiptFixture());

    expect(invokeIpcMock).toHaveBeenCalledWith(
      'count_unanchored_lines',
      { newlyImportedLineIds: [1, 2] },
      expect.anything(),
    );
    expect(ui.showToast).toHaveBeenCalledTimes(1);
    const [message] = ui.showToast.mock.calls[0] as [string, string, string];
    expect(message).toContain('2 lines unanchored');
  });

  it('leaves the receipt untouched when the count is 0', async () => {
    invokeIpcMock.mockResolvedValue(0);
    const ui = mockUi();

    await finishImportWithoutOrphanSuggestions('tml-import', ui, [1], receiptFixture());

    expect(ui.showToast).toHaveBeenCalledTimes(1);
    const [message] = ui.showToast.mock.calls[0] as [string, string, string];
    expect(message).not.toContain('unanchored');
  });

  it('is non-fatal when the IPC call throws - the import still completes', async () => {
    invokeIpcMock.mockRejectedValue(new Error('boom'));
    const ui = mockUi();

    await finishImportWithoutOrphanSuggestions('tml-import', ui, [1], receiptFixture());

    expect(ui.closeDialog).toHaveBeenCalled();
    expect(ui.showToast).toHaveBeenCalledTimes(1);
    const [message] = ui.showToast.mock.calls[0] as [string, string, string];
    expect(message).not.toContain('unanchored');
  });

  /** Injection: drop the `stillCurrent` check after the count await and the
   *  old import closes the dialog, switches the view and toasts over the
   *  project that replaced it. */
  it('drops the completion when the project changed while the count was pending', async () => {
    let resolveCount: (n: number) => void = () => {};
    invokeIpcMock.mockReturnValue(new Promise<number>((r) => (resolveCount = r)));
    const ui = mockUi();
    let current = true;

    const done = finishImportWithoutOrphanSuggestions('tml-import', ui, [1], receiptFixture(), () => current);
    current = false;
    resolveCount(2);
    await done;

    expect(ui.closeDialog).not.toHaveBeenCalled();
    expect(ui.setView).not.toHaveBeenCalled();
    expect(ui.showToast).not.toHaveBeenCalled();
    expect(ui.openDialog).not.toHaveBeenCalled();
  });

  it('completes normally when the predicate still holds after the count', async () => {
    invokeIpcMock.mockResolvedValue(0);
    const ui = mockUi();

    await finishImportWithoutOrphanSuggestions('tml-import', ui, [1], receiptFixture(), () => true);

    expect(ui.closeDialog).toHaveBeenCalled();
    expect(ui.showToast).toHaveBeenCalledTimes(1);
  });

  it('does nothing (no IPC call) when there is no receipt to decorate', async () => {
    const ui = mockUi();

    await finishImportWithoutOrphanSuggestions('tml-import', ui, [1]);

    expect(invokeIpcMock).not.toHaveBeenCalled();
    expect(ui.closeDialog).toHaveBeenCalled();
  });

  it('routes through the dialog path and prepends the unanchored notice ahead of existing info notes', async () => {
    invokeIpcMock.mockResolvedValue(1);
    const ui = mockUi();

    await finishImportWithoutOrphanSuggestions(
      'tml-import',
      ui,
      [1],
      {
        ...receiptFixture(['1 shot skipped']),
        info: ['Loop note 1', '... and 4 more notes'],
      },
    );

    expect(ui.showToast).not.toHaveBeenCalled();
    expect(ui.openDialog).toHaveBeenCalledWith(
      'import-receipt',
      expect.objectContaining({
        receipt: expect.objectContaining({
          info: [
            '1 line is not connected to a zero datum',
            'Loop note 1',
            '... and 4 more notes',
          ],
        }),
      }),
    );
  });
});

describe('completeImportToSingleView receipt routing (#411/#420)', () => {
  it('routes a warning-free receipt to the toast, not the receipt dialog', () => {
    const ui = mockUi();

    completeImportToSingleView('tml-import', ui, receiptFixture());

    expect(ui.closeDialog).toHaveBeenCalled();
    expect(ui.setView).toHaveBeenCalledWith('single');
    expect(ui.openDialog).not.toHaveBeenCalled();
    expect(ui.showToast).toHaveBeenCalledTimes(1);
  });

  it('routes a receipt carrying a warning to the receipt dialog, not a toast', () => {
    const ui = mockUi();

    completeImportToSingleView('tml-import', ui, receiptFixture(['1 shot skipped']));

    expect(ui.showToast).not.toHaveBeenCalled();
    expect(ui.openDialog).toHaveBeenCalledWith('import-receipt', {
      receipt: expect.objectContaining({ warnings: ['1 shot skipped'] }),
    });
  });
});

describe('surfaceImportFailure', () => {
  it('command failure: closes the dialog and reports WITHOUT the navigate/fit exit', () => {
    const ui = mockUi();

    surfaceImportFailure('tml-import', ui, { phase: 'command', error: 'Bad azimuth on shot 3' });

    expect(ui.closeDialog).toHaveBeenCalled();
    // #411 C2: the exit sequence dropped the user into the empty project the
    // import had just created - and fitted the map to it - BEFORE saying why.
    expect(ui.setView).not.toHaveBeenCalled();
    expect(ui.triggerFitToBounds).not.toHaveBeenCalled();
    // 'command' covers both a malformed source file AND internal/invariant
    // failures (guard_mutation's read-only message, a poisoned command lock)
    // that carry no error-kind to tell them apart (#447 review) - the hint
    // stays on here; the file-corruption case is caught earlier, at parse.
    expect(ui.openDialog).toHaveBeenCalledWith('error', {
      title: 'Import Errors',
      message: 'Bad azimuth on shot 3',
    });
  });

  // #840 S9: the store has said it (the divergence prompt or the read-only toast),
  // and the prompt lives in the dialog slot an error window would take.
  it.each(['EDIT_REVERIFY_DIVERGED: lock lost', 'EDIT_DISABLED: read-only', `${READ_ONLY_FILE}: newer`])(
    'a refused edit (%s) closes the import and opens no error dialog',
    (error) => {
      const ui = mockUi();
      useUIStore.setState({ activeDialog: 'tml-import' });
      surfaceImportFailure('tml-import', ui, { phase: 'command', error });
      expect(ui.closeDialog).toHaveBeenCalledTimes(1);
      expect(ui.openDialog).not.toHaveBeenCalled();

      useUIStore.setState({ activeDialog: 'speleodb-divergence' });
      surfaceImportFailure('tml-import', ui, { phase: 'command', error });
      expect(ui.closeDialog).toHaveBeenCalledTimes(1);
      useUIStore.setState({ activeDialog: null });
    },
  );

  it('transport failure: skips the shared exit sequence (no complete, no view switch)', () => {
    const ui = mockUi();

    surfaceImportFailure('walls-import', ui, {
      phase: 'transport',
      error: new Error('ipc timeout'),
      format: 'Walls',
    });

    expect(ui.closeDialog).not.toHaveBeenCalled();
    expect(ui.setView).not.toHaveBeenCalled();
    expect(ui.openDialog).toHaveBeenCalledWith('error', {
      title: 'Import Failed',
      message: 'ipc timeout',
    });
  });

  it('empty import: closes the dialog and says why, without the fitted-view exit', () => {
    const ui = mockUi();

    surfaceImportFailure('walls-import', ui, { phase: 'empty', message: 'No survey shots were found to import.' });

    expect(ui.closeDialog).toHaveBeenCalled();
    expect(ui.setView).not.toHaveBeenCalled();
    // Nothing surviving the chosen options is the user's toggles, not a defect
    // (#447) - the report-a-bug hint is dropped.
    expect(ui.openDialog).toHaveBeenCalledWith('error', {
      title: 'Nothing imported',
      message: 'No survey shots were found to import.',
      hideReportHint: true,
    });
  });
});

/**
 * `importContext` is read by `saveAfterImport` to decide between "write the
 * deferred initial save" and "just mark dirty". Left set past the end of its
 * flow, the next import whose route sets none inherits it and silently commits
 * the user's unrelated pending edits - so both flow terminators drop it.
 */
describe('import-context lifetime', () => {
  beforeEach(() => {
    useUIStore.setState({ importContext: 'new-project' });
  });

  it('is dropped by the success funnel', () => {
    completeImportToSingleView('tml-import', mockUi());

    expect(useUIStore.getState().importContext).toBeNull();
  });

  it.each(['command', 'transport', 'empty'] as const)('is dropped by a %s failure', (phase) => {
    const failure =
      phase === 'command'
        ? ({ phase, error: 'boom' } as const)
        : phase === 'transport'
          ? ({ phase, error: new Error('boom'), format: 'TML' } as const)
          : ({ phase, message: 'nothing to import' } as const);

    surfaceImportFailure('tml-import', mockUi(), failure);

    expect(useUIStore.getState().importContext).toBeNull();
  });
});

describe('surfaceCommandFailure rename and external-modification conflicts', () => {
  beforeEach(() => {
    useUIStore.setState({ activeDialog: null, dialogData: {}, toasts: [] } as never);
  });

  it.each([
    ['modified', `${EXTERNALLY_MODIFIED}: /caves/Demo.stalx was changed by another program`],
    ['missing', `${EXTERNALLY_MODIFIED}: ${FILE_MISSING}: /caves/Demo.stalx was moved or deleted`],
    ['exists', `${EXTERNALLY_MODIFIED}: ${FILE_EXISTS}: /caves/Demo.stalx already exists`],
  ])('opens save-conflict dialog when renaming the open project hits %s', (_label, error) => {
    surfaceCommandFailure(error, {
      command: 'set_project_name_for_path',
      args: { path: '/caves/Demo.stalx', name: 'Renamed' },
      openPath: '/caves/Demo.stalx',
    });

    const ui = useUIStore.getState();
    expect(ui.activeDialog).toBe('save-conflict');
    expect(ui.dialogData).toEqual({ error, refreshRecents: true });
    expect(ui.toasts).toHaveLength(0);
  });

  it.each([
    ['modified', `${EXTERNALLY_MODIFIED}: /caves/Closed.stalx was changed by another program`, i18n.t('globalView.metadata.renameConflict.changed')],
    ['missing', `${EXTERNALLY_MODIFIED}: ${FILE_MISSING}: /caves/Closed.stalx was moved or deleted`, i18n.t('globalView.metadata.renameConflict.missing')],
    ['exists', `${EXTERNALLY_MODIFIED}: ${FILE_EXISTS}: /caves/Closed.stalx already exists`, i18n.t('globalView.metadata.renameConflict.exists')],
  ])('shows a friendly code-stripped toast (never save-conflict) when renaming a closed project hits %s', (_label, error, expectedMessage) => {
    surfaceCommandFailure(error, {
      command: 'set_project_name_for_path',
      args: { path: '/caves/Closed.stalx', name: 'Renamed' },
      openPath: '/caves/DifferentOpen.stalx',
    });

    const ui = useUIStore.getState();
    expect(ui.activeDialog).toBeNull();
    expect(ui.toasts).toHaveLength(1);
    expect(ui.toasts[0]?.message).toBe(expectedMessage);
    expect(ui.toasts[0]?.message).not.toContain(EXTERNALLY_MODIFIED);
    expect(ui.toasts[0]?.message).not.toContain(FILE_MISSING);
    expect(ui.toasts[0]?.message).not.toContain(FILE_EXISTS);
  });

  it('also shows the closed-project toast when no project is open', () => {
    const error = `${EXTERNALLY_MODIFIED}: /caves/Closed.stalx was changed by another program`;
    surfaceCommandFailure(error, {
      command: 'set_project_name_for_path',
      args: { path: '/caves/Closed.stalx', name: 'Renamed' },
      openPath: null,
    });

    const ui = useUIStore.getState();
    expect(ui.activeDialog).toBeNull();
    expect(ui.toasts).toHaveLength(1);
    expect(ui.toasts[0]?.message).toBe(i18n.t('globalView.metadata.renameConflict.changed'));
  });

  it('does not open save-conflict when a project switch happened mid-rename', () => {
    const error = `${EXTERNALLY_MODIFIED}: /caves/Demo.stalx was changed by another program`;
    surfaceCommandFailure(error, {
      command: 'set_project_name_for_path',
      args: { path: '/caves/Demo.stalx', name: 'Renamed' },
      openPath: '/caves/Demo.stalx',
      projectSwitched: true,
    });

    const ui = useUIStore.getState();
    expect(ui.activeDialog).toBeNull();
    expect(ui.toasts).toHaveLength(1);
    expect(ui.toasts[0]?.message).toBe(i18n.t('globalView.metadata.renameConflict.changed'));
  });

  it('drops stale or orphaned non-rename external-modification errors without showing rename wording', () => {
    const error = `${EXTERNALLY_MODIFIED}: /caves/Demo.stalx was changed by another program`;
    surfaceCommandFailure(error, {
      command: 'set_display_setting',
      args: { key: 'grid', value: 'true' },
      openPath: null,
    });
    surfaceCommandFailure(error, {
      command: 'set_display_setting',
      args: { key: 'grid', value: 'true' },
      openPath: '/caves/Demo.stalx',
      projectSwitched: true,
    });

    const ui = useUIStore.getState();
    expect(ui.activeDialog).toBeNull();
    expect(ui.toasts).toHaveLength(0);
  });

  it('matches Windows verbatim UNC openPath against plain UNC rename path', () => {
    const error = `${EXTERNALLY_MODIFIED}: \\\\server\\share\\cave.stalx was changed by another program`;
    surfaceCommandFailure(error, {
      command: 'set_project_name_for_path',
      args: { path: '\\\\server\\share\\cave.stalx', name: 'Renamed' },
      openPath: '\\\\?\\UNC\\server\\share\\cave.stalx',
    });

    const ui = useUIStore.getState();
    expect(ui.activeDialog).toBe('save-conflict');
    expect(ui.dialogData).toEqual({ error, refreshRecents: true });
    expect(ui.toasts).toHaveLength(0);
  });
});
