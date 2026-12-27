/**
 * What the Data workspace calls a station, a shot and a line. The names are
 * the app's own (SPEC 4.2, 6.3.1), all from `utils/stationIdentity`: a station
 * is its name and its Station ID, a shot its two stations (`4 → 5`), a line
 * its name. The positional handles that address them (a line id, a station
 * index, a shot's position) stay in row keys and test ids and are never shown.
 *
 * A name is unique only within its line, so text that leaves the table
 * ("Copy row name", the Back to Data chip, a toast) always carries the line:
 * `Main Line / 5`, `Main Line: 4 → 5`.
 */
import type { Project } from '../../../types/project';
import type { SurveyData } from '../../../types/survey-data';
import { identityLabels, type IdentityLabels } from '../../../utils/stationIdentity';
import type { DataEntityRow, DataModelCtx, StoredRow } from '../types';

interface NameCache {
  project: Project;
  labels: IdentityLabels;
  /** Row key -> the row's name, without and with its line. Filled as asked:
   *  a find reads every row's, once per keystroke. */
  short: Map<string, string>;
  full: Map<string, string>;
}

// Keyed by objects the store replaces on change, so nothing goes stale.
const cache = new WeakMap<SurveyData, NameCache>();

function namesOf(ctx: DataModelCtx): NameCache {
  let entry = cache.get(ctx.data);
  if (!entry || entry.project !== ctx.project) {
    entry = {
      project: ctx.project,
      labels: identityLabels({
        surveyData: ctx.data,
        lines: ctx.project.lines,
        closures: ctx.project.loop_closures,
      }),
      short: new Map(),
      full: new Map(),
    };
    cache.set(ctx.data, entry);
  }
  return entry;
}

/** The app's identity labels over the workspace's data. */
export function labelsOf(ctx: DataModelCtx): IdentityLabels {
  return namesOf(ctx).labels;
}

function nameRow(labels: IdentityLabels, row: DataEntityRow, withLine: boolean): string {
  return row.kind === 'station'
    ? labels.station({ line_id: row.lineId, station_index: row.stationIndex }, withLine)
    : labels.shotAt(row.lineId, row.shotIndex, withLine);
}

function cached(names: Map<string, string>, labels: IdentityLabels, row: DataEntityRow, withLine: boolean): string {
  let name = names.get(row.key);
  if (name === undefined) names.set(row.key, (name = nameRow(labels, row, withLine)));
  return name;
}

/** A row's name in its line: `5`, `4 → 5`; `12 (Main Line)` for a station that
 *  belongs to another line, `3 (loop end on Loop)` for a loop end. */
export function rowName(ctx: DataModelCtx, row: DataEntityRow): string {
  const { labels, short } = namesOf(ctx);
  return cached(short, labels, row, false);
}

/** A row's name with its line (`Main Line / 5`, `Main Line: 4 → 5`); a header
 *  row is its line's name. */
export function rowFullName(ctx: DataModelCtx, row: StoredRow): string {
  const { labels, full } = namesOf(ctx);
  return row.kind === 'line' ? labels.lineName(row.lineId) : cached(full, labels, row, true);
}

/** The Station ID a station row shows, or null (a shot has none). */
export function rowStationId(ctx: DataModelCtx, row: DataEntityRow): number | null {
  if (row.kind !== 'station') return null;
  return labelsOf(ctx).shownStationId({ line_id: row.lineId, station_index: row.stationIndex });
}

/** How a Station ID is written beside a name: `#512`. */
export const stationIdText = (id: number | null): string => (id === null ? '' : `#${id}`);
