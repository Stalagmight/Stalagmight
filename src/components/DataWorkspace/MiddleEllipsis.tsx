/**
 * A name that gives way in its middle where the room runs out ("Upstream
 * gall…orth"), as wide as the layout lets it be: two names that differ only at
 * the end ("Section 01", "Section 02") stay apart. Its text is the whole name.
 */
import { splitForEllipsis } from './model/elideMiddle';

export function MiddleEllipsis({ name, className = '', testId }: { name: string; className?: string; testId: string }) {
  const { head, tail } = splitForEllipsis(name);
  return (
    <span className={`flex min-w-0 ${className}`} data-testid={testId}>
      <span className="truncate whitespace-pre">{head}</span>
      {tail !== '' && <span className="shrink-0 whitespace-pre">{tail}</span>}
    </span>
  );
}
