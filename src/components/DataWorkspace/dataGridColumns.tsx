/**
 * DataColumnDefs -> SpreadsheetGrid columns. The cell text is `def.text()` (the
 * display and the find target are one string), the value is `def.value()`
 * (raw numbers seed the editor at full precision), parsing is the column's
 * coercion + the DataTable validators (the grid shows the reason beside the
 * cell), and a cell takes an edit iff `def.lockReason()` is null.
 *
 * Kind renders its own content (the J/R glyph that cycles on click, like the
 * DataTable). A row's issues and a station's links are no columns: the issue
 * icon sits in the gutter (RowIssueIcon), the link chips span the row's
 * shot-only cells (StationLinkChips).
 *
 * An unsaved shot reads and writes its draft instead (`model/draftCells.ts`),
 * through the same parsers and validators.
 */
import type { TFunction } from 'i18next';
import type { GridColumn } from '../common/SpreadsheetGrid/types';
import { SHOT_KIND_CLASS, SHOT_KIND_LABEL_KEY, nextShotKind } from '../../utils/shotKind';
import type { DataColumnDef, DataColumnKey, DataModelCtx, DataRow, DataView, ShotRow } from './types';
import { coerceCell, pastedCellText, shotKindOf, validationError } from './model/columns';
import { draftCellEditable, draftCellText, draftCellValue } from './model/draftCells';
import { missingColumns } from './model/drafts';
import { editDraftCells } from './draftActions';
import { shotCredit } from './model/ctx';
import { lengthFixHint } from '../SingleSystemView/shotReadingHints';
import { isEntityRow } from './model/rows';
import { dataRowPart } from './dataTestIds';

const NULLABLE_NUMBERS = new Set<DataColumnKey>(['inclination', 'pitch_in', 'pitch_out', 'left', 'right', 'up', 'down', 'temperature']);
const CREDIT = new Set<DataColumnKey>(['surveyors', 'explorers', 'date']);
/** The readings a saved shot must have, as a sentence names them ("Length is
 *  required"), with the unit a value carries there. */
const REQUIRED_READING: Partial<Record<DataColumnKey, { name: string; unit: string }>> = {
  length: { name: 'dataTable.columnsMenu.length', unit: ' m' },
  azimuth: { name: 'dataTable.columnsMenu.azimuth', unit: '°' },
  azimuth_in: { name: 'dataWorkspace.columns.azimuth_in', unit: '°' },
  azimuth_out: { name: 'dataWorkspace.columns.azimuth_out', unit: '°' },
  depth_in: { name: 'dataWorkspace.columns.depth_in', unit: ' m' },
  depth_out: { name: 'dataWorkspace.columns.depth_out', unit: ' m' },
};

export interface GridColumnDeps {
  t: TFunction;
  ctx: DataModelCtx;
  view: DataView;
  /** Hidden columns shown because new shots need them. */
  stageRevealed?: readonly DataColumnKey[];
  /** A paste is staged: a click changes nothing. */
  inert?: boolean;
  /** Hidden columns shown because a new shot needs them. */
  draftColumns: ReadonlySet<DataColumnKey>;
  /** The columns a new shot cannot be saved without. */
  requiredKeys: readonly DataColumnKey[];
  /** Default widths fitted to the table (`fitMeasurements`), by column key. */
  widths: ReadonlyMap<string, number>;
  onCycleKind: (row: ShotRow, dir: 1 | -1) => void;
  onOpenCredit: (row: DataRow, colKey: DataColumnKey, seed: string) => void;
}

/** Step a shot's kind, stored or not. */
function cycleKind(row: DataRow, dir: 1 | -1, deps: GridColumnDeps): void {
  if (row.kind === 'draft') {
    if (!draftCellEditable('kind', row, deps.ctx)) return;
    editDraftCells(row.key, [{ colKey: 'kind', value: nextShotKind(row.draft.data.kind ?? 'Normal', dir) }]);
  } else if (row.kind === 'shot' && !deps.ctx.editingBlocked) deps.onCycleKind(row, dir);
}

function KindCell({ row, deps }: { row: DataRow; deps: GridColumnDeps }) {
  if (row.kind !== 'shot' && row.kind !== 'draft') return null;
  const { ctx, t } = deps;
  const kind = row.kind === 'draft' ? (row.draft.data.kind ?? 'Normal') : shotKindOf(ctx, row);
  const readOnly = !!deps.inert || (row.kind === 'draft' ? !draftCellEditable('kind', row, ctx) : ctx.editingBlocked);
  const glyph = kind === 'Jump' ? 'J' : kind === 'Reference' ? 'R' : '';
  return (
    <span
      data-testid={`data-kind-${dataRowPart(row)}`}
      data-kind={kind}
      role={readOnly ? undefined : 'button'}
      tabIndex={readOnly ? undefined : -1}
      aria-label={t(SHOT_KIND_LABEL_KEY[kind])}
      className={`group flex h-full w-full items-center justify-center font-semibold ${SHOT_KIND_CLASS[kind]} ${
        !readOnly ? 'cursor-pointer' : ctx.editingBlocked ? 'cursor-default opacity-60' : 'cursor-default'
      }`}
      onClick={(e) => {
        e.stopPropagation();
        cycleKind(row, e.shiftKey ? -1 : 1, deps);
      }}
      title={t('dataTable.columns.kindCycleHint', {
        current: t(SHOT_KIND_LABEL_KEY[kind]),
        next: t(SHOT_KIND_LABEL_KEY[nextShotKind(kind, 1)]),
      })}
    >
      {glyph === '' ? <span className="opacity-0 group-hover:opacity-40">J</span> : glyph}
    </span>
  );
}

export function buildGridColumns(defs: readonly DataColumnDef[], deps: GridColumnDeps): GridColumn<DataRow>[] {
  const { t, ctx, view, widths, draftColumns, requiredKeys } = deps;
  return defs.map((def): GridColumn<DataRow> => {
    const key = def.key;
    const forStage = !!deps.stageRevealed?.includes(key);
    const revealed = forStage || draftColumns.has(key) || view.revealedColumns.has(key);
    const col: GridColumn<DataRow> = {
      key,
      header: t(`dataWorkspace.headers.${key}`),
      width: widths.get(key) ?? def.width,
      grow: key === 'comment',
      align: def.align,
      getValue: (row) => (isEntityRow(row) ? def.value(row, ctx) : row.kind === 'draft' ? draftCellValue(key, row, ctx) : null),
      format: (_v, row) => (isEntityRow(row) ? def.text(row, ctx) : row.kind === 'draft' ? draftCellText(key, row, ctx) : ''),
      isApplicable: (row) =>
        row.kind !== 'line' && (def.appliesTo === 'both' || def.appliesTo === (row.kind === 'draft' ? 'shot' : row.kind)),
      sortable: def.sortable,
      ...(revealed ? { headerClassName: 'dw-header-revealed', headerTitle: t(forStage ? 'dataWorkspace.staged.revealedColumn' : 'dataWorkspace.gutter.revealedColumn') } : {}),
    };
    if (def.editable) {
      col.editable = true;
      col.isEditable = (row) =>
        row.kind === 'draft' ? draftCellEditable(key, row, ctx) : isEntityRow(row) && def.lockReason(row, ctx) === null;
      col.kind = def.valueType === 'number' ? (NULLABLE_NUMBERS.has(key) ? 'number-nullable' : 'number') : 'text';
      col.parse = (raw, row) => (row.kind === 'line' ? undefined : coerceCell(key, raw, row, ctx));
      col.validate = (value, row) => {
        if (row.kind === 'line') return null;
        const err = validationError(key, value, row, ctx);
        return err ? t(err) : null;
      };
      col.formatPasted = (value) => pastedCellText(key, value, ctx);
      col.lockedReason = (row) => {
        const why = isEntityRow(row) ? def.lockReason(row, ctx) : null;
        return why === 'frozen' ? t('dataTable.frozen') : null;
      };
    } else col.lockedReason = () => t('dataWorkspace.calculated');
    if (key === 'length') col.fixHint = (value) => lengthFixHint(t, value, ctx.locale);
    if (key === 'kind') col.unreadable = t('dataTable.validation.kindUnreadable');
    if (key === 'date') col.unreadable = t('dataTable.validation.dateUnreadable');
    if (requiredKeys.includes(key)) {
      col.placeholder = (row) =>
        row.kind === 'draft' && missingColumns(row, requiredKeys).includes(key) ? t('dataWorkspace.draft.required') : undefined;
    }
    const reading = REQUIRED_READING[key];
    if (reading) {
      col.fieldName = t(reading.name);
      col.unitSuffix = reading.unit;
    }
    if (key === 'name') {
      col.fieldName = t('dataWorkspace.columns.name');
      // A station always has a name; a blank one in a paste is just passed over.
      col.required = true;
    }
    if (key === 'comment') col.multiline = true;
    if (key === 'kind') {
      col.keepInRangeClear = true;
      col.render = (row) => <KindCell row={row} deps={deps} />;
      col.noInlineEdit = true;
      col.activate = (row, _i, dir) => cycleKind(row, dir, deps);
    }
    if (key === 'surveyors' || key === 'explorers') {
      // The value is the people list (what a fill / move transfers), the text
      // its "Name <email>; Name" form.
      col.getValue = (row) =>
        row.kind === 'shot' ? (shotCredit(ctx, row)?.[key] ?? []) : row.kind === 'draft' ? draftCellValue(key, row, ctx) : null;
    }
    if (CREDIT.has(key)) {
      col.noInlineEdit = true;
      col.openEditor = (row, _i, seed) => deps.onOpenCredit(row, key, key === 'date' ? '' : seed);
    }
    return col;
  });
}
