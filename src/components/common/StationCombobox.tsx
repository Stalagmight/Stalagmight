/**
 * Type-to-search station field: a combobox over a portaled listbox, like
 * `PeopleInput`. The focus and the text stay in the field, the arrow keys walk
 * the matches, Enter takes the highlighted row (or the one station the text
 * names outright), and Escape closes the list before anything outside it.
 *
 * What a pick MEANS belongs to the caller: New Line's "Starts at" withdraws
 * its answer while text is typed, Plan's origin and endpoint fields only ever
 * set one. Search itself is `searchStations` (utils/stationSearch).
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useAnchoredFixedMenu } from '../../hooks/useAnchoredFixedMenu';
import { useDismissableLayer } from '../../hooks/useDismissableLayer';
import { searchStations, type StationEntry, type StationIndex } from '../../utils/stationSearch';
import { useLineColorOf } from './LinePill';
import { ChevronDownIcon } from './icons';

/** Rows built for one search; the rest are counted ("12 more. Keep typing."). */
const LIST_LIMIT = 50;
const LIST_MAX_HEIGHT = 380;
/** Room for a line name beside a detail such as "same depth - 12.6 m". */
const DEFAULT_LIST_MIN_WIDTH = 380;
/** Above any dialog, as `PeopleInput`'s list is. */
const LIST_Z_INDEX = 9999;

export const stationLabelOf = (s: StationEntry): string => `${s.lineName} / ${s.name}`;

/** A fixed row under the station matches ("Not joined", "Pick on map now..."). */
export interface StationComboboxExtra {
  testId: string;
  label: string;
  icon?: ReactNode;
  /** `typing`: the field held typed text when the row was chosen. */
  run: (typing: boolean) => void;
}

/** Handed to `adornment`, for a button beside the field that ends the search. */
export interface StationComboboxApi {
  /** Close the list, drop the typed text, then run `fn` (see `StationComboboxExtra.run`). */
  finish: (fn: (typing: boolean) => void) => void;
  inputFocused: () => boolean;
}

interface StationComboboxProps {
  label: string;
  labelClassName?: string;
  /** Prefix of every test id: `<prefix>-field`, `-input`, `-list`, `-station-<id>`, `-hint`, `-problem`. */
  testIdPrefix: string;
  /** i18n prefix holding `placeholder`, `hint` ({{example}}), `more` ({{count}}),
   *  `noMatch` and `pickOne` ({{query}}). */
  messages: string;
  /** The project's stations; null while it has none. */
  stations: StationIndex | null;
  /** The answer the field shows while nothing is typed. */
  shown: string;
  /** Beside the shown answer (a line dot, an icon), hidden while typing. */
  leading?: ReactNode;
  trailing?: ReactNode;
  /** A note inside the box after a short read-only answer. */
  inlineNote?: ReactNode;
  onPick: (station: StationEntry) => void;
  /** The first keystroke over the shown answer. */
  onTypingStart?: () => void;
  /** Escape threw the typed text away. */
  onTypingCancel?: () => void;
  extras?: StationComboboxExtra[];
  /** Right-hand detail of a station row. */
  rowDetail?: (station: StationEntry) => ReactNode;
  adornment?: ((api: StationComboboxApi) => ReactNode) | undefined;
  listMinWidth?: number;
  /** A field outside a dialog: Escape with nothing left to close leaves the field. */
  blurOnIdleEscape?: boolean;
  /** Leaving the field takes the station the text names outright, and keeps any
   *  other typed text with its problem line. Off, only Enter or a click picks,
   *  and leaving the field drops what was typed. */
  settleOnBlur?: boolean;
  disabled?: boolean;
}

export function StationCombobox({
  label,
  labelClassName = 'block text-sm text-text-secondary mb-1',
  testIdPrefix,
  messages,
  stations,
  shown,
  leading,
  trailing,
  inlineNote,
  onPick,
  onTypingStart,
  onTypingCancel,
  extras = [],
  rowDetail,
  adornment,
  listMinWidth = DEFAULT_LIST_MIN_WIDTH,
  blurOnIdleEscape = false,
  settleOnBlur = true,
  disabled = false,
}: StationComboboxProps) {
  const { t } = useTranslation();
  const colorOf = useLineColorOf();
  const id = useId();
  const field = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** What is being typed; null while the field shows its answer. */
  const [text, setText] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null);
  const [width, setWidth] = useState(listMinWidth);
  const [left, setLeft] = useState(false);

  const query = text ?? '';
  const matches = useMemo(
    () => (stations && query.trim() ? searchStations(stations, query, LIST_LIMIT) : null),
    [stations, query],
  );
  const entries = matches?.entries ?? [];
  const stationRows = entries.length;
  const optionCount = stationRows + extras.length;
  const active = open && cursor !== null && cursor < optionCount ? cursor : null;
  const optionId = (i: number) => `${id}-option-${i}`;

  const show = () => {
    if (disabled || open) return;
    setWidth(Math.max(listMinWidth, field.current?.getBoundingClientRect().width ?? 0));
    setCursor(null);
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    setCursor(null);
  };
  const finish = (fn: (typing: boolean) => void) => {
    const typing = text !== null;
    close();
    setText(null);
    fn(typing);
  };
  const select = (i: number) => {
    const station = entries[i];
    if (station) {
      finish(() => onPick(station));
      return;
    }
    const extra = extras[i - stationRows];
    if (extra) finish(extra.run);
  };
  const type = (next: string) => {
    if (text === null) onTypingStart?.();
    setText(next);
    setCursor(null);
    show();
  };
  /** Take the station the text names outright. False when it could be several, or none. */
  const settle = (): boolean => {
    const exact = matches?.exact;
    if (!exact) return false;
    finish(() => onPick(exact));
    return true;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        e.preventDefault();
        e.stopPropagation();
        if (!open) {
          show();
          return;
        }
        if (optionCount === 0) return;
        const last = optionCount - 1;
        const down = e.key === 'ArrowDown';
        setCursor(active === null ? (down ? 0 : last) : (active + (down ? 1 : last)) % optionCount);
        return;
      }
      case 'Enter':
        // Ctrl+Enter belongs to the surrounding form (New Line creates the line).
        if (e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        e.stopPropagation();
        if (active !== null) select(active);
        else if (!settle()) show();
        return;
      case 'Escape':
        if (!open && text === null) {
          // Nothing left to close: outside a dialog the key takes the user out of
          // the field, and travels on to the app's own Escape.
          if (blurOnIdleEscape) input.current?.blur();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        close();
        if (text !== null) {
          setText(null);
          onTypingCancel?.();
        }
        return;
      default:
    }
  };

  const style = useAnchoredFixedMenu(open, field, menu, {
    align: 'right', gap: 4, width, maxHeightCap: LIST_MAX_HEIGHT, scrollRef: list, remeasureKey: `${query}:${optionCount}`,
  });
  useDismissableLayer({ open, onDismiss: close, contains: [field, menu], scrollSafe: [menu], survivesUnrelatedScroll: true });
  // An answer shows selected, so typing replaces it instead of adding to it.
  useEffect(() => {
    if (text === null && document.activeElement === input.current) input.current?.select();
  }, [text, shown]);
  useEffect(() => {
    if (active !== null) document.getElementById(`${id}-option-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, id]);

  const problem =
    left && text !== null && query.trim() && !open
      ? t(`${messages}.${matches?.total ? 'pickOne' : 'noMatch'}`, { query: query.trim() })
      : null;
  const example = stations?.stations[0]?.entry;
  const hint = !stations
    ? null
    : !query.trim()
      ? t(`${messages}.hint`, { example: example ? stationLabelOf(example) : '' })
      : !matches?.total
        ? t(`${messages}.noMatch`, { query: query.trim() })
        : matches.total > stationRows
          ? t(`${messages}.more`, { count: matches.total - stationRows })
          : null;

  const row = (testId: string, i: number, body: ReactNode) => (
    <div
      key={testId}
      id={optionId(i)}
      role="option"
      aria-selected={active === i}
      className={`flex cursor-pointer items-center gap-2 px-3 py-1.5 ${active === i ? 'bg-accent-20' : ''}`}
      onMouseMove={() => setCursor(i)}
      onClick={() => select(i)}
      data-testid={testId}
    >
      {body}
    </div>
  );

  return (
    <div>
      <label className={labelClassName} htmlFor={`${id}-input`}>
        {label}
      </label>
      <div className="flex items-stretch gap-1.5">
        <div
          ref={field}
          className={`flex min-h-[38px] min-w-0 flex-1 items-center gap-2 rounded border border-border bg-background px-3 focus-within:border-accent focus-within:ring-1 focus-within:ring-accent ${disabled ? 'opacity-50' : 'cursor-text'}`}
          onMouseDown={(e) => {
            if (disabled) return;
            // The first click takes the focus, with the answer selected; the next
            // ones put the caret where they land.
            if (e.target !== input.current || document.activeElement !== input.current) e.preventDefault();
            input.current?.focus();
            if (open && e.target !== input.current) close();
            else show();
          }}
          data-testid={`${testIdPrefix}-field`}
        >
          {text === null && leading}
          <input
            ref={input}
            id={`${id}-input`}
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={open ? `${id}-list` : undefined}
            aria-activedescendant={active !== null ? optionId(active) : undefined}
            aria-invalid={problem !== null}
            aria-describedby={problem !== null ? `${id}-problem` : undefined}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            disabled={disabled}
            // No stations, nothing to type.
            readOnly={!stations}
            value={text ?? shown}
            placeholder={stations ? t(`${messages}.placeholder`) : undefined}
            onChange={(e) => type(e.target.value)}
            onFocus={(e) => {
              setLeft(false);
              e.currentTarget.select();
            }}
            onBlur={() => {
              // Another window took the focus: the field still has it here.
              if (document.activeElement === input.current) return;
              close();
              setLeft(true);
              if (text === null) return;
              if (!settleOnBlur) setText(null);
              else if (!settle() && !query.trim()) setText(null);
            }}
            onKeyDown={onKeyDown}
            className={`rounded-none border-0 bg-transparent p-0 placeholder:text-text-secondary focus:outline-none focus-visible:outline-none ${
              inlineNote ? 'shrink-0' : 'min-w-0 flex-1 truncate'
            }`}
            style={inlineNote ? { width: `${shown.length}ch` } : undefined}
            data-testid={`${testIdPrefix}-input`}
          />
          {inlineNote}
          {text === null && trailing}
          <span className="ml-auto shrink-0 text-text-secondary" aria-hidden>
            <ChevronDownIcon size={14} />
          </span>
        </div>
        {adornment?.({ finish, inputFocused: () => document.activeElement === input.current })}
      </div>
      {problem !== null && (
        <p id={`${id}-problem`} className="mt-1 text-sm text-error" data-testid={`${testIdPrefix}-problem`}>
          {problem}
        </p>
      )}
      {open &&
        createPortal(
          <div
            ref={menu}
            id={`${id}-list`}
            role="listbox"
            aria-label={label}
            data-dropdown-open
            style={{ ...style, zIndex: LIST_Z_INDEX }}
            className="flex flex-col overflow-hidden rounded border border-border bg-panel text-sm shadow-lg"
            // Keep the focus (and the typed text) in the field while picking.
            onMouseDown={(e) => e.preventDefault()}
            data-testid={`${testIdPrefix}-list`}
          >
            <div ref={list} role="presentation" className="min-h-0 overflow-auto">
              {entries.map((station, i) =>
                row(`${testIdPrefix}-station-${station.id}`, i, (
                  <>
                    <StationLineDot color={colorOf(station.lineId)} />
                    <span className="flex min-w-0 items-baseline" title={stationLabelOf(station)}>
                      <span className="truncate text-text-secondary">{station.lineName}</span>
                      <span className="shrink-0 whitespace-pre text-text-secondary">{' / '}</span>
                      <span className="shrink-0 font-semibold text-text-primary">{station.name}</span>
                      <span className="ml-1.5 shrink-0 text-xs text-text-secondary">{`#${station.id}`}</span>
                    </span>
                    {rowDetail?.(station)}
                  </>
                )),
              )}
            </div>
            {hint && (
              <p
                role="presentation"
                className={`shrink-0 px-3 py-2 text-xs text-text-secondary ${stationRows > 0 ? 'border-t border-border' : ''}`}
                data-testid={`${testIdPrefix}-hint`}
              >
                {hint}
              </p>
            )}
            {extras.length > 0 && (
              <div role="presentation" className={`shrink-0 ${hint || stationRows > 0 ? 'border-t border-border' : ''}`}>
                {extras.map((extra, i) =>
                  row(extra.testId, stationRows + i, extra.icon ? (
                    <>
                      {extra.icon}
                      <span>{extra.label}</span>
                    </>
                  ) : (
                    extra.label
                  )),
                )}
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

export function StationLineDot({ color }: { color: string | null }) {
  return (
    <span
      aria-hidden
      className="h-2 w-2 shrink-0 rounded-full border border-current"
      style={color ? { backgroundColor: color, borderColor: color } : undefined}
    />
  );
}
