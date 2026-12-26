/**
 * A name that gives way in its middle where the room runs out ("Upstream
 * gall…orth"), as wide as the layout lets it be: two names that differ only at
 * the end ("Section 01", "Section 02") stay apart. Its text is the whole name.
 */
import type { CellMarks } from '../common/SpreadsheetGrid/types';
import { MarkedText } from '../common/SpreadsheetGrid/gridMarks';
import { marksWithin } from './DataRowLabel';
import { splitForEllipsis } from './model/elideMiddle';

export function MiddleEllipsis({
  name,
  marks,
  className = '',
  testId,
}: {
  name: string;
  /** Search hits in the name. */
  marks?: CellMarks | undefined;
  className?: string;
  testId?: string;
}) {
  const { head, tail } = splitForEllipsis(name);
  const part = (text: string, at: number) => {
    const own = marksWithin(marks, at, text.length);
    return own ? <MarkedText text={text} marks={own} /> : text;
  };
  return (
    <span className={`flex min-w-0 ${className}`} data-testid={testId}>
      <span className="truncate whitespace-pre">{part(head, 0)}</span>
      {tail !== '' && <span className="shrink-0 whitespace-pre">{part(tail, head.length)}</span>}
    </span>
  );
}
