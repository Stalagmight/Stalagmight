import { useId, type ReactNode, type Ref } from 'react';
import type { DeleteChoice, OutcomeRow } from './deleteOutcome';
import { OutcomeRows } from './OutcomeRows';

interface DeleteChoiceCardProps {
  choice: DeleteChoice;
  title: string;
  /** The key that picks it. */
  shortcut: string;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
  radioRef: Ref<HTMLInputElement>;
  /** The sketch, or what stands in for it. */
  children: ReactNode;
  rows: readonly OutcomeRow[];
}

/**
 * One way of deleting shots: a radio, a sketch of the result and what becomes
 * of the stations and connections. The whole card is the click target; the
 * radio keeps the keyboard and screen readers, described by the rows.
 */
export function DeleteChoiceCard({ choice, title, shortcut, selected, disabled, onSelect, radioRef, children, rows }: DeleteChoiceCardProps) {
  const id = useId();
  // A hovered card is lit, never outlined: an outline is the chosen one's.
  const tone = selected ? 'border-accent bg-accent-10' : `border-border ${disabled ? '' : 'hover:bg-accent-5'}`;
  return (
    <div
      className={`flex flex-col gap-2 rounded border-2 p-3 ${tone} ${disabled ? '' : 'cursor-pointer'} focus-within:ring-1 focus-within:ring-accent`}
      onClick={disabled ? undefined : onSelect}
      data-testid={`delete-shots-card-${choice}`}
      data-selected={selected || undefined}
    >
      {/* Only the choice dims when it is off: why it is off stays readable. */}
      <div className={`flex items-center gap-2 ${disabled ? 'opacity-50' : ''}`}>
        <input
          ref={radioRef}
          type="radio"
          id={`${id}-radio`}
          name="delete-shots-choice"
          value={choice}
          checked={selected}
          disabled={disabled}
          onChange={onSelect}
          aria-describedby={`${id}-rows`}
          aria-keyshortcuts={shortcut}
          // The app's radio is a faint ring; here it says that this is a choice.
          style={selected ? undefined : { borderColor: 'var(--cc-text-secondary)' }}
          data-testid={`delete-shots-choice-${choice}`}
        />
        <label htmlFor={`${id}-radio`} className={`flex-1 font-medium ${disabled ? '' : 'cursor-pointer'}`}>
          {title}
        </label>
        <kbd className="rounded border border-border px-1.5 text-xs text-text-secondary" aria-hidden="true">
          {shortcut}
        </kbd>
      </div>
      {children}
      <OutcomeRows rows={rows} id={`${id}-rows`} testId={`delete-shots-rows-${choice}`} />
    </div>
  );
}
