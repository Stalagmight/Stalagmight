/**
 * What every table that edits shots says about a distance it refuses: one
 * bound, and how to write what a zero length was probably meant to be.
 */
import type { TFunction } from 'i18next';
import { formatLength } from '../../i18n/format';

/** Two stations tied together have no distance between them, but a shot must
 *  have a length (Ariane, Compass and the solver need one): 1 mm stands for it. */
const TIE_LENGTH_M = 0.001;

/** The backend refuses a survey distance past this (`MAX_MEASUREMENT_M` in
 *  survey/validate.rs), and with it the whole batch; the table names the cell. */
export const MAX_MEASUREMENT_M = 1_000_000;

/** `GridColumn.validate` for a length, depth or passage dimension: the bound,
 *  then the column's own rule. */
export const distanceRule =
  (t: TFunction, rule?: (value: number) => string | null) =>
  (value: unknown): string | null => {
    if (typeof value !== 'number') return null;
    return Math.abs(value) > MAX_MEASUREMENT_M ? t('dataTable.validation.tooFar') : (rule?.(value) ?? null);
  };

/** `GridColumn.fixHint` for a length. Zero is how a tie gets written; a negative
 *  length is just wrong. */
export function lengthFixHint(t: TFunction, value: unknown, locale?: string): string | null {
  return value === 0 ? t('dataTable.validation.tieHint', { value: formatLength(TIE_LENGTH_M, locale, 1) }) : null;
}
