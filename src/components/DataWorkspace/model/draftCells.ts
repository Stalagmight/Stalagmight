/**
 * What a draft's cells hold: the counterpart of `model/columns.ts` for a shot
 * that is not in the survey arrays yet. Same formatting and the same parsers, so
 * a value reads the same before and after it is saved.
 */
import type { Person, ShotData } from '../../../types/ipc.generated';
import { meanOrLoneLeg } from '../../../utils/angles';
import { SHOT_ARROW } from '../../../utils/formatters';
import { shotKindGlyph } from '../../../utils/shotKind';
import { formatPeopleCell } from '../../SingleSystemView/dataTableCreditColumns';
import type { DataColumnKey, DataModelCtx, DraftRow, ShotRow } from '../types';
import { decimalsOf, fmt, formatLength, shotCredit, tr } from './ctx';
import { draftValues } from './drafts';
import { shotFieldOf } from './edits';

const finite = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The credit the new shot takes from the shot beside it. */
function inheritedCredit(row: DraftRow, ctx: DataModelCtx) {
  return row.creditFrom ? shotCredit(ctx, { ...row.creditFrom, lineId: row.lineId } as ShotRow) : undefined;
}

export function draftCellValue(key: DataColumnKey, row: DraftRow, ctx: DataModelCtx): number | string | readonly Person[] | null {
  const v = draftValues(row);
  switch (key) {
    case 'type':
      return tr(ctx, 'dataWorkspace.rowType.shot', 'Shot');
    case 'line':
      return ctx.lineNames.get(row.lineId) ?? null;
    case 'fromTo':
      return `${row.from} ${SHOT_ARROW} ${row.to}`;
    case 'azimuth':
      return finite(meanOrLoneLeg(v.azimuth_in ?? NaN, v.azimuth_out ?? NaN));
    case 'inclination': {
      const a = finite(v.pitch_in);
      const b = finite(v.pitch_out);
      return a !== null && b !== null ? (a + b) / 2 : (a ?? b);
    }
    case 'kind':
      return v.kind ?? 'Normal';
    case 'comment':
      return v.comment ?? null;
    case 'surveyors':
    case 'explorers':
      return inheritedCredit(row, ctx)?.[key] ?? [];
    case 'date':
      return inheritedCredit(row, ctx)?.date ?? null;
    default:
      return shotFieldOf(key) ? finite(v[key as keyof ShotData] as number | null | undefined) : null;
  }
}

export function draftCellText(key: DataColumnKey, row: DraftRow, ctx: DataModelCtx): string {
  const value = draftCellValue(key, row, ctx);
  if (value === null) return '';
  if (key === 'kind') return shotKindGlyph(row.draft.data.kind ?? 'Normal');
  if (key === 'surveyors' || key === 'explorers') return formatPeopleCell(value as readonly Person[]);
  if (typeof value !== 'number') return String(value);
  const d = decimalsOf(ctx);
  if (key === 'length') return formatLength(ctx, value, d.length);
  if (key.startsWith('azimuth')) return fmt(ctx, value, d.azimuth);
  if (key === 'inclination' || key.startsWith('pitch')) return fmt(ctx, value, d.inclination);
  if (key.startsWith('depth')) return fmt(ctx, value, d.depth);
  return fmt(ctx, value, key === 'temperature' ? 1 : d.length);
}

/** Every reading can be typed. The survey credit cannot: the new shot takes its
 *  neighbour's, and can be changed once it is saved. */
export function draftCellEditable(key: DataColumnKey, row: DraftRow, ctx: DataModelCtx): boolean {
  return !ctx.editingBlocked && !row.draft.saving && shotFieldOf(key) !== undefined;
}
