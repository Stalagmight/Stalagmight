/**
 * GridColumn<Station> factory for the data-table stations view (issue #61).
 *
 * Mirrors the previous EditableTable columns (order, widths, formatting) as
 * SpreadsheetGrid column configs. Stations are derived from shots, so X/Y/Depth
 * are read-only, and so is the project-unique Station ID; the name (unique on
 * every line the station is on, a junction's other lines included: SPEC 4.1,
 * plan 5.3) and the comment are editable (never in a read-only view). The station's name pill sits in the row gutter. The GPS
 * (zero-datum) cell is a click target that opens the Edit Station dialog.
 */
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import type { Station } from '../../types/project';
import type { GridColumn } from '../common/SpreadsheetGrid/types';
import { ChevronDownIcon, DotIcon, LinkIcon } from '../common/icons';
import { formatFixed } from '../../i18n/format';
import { xyToGps } from '../../utils/coordinates';
import { displayStationName } from '../../utils/formatters';
import { stationRenameProblem, stationNameProblemMessage } from '../../utils/nameValidation';
import type { IdentityLabels } from '../../utils/stationIdentity';
import type { GpsCoordinates } from '../../types/project';

export interface StationColumnContext {
  t: TFunction;
  precision: { coordinates: number; depth: number; gps: number };
  geometryReadOnly: boolean;
  /** The survey's GPS anchor (first zero datum), as the map uses it; null when
   *  the project has none - the GPS columns then stay blank. */
  gpsOrigin: { latitude: number; longitude: number } | null;
  /** Click on the GPS (zero-datum) cell - opens the Edit Station dialog in
   *  the mode matching the station's zero-datum state. */
  onGpsCellClick: (station: Station) => void;
  /** Click on a connections cell with connections - opens the merged/closure
   *  station picker at the pointer. */
  onConnectionsCellClick: (station: Station, pos: { x: number; y: number }) => void;
  /** Names for the rename check and the connections tooltip. A rename to a
   *  name a native slot of another station shows, on a line the renamed
   *  station is native on, is refused inline before it reaches the backend
   *  (`stationNameTakenOn`, plan 5.3, RS-FX5). */
  labels?: Pick<IdentityLabels, 'station' | 'stationName' | 'stationId' | 'lineName' | 'stationNameTakenOn'>;
}

/**
 * The name a committed Name cell asks to set, or null when there is nothing to
 * send: not a string, empty, or the station's stored name once trimmed (a
 * re-typed or padded copy of the same name is no rename, and no undo step).
 */
export function stationRenameToSend(value: unknown, station: Pick<Station, 'name'>): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name === '' || name === station.name ? null : name;
}

const fixed = (precision: number) => (value: unknown): string =>
  typeof value === 'number' && Number.isFinite(value) ? formatFixed(value, undefined, precision) : '';

/**
 * The muted words after a dotted row's name in the Name column (RS-FX6,
 * P2-5): a line may show one name twice (RS-FX5), its own station and the
 * junction showing another line's station, and the Name column read "12"
 * twice. A foreign slot reads "(Main)", its home line, as plain text names
 * it ("12 (Main)"); a loop end "(loop end)". Null for a native row, or
 * without labels.
 */
export function nameQualifier(
  station: Pick<Station, 'station_ref' | 'shown'>,
  labels: Pick<IdentityLabels, 'lineName'> | undefined,
  t: TFunction,
): string | null {
  const shown = station.shown;
  if (!shown || !labels) return null;
  if (shown.loop_end) return t('dataTable.stationColumns.loopEndQualifier');
  if (shown.foreign && shown.home_line !== undefined && shown.home_line !== station.station_ref.line_id) {
    return t('dataTable.stationColumns.homeQualifier', { line: labels.lineName(shown.home_line) });
  }
  return null;
}

/**
 * The Name column's default width, CSS px (RS-FX8, N3): wide enough for a
 * three-digit name and its "(loop end)" qualifier at the grid's 12 px text
 * (about 6.5 px a character, plus the cell's 16 px padding); at 72 px "8
 * (loop end)" was cut to "8 (loop...". A longer qualifier (a long home line
 * name) truncates on its own, never the name; the tooltip has it whole.
 */
export const NAME_COLUMN_WIDTH = 112;

export function buildStationColumns(ctx: StationColumnContext): GridColumn<Station>[] {
  const { t, precision, geometryReadOnly } = ctx;

  const coordCol = (key: '_x' | '_y' | '_depth', header: string, prec: number): GridColumn<Station> => ({
    key,
    header,
    width: 90,
    align: 'right',
    getValue: (r) => (key === '_x' ? r.coordinates.x : key === '_y' ? r.coordinates.y : r.coordinates.z),
    format: fixed(prec),
  });

  // GPS per station: the backend only stores coordinates on zero-datum
  // stations, so derive the rest from local meters through the same
  // conversion and origin the map uses (utils/coordinates.xyToGps).
  const stationGps = (r: Station): GpsCoordinates | null => {
    if (r.gps_coordinates) return r.gps_coordinates;
    if (!ctx.gpsOrigin) return null;
    return xyToGps(r.coordinates, { ...ctx.gpsOrigin, depth_reference: 0 });
  };
  const gpsCol = (key: '_lat' | '_long', header: string): GridColumn<Station> => ({
    key,
    header,
    width: 100,
    align: 'right',
    getValue: (r) => {
      const gps = stationGps(r);
      return gps === null ? null : key === '_lat' ? gps.latitude : gps.longitude;
    },
    format: fixed(precision.gps),
  });

  return [
    {
      // The editable copy of the gutter's name pill (set_station_name: trimmed,
      // never empty, unique among the native slots of every line the shown
      // station is native on, RS-FX5). Hidden by default
      // (STATION_DEFAULT_HIDDEN / the backend panels default).
      key: 'name',
      header: t('dataTable.stationColumns.name'),
      fieldName: t('dataWorkspace.columns.name'),
      width: NAME_COLUMN_WIDTH,
      kind: 'text',
      getValue: (r) => displayStationName(r.name),
      // A dotted row says whose station it shows (P2-5); the edit, the copy
      // and the sort read the bare name.
      render: (r) => {
        const name = displayStationName(r.name);
        const qualifier = nameQualifier(r, ctx.labels, t);
        if (qualifier === null) {
          return (
            <span className="sg-cell-text" title={name || undefined}>
              {name}
            </span>
          );
        }
        // The name never truncates; the qualifier does, at its end.
        return (
          <span className="flex min-w-0 items-baseline" title={`${name} ${qualifier}`}>
            <span className="shrink-0 whitespace-pre">{`${name} `}</span>
            <span
              className="truncate text-text-secondary"
              data-testid={`station-name-qualifier-${r.station_ref.line_id}-${r.station_ref.station_index}`}
            >
              {qualifier}
            </span>
          </span>
        );
      },
      editable: !geometryReadOnly,
      // An empty name is not a name: skip the write rather than send it.
      parse: (raw) => (raw.trim() === '' ? undefined : raw.trim()),
      validate: (value, r) => {
        if (typeof value !== 'string' || !ctx.labels) return null;
        const takenOn = ctx.labels.stationNameTakenOn(r.station_ref, value.trim());
        const problem = stationRenameProblem(value, takenOn);
        return problem
          ? stationNameProblemMessage(problem, ctx.labels.lineName(takenOn ?? r.station_ref.line_id), value)
          : null;
      },
    },
    {
      // The Station ID the slot shows (read-only, RS 6): a foreign slot or a
      // loop end shows its kept station's.
      key: '_stationId',
      header: t('dataTable.stationColumns.stationId'),
      width: 84,
      align: 'right',
      getValue: (r) => r.shown?.id ?? r.id,
    },
    coordCol('_x', t('dataTable.stationColumns.x'), precision.coordinates),
    coordCol('_y', t('dataTable.stationColumns.y'), precision.coordinates),
    gpsCol('_lat', t('dataTable.stationColumns.lat')),
    gpsCol('_long', t('dataTable.stationColumns.long')),
    coordCol('_depth', t('dataTable.stationColumns.depth'), precision.depth),
    {
      key: '_zeroDatum',
      header: t('dataTable.stationColumns.zeroDatum'),
      width: 56,
      align: 'center',
      getValue: (r) => r.is_zero_datum,
      format: (v) => (v ? 'true' : 'false'),
      // The clickable dot follows the shots view's J/R pattern: the set state
      // renders a dot, the unset one a hover affordance; either opens the
      // Edit Station dialog (add-zero-datum or edit mode). Disabled in the
      // closure-adjusted (read-only) view - the dialog can set/remove the zero
      // datum, which must not mutate geometry while viewing the adjusted network
      // (same gate as the shot reference toggle and the station comment edit).
      render: (station): ReactNode => (
        <span
          className={`flex items-center justify-center ${geometryReadOnly ? 'cursor-default opacity-60' : 'cursor-pointer'}`}
          onClick={(e) => {
            e.stopPropagation();
            if (!geometryReadOnly) ctx.onGpsCellClick(station);
          }}
          title={geometryReadOnly ? undefined : t('dataTable.stationGps.edit')}
          data-testid={`station-gps-${station.station_ref.line_id}-${station.station_ref.station_index}`}
        >
          {station.is_zero_datum ? (
            <DotIcon size={20} />
          ) : geometryReadOnly ? null : (
            <span className="opacity-0 hover:opacity-30">
              <DotIcon size={20} />
            </span>
          )}
        </span>
      ),
    },
    {
      key: '_connections',
      header: t('dataTable.stationColumns.connections'),
      width: 60,
      align: 'center',
      getValue: (r) => (r.merged_with?.length ?? 0) + (r.closures_with?.length ?? 0) || '',
      render: (station): ReactNode => {
        const mergeCount = station.merged_with?.length ?? 0;
        const closureCount = station.closures_with?.length ?? 0;
        const total = mergeCount + closureCount;
        if (total === 0) return null;
        const tooltipParts: string[] = [];
        if (mergeCount > 0) {
          const named = (m: Station['station_ref']) => ctx.labels?.station(m, true) ?? '';
          tooltipParts.push(`Merges: ${station.merged_with.map(named).join(', ')}`);
        }
        if (closureCount > 0) {
          tooltipParts.push(`Closures: ${closureCount}`);
        }
        return (
          <span
            className="inline-flex cursor-pointer items-center justify-center gap-1"
            title={tooltipParts.join('\n')}
            onClick={(e) => {
              e.stopPropagation();
              ctx.onConnectionsCellClick(station, { x: e.clientX, y: e.clientY });
            }}
            data-testid={`station-conn-${station.station_ref.line_id}-${station.station_ref.station_index}`}
          >
            <LinkIcon size={12} />
            {total}
            {/* The arrowhead signals the picker behind the cell. */}
            <ChevronDownIcon size={10} />
          </span>
        );
      },
    },
    {
      key: 'comment',
      header: t('dataTable.stationColumns.comment'),
      width: 240,
      grow: true, // absorb leftover width so the grid fills the panel
      kind: 'text',
      multiline: true,
      getValue: (r) => r.comment ?? '',
      editable: !geometryReadOnly,
      parse: (raw) => (raw.trim() === '' ? null : raw), // empty/whitespace clears to null
    },
  ];
}
