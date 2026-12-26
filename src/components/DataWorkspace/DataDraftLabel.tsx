/**
 * The gutter of an unsaved shot: a plus, the two stations it will run between
 * as they will be named, and a badge that says it is not stored yet.
 */
import { useTranslation } from 'react-i18next';
import { SHOT_ARROW } from '../../utils/formatters';
import { PlusIcon } from '../common/icons';
import { DataRail, GUTTER_STRIPE, RAIL_WIDTH } from './DataRail';
import { dataRowPart } from './dataTestIds';
import type { RailCell } from './model/links';
import type { DraftRow } from './types';

export function DataDraftLabel({ row, rail, lineName }: { row: DraftRow; rail: RailCell | null; lineName: string | null }) {
  const { t } = useTranslation();
  const part = dataRowPart(row);
  const name = `${row.from} ${SHOT_ARROW} ${row.to}`;
  return (
    <div
      className="dw-draft-label relative flex h-full w-full min-w-0 items-center gap-1.5 pr-2 text-left text-xs"
      style={{ paddingLeft: GUTTER_STRIPE + RAIL_WIDTH + 4 }}
      title={t('dataWorkspace.draft.rowTitle', { name })}
    >
      {rail && <DataRail cell={rail} />}
      <PlusIcon size={11} />
      <span className="min-w-0 flex-1 truncate" data-testid={`data-draft-name-${part}`}>
        {lineName !== null && <span className="font-normal">{`${lineName}: `}</span>}
        {name}
      </span>
      <span className="dw-draft-badge" data-testid={`data-draft-badge-${part}`}>
        {t(row.draft.saving ? 'dataWorkspace.draft.saving' : 'dataWorkspace.draft.badge')}
      </span>
    </div>
  );
}
