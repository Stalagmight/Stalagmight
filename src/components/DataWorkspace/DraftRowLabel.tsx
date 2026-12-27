import { useTranslation } from 'react-i18next';
import { SHOT_ARROW } from '../../utils/formatters';
import { GUTTER_RAIL_LANE } from './DataRowLabel';
import type { AppendRow } from './types';

/** The gutter of a row a staged paste would add: `+ 20 → 21`, by the names its
 *  stations will get. */
export function DraftRowLabel({ row }: { row: AppendRow }) {
  const { t } = useTranslation();
  const name = row.slot === 'shot' ? `${row.from} ${SHOT_ARROW} ${row.to}` : row.to;
  return (
    <div
      className="flex h-full w-full min-w-0 items-center gap-1.5 pr-2 text-left text-xs text-accent"
      style={{ paddingLeft: GUTTER_RAIL_LANE + 4 }}
      data-testid={`data-draft-${row.slot}-${row.step}`}
    >
      <span aria-hidden="true">+</span>
      <span className="min-w-0 flex-1 truncate" title={name}>
        {name}
      </span>
      <span className="shrink-0 rounded bg-accent-10 px-1 text-[10px]">{t('dataWorkspace.staged.draft')}</span>
    </div>
  );
}
