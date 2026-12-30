import type { TFunction } from 'i18next';
import type { ImportReceipt } from '../types/ipc/ImportReceipt';

/**
 * Combine the receipts from several `import_lines` calls made during one
 * logical import (the MNemo DMP wizard batches early/segment/late/pending
 * imports, each a separate backend call) into a single summary. Counts are
 * summed, warnings are concatenated in call order, and the file-level fields
 * (`source_format`, `file_name`, `lines_found`, the first non-null
 * `unit_conversion`) are taken from whichever receipt set them first - they
 * describe the whole file, not a single batch, so summing would be wrong.
 *
 * Returns `undefined` for an empty list so a caller with no receipts (nothing
 * was actually imported) can skip opening the receipt dialog entirely.
 */
export function aggregateImportReceipts(receipts: ImportReceipt[]): ImportReceipt | undefined {
  const [first, ...rest] = receipts;
  if (!first) return undefined;

  return rest.reduce<ImportReceipt>(
    (acc, r) => ({
      source_format: acc.source_format,
      file_name: acc.file_name,
      lines_found: acc.lines_found,
      lines_imported: acc.lines_imported + r.lines_imported,
      shot_count: acc.shot_count + r.shot_count,
      closures_requested: acc.closures_requested + r.closures_requested,
      closures_created: acc.closures_created + r.closures_created,
      unit_conversion: acc.unit_conversion ?? r.unit_conversion,
      warnings: [...acc.warnings, ...r.warnings],
      // `info` is `#[serde(default)]` on the Rust side so an older cached or
      // replayed receipt can arrive without the field at all - nullish-safe
      // here for the same reason.
      info: [...(acc.info ?? []), ...(r.info ?? [])],
      // First batch that created one wins, same rule as `unit_conversion`.
      zero_datum_created: acc.zero_datum_created ?? r.zero_datum_created,
      // #814: optional on the wire; kept absent when no batch had any.
      ...(acc.line_problems || r.line_problems
        ? { line_problems: [...(acc.line_problems ?? []), ...(r.line_problems ?? [])] }
        : {}),
      ...(acc.gps_fixes_restored || r.gps_fixes_restored
        ? { gps_fixes_restored: (acc.gps_fixes_restored ?? 0) + (r.gps_fixes_restored ?? 0) }
        : {}),
    }),
    first,
  );
}

/**
 * The three "what landed" count facts shared by the receipt dialog and the
 * receipt toast (docs/notifications.md): lines imported, shots imported, and
 * loops reconstructed (only when the receipt actually requested a closure).
 *
 * Informational `receipt.info` notes (such as loop/identity notes or
 * unanchored-line notices) are deliberately excluded here: the modal renders
 * them as a separate, individually readable collapsible list below line
 * problems and warnings so routine notes never bury skipped-line warnings,
 * and the toast path appends its own short-form unanchored count to stay
 * within its one-line budget.
 *
 * `t` is either the component `useTranslation()` hook's `t`, or `i18n.t`
 * directly when called outside React (the toast path in `saveFeedback.ts`).
 */
export function importReceiptSummaryParts(
  receipt: ImportReceipt,
  t: TFunction,
): string[] {
  return [
    t('dialogs.importReceipt.sections', { count: receipt.lines_imported }),
    t('dialogs.importReceipt.shots', { count: receipt.shot_count }),
    ...(receipt.closures_requested > 0
      ? [t('dialogs.importReceipt.loops', { count: receipt.closures_created })]
      : []),
  ];
}

const INFO_OVERFLOW_SENTINEL_RE = /^\.\.\. and (\d+) more notes?$/;

/**
 * Split `receipt.info` into individual display notes and any backend
 * truncation overflow count. The backend caps `info` at 50 entries and
 * appends `"... and N more note(s)"` as a sentinel string; separating that
 * sentinel keeps the toggle count mathematically accurate (`items.length +
 * overflowCount`) and lets the dialog render the truncation line cleanly
 * below the bulleted notes instead of counting it as a note itself.
 */
export function partitionImportReceiptNotes(info: readonly string[] | undefined): {
  items: string[];
  overflowCount: number;
  totalCount: number;
} {
  const items: string[] = [];
  let overflowCount = 0;
  for (const entry of info ?? []) {
    const match = INFO_OVERFLOW_SENTINEL_RE.exec(entry);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        overflowCount += parsed;
        continue;
      }
    }
    items.push(entry);
  }
  return {
    items,
    overflowCount,
    totalCount: items.length + overflowCount,
  };
}

/**
 * Nothing landed. #442's case: an import that silently produces nothing must
 * never be demoted to a toast, even if it happens to carry no `warnings` of
 * its own (the absence of any data IS the thing the user needs to see).
 *
 * Gated on `lines_imported` alone, NOT `shot_count`: `lines_imported`
 * is the count of what landed, which is the fact this case is about. Since
 * #814 `shot_count` also counts only the lines that landed (a refused
 * line is skipped and named in `line_problems`), but the gate stays on the
 * line count so it never depends on that sum being right; a
 * `shot_count`-inclusive check would let a zero-lines receipt through as a
 * toast.
 */
export function isEmptyImportReceipt(receipt: ImportReceipt): boolean {
  return receipt.lines_imported === 0;
}
