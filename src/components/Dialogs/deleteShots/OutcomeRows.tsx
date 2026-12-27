import { Prose } from '../../common/Prose';
import type { OutcomeRow } from './deleteOutcome';

/** What becomes of each thing a delete touches: a label and its fate, the
 *  changed ones in the warning colour (and in words, never by colour alone). */
export function OutcomeRows({ rows, id, testId }: { rows: readonly OutcomeRow[]; id?: string; testId: string }) {
  return (
    <dl className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 gap-y-1 text-sm" id={id} data-testid={testId}>
      {rows.map((row) => (
        <div key={row.key} className="contents" data-row={row.key}>
          <dt className="text-text-secondary break-words">{row.label}</dt>
          <dd className={`break-words ${row.changes ? 'text-warning-text' : 'text-text-primary'}`}>
            <Prose text={row.value} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
