/**
 * New Line's "Starts at" (#920): which station the line's station 0 joins,
 * answered in the form so a line tied to a known station needs no trip to the
 * map. Type a station, a line or both; or pick "Not joined", or the map.
 *
 * The first line of a project has nothing to join, so it is answered already.
 * Any later line starts unanswered: joining the wrong station, or none, is
 * never the default. Typing withdraws the answer until a row is picked (or the
 * text names one station outright), so Create can never use a station the
 * field no longer shows.
 *
 * A combobox over a portaled listbox, like `PeopleInput`: the focus and the
 * text stay in the field, and Escape closes the list before the dialog.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useAnchoredFixedMenu } from '../../hooks/useAnchoredFixedMenu';
import { useDecimalPrecision } from '../../hooks/useDecimalPrecision';
import { useDismissableLayer } from '../../hooks/useDismissableLayer';
import { useProse } from '../../hooks/useProse';
import { formatFixed } from '../../i18n/format';
import { compareStartDepth, type LineStart } from '../../utils/newLineStart';
import { searchStations, stationById, type StationEntry, type StationIndex } from '../../utils/stationSearch';
import { useLineColorOf } from '../common/LinePill';
import { ChevronDownIcon, CenterMapIcon } from '../common/icons';
import { Prose } from '../common/Prose';

/** Rows built for one search; the rest are counted ("12 more. Keep typing."). */
const LIST_LIMIT = 50;
const LIST_MAX_HEIGHT = 380;
/** Room for a line name beside "same depth - 12.6 m", wider than the field. */
const LIST_MIN_WIDTH = 380;
/** Above the dialog, as `PeopleInput`'s list is. */
const LIST_Z_INDEX = 9999;

const labelOf = (s: StationEntry): string => `${s.lineName} / ${s.name}`;

type Option =
  | { kind: 'start'; start: LineStart; testId: string; station?: StationEntry; label?: string }
  | { kind: 'pick-now'; testId: string; label: string };

interface LineStartFieldProps {
  value: LineStart | null;
  onChange: (start: LineStart | null) => void;
  /** Immediately pick a station or point on the map and return to the form. */
  onPickOnMap?: (restoreStart?: LineStart | null) => void;
  /** The project's stations; null while it has none (the first line). */
  stations: StationIndex | null;
  /** The first shot's Depth In, once typed: stations at that depth are marked. */
  depthIn: number | undefined;
  /** The field has the form's whole width: room to say why the first line is
   *  answered already. Otherwise `LineStartNote` says it. */
  wide: boolean;
  disabled?: boolean;
}

export function LineStartField({
  value,
  onChange,
  onPickOnMap,
  stations,
  depthIn,
  wide,
  disabled = false,
}: LineStartFieldProps) {
  const { t } = useTranslation();
  const precision = useDecimalPrecision();
  const colorOf = useLineColorOf();
  const id = useId();
  const field = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** What is being typed; null while the field shows its answer. */
  const [text, setText] = useState<string | null>(null);
  /** The answer Escape puts back. */
  const before = useRef<LineStart | null>(null);
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null);
  const [width, setWidth] = useState(LIST_MIN_WIDTH);
  const [left, setLeft] = useState(false);

  const picked = value?.kind === 'station' && stations ? (stationById(stations, value.stationId) ?? null) : null;
  const displayLabel = (s: StationEntry): string =>
    s.loopEndLineName
      ? t('identity.loopEndLabel', { station: labelOf(s), line: s.loopEndLineName })
      : labelOf(s);
  const centerLabel = t(stations ? 'newSection.start.notJoined' : 'newSection.start.center');
  const coord = (v: number) => formatFixed(v, undefined, precision.coordinates);
  const shown =
    value === null ? ''
      : value.kind === 'center' ? centerLabel
        : value.kind === 'map' ? t('newSection.start.onMap')
          : value.kind === 'point'
            ? t('newSection.start.point', { x: coord(value.position.x), y: coord(value.position.y) })
            : picked ? displayLabel(picked) : '';
  const showFirstLineInline = wide && !stations && value?.kind === 'center';

  const query = text ?? '';
  const matches = useMemo(
    () => (stations && query.trim() ? searchStations(stations, query, LIST_LIMIT) : null),
    [stations, query],
  );
  const options: Option[] = [
    ...(matches?.entries ?? []).map((station) => ({
      kind: 'start' as const,
      start: { kind: 'station' as const, stationId: station.id },
      testId: `line-start-station-${station.id}`,
      station,
    })),
    ...(onPickOnMap
      ? [{ kind: 'pick-now' as const, testId: 'line-start-pick-map-option', label: t('newSection.start.pickOnMapNow') }]
      : []),
    { kind: 'start', start: { kind: 'center' }, testId: 'line-start-center', label: centerLabel },
    { kind: 'start', start: { kind: 'map' }, testId: 'line-start-map', label: t('newSection.start.onMap') },
  ];
  const stationRows = matches?.entries.length ?? 0;
  const active = open && cursor !== null && cursor < options.length ? cursor : null;
  const optionId = (i: number) => `${id}-option-${i}`;

  const show = () => {
    if (disabled || open) return;
    setWidth(Math.max(LIST_MIN_WIDTH, field.current?.getBoundingClientRect().width ?? 0));
    setCursor(null);
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    setCursor(null);
  };
  const pick = (start: LineStart) => {
    close();
    setText(null);
    onChange(start);
  };
  const triggerPickOnMap = () => {
    if (disabled || !onPickOnMap) return;
    const prior = text !== null ? before.current : value;
    close();
    setText(null);
    onPickOnMap(prior);
  };
  const selectOption = (option: Option) => {
    if (option.kind === 'pick-now') triggerPickOnMap();
    else pick(option.start);
  };
  const type = (next: string) => {
    if (text === null) before.current = value;
    setText(next);
    setCursor(null);
    if (value !== null) onChange(null);
    show();
  };
  /** Take the station the text names outright. False when it could be several, or none. */
  const settle = (): boolean => {
    if (!matches?.exact) return false;
    pick({ kind: 'station', stationId: matches.exact.id });
    return true;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        e.preventDefault();
        e.stopPropagation();
        const last = options.length - 1;
        if (!open) {
          show();
          return;
        }
        const down = e.key === 'ArrowDown';
        setCursor(active === null ? (down ? 0 : last) : (active + (down ? 1 : last)) % options.length);
        return;
      }
      case 'Enter':
        // Ctrl+Enter creates the line (the dialog's).
        if (e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        e.stopPropagation();
        if (active !== null) selectOption(options[active]!);
        else if (!settle()) show();
        return;
      case 'Escape':
        if (!open && text === null) return;
        e.preventDefault();
        e.stopPropagation();
        close();
        if (text !== null) {
          setText(null);
          onChange(before.current);
        }
        return;
      default:
    }
  };

  const style = useAnchoredFixedMenu(open, field, menu, {
    align: 'right', gap: 4, width, maxHeightCap: LIST_MAX_HEIGHT, scrollRef: list, remeasureKey: `${query}:${options.length}`,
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
      ? t(matches?.total ? 'newSection.start.pickOne' : 'newSection.start.noMatch', { query: query.trim() })
      : null;
  const example = stations?.stations[0]?.entry;
  const hint = !stations
    ? null
    : !query.trim()
      ? t('newSection.start.hint', { example: example ? labelOf(example) : '' })
      : !matches?.total
        ? t('newSection.start.noMatch', { query: query.trim() })
        : matches.total > stationRows
          ? t('newSection.start.more', { count: matches.total - stationRows })
          : null;

  const row = (option: Option, i: number, body: ReactNode) => (
    <div
      key={option.testId}
      id={optionId(i)}
      role="option"
      aria-selected={active === i}
      className={`flex cursor-pointer items-center gap-2 px-3 py-1.5 ${active === i ? 'bg-accent-20' : ''}`}
      onMouseMove={() => setCursor(i)}
      onClick={() => selectOption(option)}
      data-testid={option.testId}
    >
      {body}
    </div>
  );

  return (
    <div>
      <label className="block text-sm text-text-secondary mb-1" htmlFor={`${id}-input`}>
        {t('newSection.labels.start')}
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
          data-testid="line-start-field"
        >
          {picked && text === null && <LineDot color={colorOf(picked.lineId)} />}
          {value?.kind === 'point' && text === null && (
            <CenterMapIcon size={14} className="shrink-0 text-accent" />
          )}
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
            // The first line has no station to type.
            readOnly={!stations}
            value={text ?? shown}
            placeholder={stations ? t('newSection.start.placeholder') : undefined}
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
              if (text !== null && !settle() && !query.trim()) setText(null);
            }}
            onKeyDown={onKeyDown}
            className={`rounded-none border-0 bg-transparent p-0 placeholder:text-text-secondary focus:outline-none focus-visible:outline-none ${
              showFirstLineInline ? 'shrink-0' : 'min-w-0 flex-1 truncate'
            }`}
            style={showFirstLineInline ? { width: `${shown.length}ch` } : undefined}
            data-testid="line-start-input"
          />
          {showFirstLineInline && (
            <span className="min-w-0 flex-1 truncate text-sm text-text-secondary" data-testid="line-start-first-line">
              {t('newSection.start.firstLine')}
            </span>
          )}
          {picked && text === null && (
            <span className="shrink-0 text-xs text-text-secondary">{`#${picked.shownId ?? picked.id}`}</span>
          )}
          <span className="ml-auto shrink-0 text-text-secondary" aria-hidden>
            <ChevronDownIcon size={14} />
          </span>
        </div>
        {onPickOnMap && (
          <button
            type="button"
            disabled={disabled}
            className="inline-flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded border border-border bg-button-secondary text-text-primary transition-colors hover:border-accent hover:bg-button-secondary-hover focus:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50"
            title={t('newSection.start.pickOnMapTooltip')}
            aria-label={t('newSection.start.pickOnMap')}
            onMouseDown={(e) => {
              // Keep our combobox from blurring and flashing an error on the way
              // out, while letting an open shot cell or surveyor input blur and
              // commit its edit before map picking captures the form state.
              if (document.activeElement === input.current) e.preventDefault();
            }}
            onClick={triggerPickOnMap}
            data-testid="line-start-pick-map"
          >
            <CenterMapIcon size={16} />
          </button>
        )}
      </div>
      {problem !== null && (
        <p id={`${id}-problem`} className="mt-1 text-sm text-error" data-testid="line-start-problem">
          {problem}
        </p>
      )}
      {open &&
        createPortal(
          <div
            ref={menu}
            id={`${id}-list`}
            role="listbox"
            aria-label={t('newSection.labels.start')}
            data-dropdown-open
            style={{ ...style, zIndex: LIST_Z_INDEX }}
            className="flex flex-col overflow-hidden rounded border border-border bg-panel text-sm shadow-lg"
            // Keep the focus (and the typed text) in the field while picking.
            onMouseDown={(e) => e.preventDefault()}
            data-testid="line-start-list"
          >
            <div ref={list} role="presentation" className="min-h-0 overflow-auto">
              {options.slice(0, stationRows).map((option, i) => {
                if (option.kind !== 'start' || !option.station) return null;
                const station = option.station;
                const same =
                  depthIn !== undefined && compareStartDepth(station.depth, depthIn, precision.depth) === 'same';
                return row(option, i, (
                  <>
                    <LineDot color={colorOf(station.lineId)} />
                    <span className="flex min-w-0 items-baseline" title={labelOf(station)}>
                      <span className="truncate text-text-secondary">{station.lineName}</span>
                      <span className="shrink-0 whitespace-pre text-text-secondary">{' / '}</span>
                      <span className="shrink-0 font-semibold text-text-primary">{station.name}</span>
                      <span className="ml-1.5 shrink-0 text-xs text-text-secondary">{`#${station.id}`}</span>
                    </span>
                    <span className={`ml-auto shrink-0 pl-2 text-xs ${same ? 'text-success' : 'text-text-secondary'}`}>
                      {t(same ? 'newSection.start.sameDepth' : 'newSection.start.deep', {
                        depth: formatFixed(station.depth, undefined, precision.depth),
                      })}
                    </span>
                  </>
                ));
              })}
            </div>
            {hint && (
              <p
                role="presentation"
                className={`shrink-0 px-3 py-2 text-xs text-text-secondary ${stationRows > 0 ? 'border-t border-border' : ''}`}
                data-testid="line-start-hint"
              >
                {hint}
              </p>
            )}
            <div role="presentation" className={`shrink-0 ${hint || stationRows > 0 ? 'border-t border-border' : ''}`}>
              {options.slice(stationRows).map((option, i) =>
                row(
                  option,
                  stationRows + i,
                  option.kind === 'pick-now' ? (
                    <>
                      <CenterMapIcon size={14} className="shrink-0 text-accent" />
                      <span>{option.label}</span>
                    </>
                  ) : (
                    option.label
                  ),
                ),
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

function LineDot({ color }: { color: string | null }) {
  return (
    <span
      aria-hidden
      className="h-2 w-2 shrink-0 rounded-full border border-current"
      style={color ? { backgroundColor: color, borderColor: color } : undefined}
    />
  );
}

/**
 * What the chosen start will do, beside the buttons: the join and how the two
 * depths compare, or the map step that comes next. A depth difference is a
 * note, never a block: two dives can honestly read different depths.
 */
export function LineStartNote({
  start,
  stations,
  depthIn,
  wide,
  returnsToData,
}: {
  start: LineStart | null;
  stations: StationIndex | null;
  depthIn: number | undefined;
  /** As the field's: false when the first line's reason has to go here. */
  wide: boolean;
  returnsToData: boolean;
}) {
  const { t } = useTranslation();
  const precision = useDecimalPrecision();
  const prose = useProse();
  if (start === null || (start.kind === 'center' && !stations && wide)) return null;
  if (start.kind === 'point') {
    return (
      <p className="text-sm text-text-secondary" data-testid="line-start-note">
        {t('newSection.start.pointNote', {
          x: formatFixed(start.position.x, undefined, precision.coordinates),
          y: formatFixed(start.position.y, undefined, precision.coordinates),
        })}
      </p>
    );
  }
  if (start.kind !== 'station') {
    const key =
      start.kind === 'map'
        ? returnsToData ? 'mapNoteFromData' : 'mapNote'
        : stations ? 'centerNote' : 'firstLine';
    return (
      <p className="text-sm text-text-secondary" data-testid="line-start-note">
        {t(`newSection.start.${key}`)}
      </p>
    );
  }
  const station = stations ? stationById(stations, start.stationId) : undefined;
  if (!station) return null;
  const agreement = depthIn === undefined ? null : compareStartDepth(station.depth, depthIn, precision.depth);
  const depth = (v: number) => formatFixed(v, undefined, precision.depth);
  return (
    <div className="text-sm text-text-secondary" data-testid="line-start-note">
      <p>
        <Prose text={t('newSection.start.joins', { station: prose.station(station.ref, true) })} />
      </p>
      {agreement !== null && depthIn !== undefined && (
        <p
          className={agreement === 'same' ? 'text-success' : agreement === 'apart' ? 'text-warning-text' : ''}
          data-testid="line-start-depths"
          data-agreement={agreement}
        >
          {t(`newSection.start.depths.${agreement}`, {
            station: depth(station.depth),
            shot: depth(depthIn),
            difference: depth(Math.abs(station.depth - depthIn)),
          })}
        </p>
      )}
    </div>
  );
}
