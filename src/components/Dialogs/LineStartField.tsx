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
 * The search box itself is the shared `StationCombobox`: the focus and the
 * text stay in the field, and Escape closes the list before the dialog.
 */
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useDecimalPrecision } from '../../hooks/useDecimalPrecision';
import { useProse } from '../../hooks/useProse';
import { formatFixed } from '../../i18n/format';
import { compareStartDepth, type LineStart } from '../../utils/newLineStart';
import { stationById, type StationEntry, type StationIndex } from '../../utils/stationSearch';
import { useLineColorOf } from '../common/LinePill';
import { CenterMapIcon } from '../common/icons';
import { Prose } from '../common/Prose';
import { StationCombobox, StationLineDot, stationLabelOf } from '../common/StationCombobox';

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
  /** The answer Escape puts back. */
  const before = useRef<LineStart | null>(null);

  const picked = value?.kind === 'station' && stations ? (stationById(stations, value.stationId) ?? null) : null;
  const displayLabel = (s: StationEntry): string =>
    s.loopEndLineName
      ? t('identity.loopEndLabel', { station: stationLabelOf(s), line: s.loopEndLineName })
      : stationLabelOf(s);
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

  /** The answer before the typing that withdrew it, or the one still shown. */
  const prior = (typing: boolean) => (typing ? before.current : value);
  const pickOnMap = (typing: boolean) => {
    if (!disabled) onPickOnMap?.(prior(typing));
  };

  return (
    <StationCombobox
      label={t('newSection.labels.start')}
      testIdPrefix="line-start"
      messages="newSection.start"
      stations={stations}
      shown={shown}
      disabled={disabled}
      leading={
        picked ? <StationLineDot color={colorOf(picked.lineId)} />
          : value?.kind === 'point' ? <CenterMapIcon size={14} className="shrink-0 text-accent" />
            : null
      }
      trailing={
        picked ? <span className="shrink-0 text-xs text-text-secondary">{`#${picked.shownId ?? picked.id}`}</span> : null
      }
      inlineNote={
        showFirstLineInline ? (
          <span className="min-w-0 flex-1 truncate text-sm text-text-secondary" data-testid="line-start-first-line">
            {t('newSection.start.firstLine')}
          </span>
        ) : undefined
      }
      // Typing withdraws the answer until a row is picked, so Create can never
      // use a station the field no longer shows.
      onTypingStart={() => {
        before.current = value;
        if (value !== null) onChange(null);
      }}
      onTypingCancel={() => onChange(before.current)}
      onPick={(station) => onChange({ kind: 'station', stationId: station.id })}
      extras={[
        ...(onPickOnMap
          ? [{
              testId: 'line-start-pick-map-option',
              label: t('newSection.start.pickOnMapNow'),
              icon: <CenterMapIcon size={14} className="shrink-0 text-accent" />,
              run: pickOnMap,
            }]
          : []),
        { testId: 'line-start-center', label: centerLabel, run: () => onChange({ kind: 'center' }) },
        { testId: 'line-start-map', label: t('newSection.start.onMap'), run: () => onChange({ kind: 'map' }) },
      ]}
      rowDetail={(station) => {
        const same = depthIn !== undefined && compareStartDepth(station.depth, depthIn, precision.depth) === 'same';
        return (
          <span className={`ml-auto shrink-0 pl-2 text-xs ${same ? 'text-success' : 'text-text-secondary'}`}>
            {t(same ? 'newSection.start.sameDepth' : 'newSection.start.deep', {
              depth: formatFixed(station.depth, undefined, precision.depth),
            })}
          </span>
        );
      }}
      adornment={
        onPickOnMap
          ? ({ finish, inputFocused }) => (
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
                  if (inputFocused()) e.preventDefault();
                }}
                onClick={() => {
                  if (!disabled) finish(pickOnMap);
                }}
                data-testid="line-start-pick-map"
              >
                <CenterMapIcon size={16} />
              </button>
            )
          : undefined
      }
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
