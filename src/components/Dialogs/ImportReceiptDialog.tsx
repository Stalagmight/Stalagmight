import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useUIStore } from '../../store/uiStore';
import { Button } from '../common/Button';
import { ChevronRightIcon } from '../common/icons';
import { DialogWrapper } from './DialogWrapper';
import { trackDialogComplete } from '../../utils/telemetry';
import { importReceiptSummaryParts, partitionImportReceiptNotes } from '../../utils/importReceipt';
import type { ImportReceipt } from '../../types/ipc/ImportReceipt';

const MAX_VISIBLE_WARNINGS = 3;

/**
 * Post-import receipt (#391): a short "what landed" summary shown after a
 * foreign-format import (TML/Compass/Walls/GPX/DMP, plus the SpeleoDB
 * adoption pull), read from
 * `dialogData.receipt`. Tone is a receipt, not a wizard step - it never blocks
 * the import (everything it describes already happened), it just tells the
 * user what to expect before they go looking in the data table.
 *
 * Every PRODUCTION producer reaches this dialog through `presentImportReceipt`
 * (`saveFeedback.ts`, #411/#420 - tests may open it directly by injecting
 * `openDialog('import-receipt', ...)`): a receipt that carries a warning, reports zero lines
 * imported (#442), or performed a unit conversion (`unit_conversion` != null
 * - a silent transformation notice with no room in a toast's one-line budget)
 * still opens the modal here; a clean, unconverted receipt with something to
 * show instead surfaces as a toast and never reaches this file.
 *
 * `lines_found` is the whole-file line count, not a promise every
 * line was imported - DMP/Compass/Walls wizards let the user deliberately
 * deselect surveys, so a frontend-derived "N lines not imported" warning
 * from `lines_found - lines_imported` would false-alarm on every
 * partial selection. Every genuine silent-drop class (e.g. TML zero-shot
 * lines) is instead named explicitly in `receipt.warnings` by the backend.
 */
export default function ImportReceiptDialog() {
  const { t } = useTranslation();
  const closeDialog = useUIStore((s) => s.closeDialog);
  const dialogData = useUIStore((s) => s.dialogData);
  const receipt = dialogData.receipt as ImportReceipt | undefined;
  const notesListId = useId();
  const [expanded, setExpanded] = useState(false);
  const [notesExpanded, setNotesExpanded] = useState(false);
  const [prevReceipt, setPrevReceipt] = useState(receipt);

  if (receipt !== prevReceipt) {
    setPrevReceipt(receipt);
    setExpanded(false);
    setNotesExpanded(false);
  }

  if (!receipt) return null;

  const lineProblems = receipt.line_problems ?? [];
  const allWarnings = receipt.warnings;
  const visibleWarnings = allWarnings.slice(0, MAX_VISIBLE_WARNINGS);
  const hiddenWarnings = allWarnings.slice(MAX_VISIBLE_WARNINGS);
  const hasHiddenWarnings = hiddenWarnings.length > 0;
  // `info` is `#[serde(default)]` on the Rust side so an older cached or
  // replayed receipt can arrive without the field at all.
  const { items: infoNotes, overflowCount: infoOverflowCount, totalCount: totalInfoCount } =
    partitionImportReceiptNotes(receipt.info);

  const summaryParts = importReceiptSummaryParts(receipt, t);

  const handleContinue = () => {
    trackDialogComplete('import-receipt');
    closeDialog();
  };

  return (
    <DialogWrapper
      title={t('dialogs.importReceipt.title', {
        source: receipt.source_format,
        fileName: receipt.file_name,
      })}
      onClose={closeDialog}
      size="md"
      data-testid="import-receipt-dialog"
    >
      <div className="space-y-3">
        <ul className="space-y-1 text-sm text-text-primary">
          <li data-testid="import-receipt-summary">{summaryParts.join(' - ')}</li>
          {receipt.unit_conversion != null && (
            <li data-testid="import-receipt-unit-conversion">{receipt.unit_conversion}</li>
          )}
          {receipt.zero_datum_created != null && (
            <li data-testid="import-receipt-zero-datum-created">
              {t('dialogs.importReceipt.zeroDatumCreated', { section: receipt.zero_datum_created })}
            </li>
          )}
          {!!receipt.gps_fixes_restored && (
            <li data-testid="import-receipt-gps-fixes">
              {t('dialogs.importReceipt.gpsFixesRestored', { count: receipt.gps_fixes_restored })}
            </li>
          )}
        </ul>

        {/* #814: lines the import lost or could not connect. Every entry,
            above the warnings and never folded behind Details: a user who
            closes the dialog without reading the rest must still see these. */}
        {lineProblems.length > 0 && (
          <ul
            className="space-y-1 text-sm font-medium text-warning-text"
            data-testid="import-receipt-line-problems"
          >
            {lineProblems.map((problem, i) => (
              <li key={i}>&#9888; {problem}</li>
            ))}
          </ul>
        )}

        {visibleWarnings.length > 0 && (
          <div className="space-y-1">
            <ul className="space-y-1 text-sm text-warning-text" data-testid="import-receipt-warnings">
              {visibleWarnings.map((w, i) => (
                <li key={i}>&#9888; {w}</li>
              ))}
            </ul>

            {expanded && hasHiddenWarnings && (
              <ul className="space-y-1 text-sm text-warning-text" data-testid="import-receipt-warnings-more">
                {hiddenWarnings.map((w, i) => (
                  <li key={i}>&#9888; {w}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Routine informational notes (loop/identity notes, unanchored
            notices) live below line problems and warnings, collapsed by
            default, so they never bury warnings or crowd out the counts. */}
        {totalInfoCount > 0 && (
          <div className="pt-2 border-t border-border" data-testid="import-receipt-notes-section">
            <button
              type="button"
              onClick={() => setNotesExpanded((v) => !v)}
              className="flex items-center gap-1.5 py-1 px-1.5 -mx-1.5 text-sm text-text-secondary hover:text-text-primary w-[calc(100%+0.75rem)] text-left rounded focus:outline-none focus-visible:ring-1 focus-visible:ring-accent"
              data-testid="import-receipt-notes-toggle"
              aria-expanded={notesExpanded}
              aria-controls={notesExpanded ? notesListId : undefined}
            >
              <ChevronRightIcon
                size={12}
                className={`flex-shrink-0 transition-transform ${notesExpanded ? 'rotate-90' : ''}`}
              />
              <span>{t('dialogs.importReceipt.notesToggle', { count: totalInfoCount })}</span>
            </button>
            {notesExpanded && (
              <div
                id={notesListId}
                className="mt-1.5 max-h-56 overflow-y-auto pr-2"
                data-testid="import-receipt-notes-panel"
              >
                {infoNotes.length > 0 && (
                  <ul
                    className="space-y-1.5 pl-5 text-sm text-text-secondary list-disc list-outside"
                    data-testid="import-receipt-notes"
                  >
                    {infoNotes.map((note, i) => (
                      <li key={i} className="break-words">{note}</li>
                    ))}
                  </ul>
                )}
                {infoOverflowCount > 0 && (
                  <p
                    className={`${infoNotes.length > 0 ? 'mt-1.5' : ''} pl-5 text-xs text-text-secondary italic`}
                    data-testid="import-receipt-notes-overflow"
                  >
                    {t('dialogs.importReceipt.notesOverflow', { count: infoOverflowCount })}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2 border-t border-border">
          {hasHiddenWarnings && (
            <Button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              data-testid="import-receipt-details"
            >
              {expanded ? t('dialogs.importReceipt.hideDetails') : t('dialogs.importReceipt.viewDetails')}
            </Button>
          )}
          <Button type="button" variant="primary" onClick={handleContinue} data-testid="import-receipt-continue">
            {t('dialogs.importReceipt.continue')}
          </Button>
        </div>
      </div>
    </DialogWrapper>
  );
}
