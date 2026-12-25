/**
 * Small cached lookups over a `DataModelCtx` shared by the column, link and
 * edit logic: per-category precision, row names, the line objects (for the
 * per-shot survey credit), the GPS origin, and a translator with English
 * fallbacks so the pure model works without i18n.
 *
 * Every cache is a WeakMap keyed by an object the store replaces on change
 * (SurveyData, Project), so nothing here can go stale or leak.
 */
import type { DecimalPrecision } from '../../../types/config';
import type { Line, SurveyCredit } from '../../../types/ipc.generated';
import type { Project } from '../../../types/project';
import type { SurveyData } from '../../../types/survey-data';
import { lazyLineHasNoCredits } from '../../../utils/projectPeople';
import { formatFixed } from '../../../i18n/format';
import type { DataModelCtx, DataRow, ShotRow } from '../types';
import { rowIdLabel } from './rowIds';

export function decimalsOf(ctx: DataModelCtx): DecimalPrecision {
  if (ctx.decimals) return ctx.decimals;
  const p = ctx.precision;
  return { length: p, coordinates: p, depth: p, azimuth: p, inclination: p, gps: 6 };
}

/** `formatFixed` in the ctx locale; '' for a non-finite value. */
export function fmt(ctx: DataModelCtx, value: number, places: number): string {
  return Number.isFinite(value) ? formatFixed(value, ctx.locale, places) : '';
}

// Keep positive ties visible even when the configured precision would show zero.
export function formatLength(ctx: DataModelCtx, value: number, digits: number): string {
  const text = fmt(ctx, value, digits);
  return value > 0 && value < 1 && text === fmt(ctx, 0, digits)
    ? value.toLocaleString(ctx.locale, { useGrouping: false, maximumSignificantDigits: 7 })
    : text;
}

/** `t(key, opts)` when the ctx has a translator, else the English fallback with
 *  `{{name}}` placeholders filled from `opts`. */
export function tr(ctx: Pick<DataModelCtx, 't'>, key: string, fallback: string, opts?: Record<string, unknown>): string {
  if (ctx.t) return String(ctx.t(key, opts ?? {}));
  if (!opts) return fallback;
  return fallback.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(opts[k] ?? ''));
}

export function lineLabelOf(ctx: DataModelCtx, lineId: number): string {
  return ctx.lineLabels.get(lineId) ?? String(lineId);
}

/** "<label>:<index>" for a station. */
export function stationName(ctx: DataModelCtx, lineId: number, stationIndex: number): string {
  return `${lineLabelOf(ctx, lineId)}:${stationIndex}`;
}

/** "<label>:<position>" for a shot (1-based position). */
export function shotName(ctx: DataModelCtx, lineId: number, position: number): string {
  return `${lineLabelOf(ctx, lineId)}:${position}`;
}

/** What "Copy row name" copies: a station / shot row's canonical ID ("0:5",
 *  whatever `ROW_ID_MODE` the gutter shows - a bare index would lose the
 *  line once pasted elsewhere); a header row its line's full name. */
export function rowName(ctx: DataModelCtx, row: DataRow): string {
  if (row.kind !== 'line') return rowIdLabel(row, 'canonical');
  return ctx.lineNames.get(row.lineId) ?? lineLabelOf(ctx, row.lineId);
}

const lineOrderCache = new WeakMap<SurveyData, Map<number, number>>();
/** Line id -> declaration order. */
export function lineOrderOf(data: SurveyData): Map<number, number> {
  let m = lineOrderCache.get(data);
  if (!m) {
    m = new Map(data.lines.map((s, i) => [s.id, i]));
    lineOrderCache.set(data, m);
  }
  return m;
}

const lineObjectCache = new WeakMap<Project, Map<number, Line>>();
function lineObject(project: Project, lineId: number): Line | undefined {
  let m = lineObjectCache.get(project);
  if (!m) {
    m = new Map(project.lines.map((s) => [s.id, s]));
    lineObjectCache.set(project, m);
  }
  return m.get(lineId);
}

const creditFreeCache = new WeakMap<object, boolean>();
/**
 * A shot's survey credit. Credit lives only on materialized `Shot` objects, so
 * this reads `line.shots` for THAT line (once, then cached by the
 * loader) - and skips even that for a lazy line that credits nobody. Only
 * visible credit cells, or a search / filter over a credit column, call it.
 */
export function shotCredit(ctx: DataModelCtx, row: ShotRow): SurveyCredit | undefined {
  const line = lineObject(ctx.project, row.lineId);
  if (!line) return undefined;
  let free = creditFreeCache.get(line);
  if (free === undefined) {
    free = lazyLineHasNoCredits(line);
    creditFreeCache.set(line, free);
  }
  if (free) return undefined;
  const shot = line.shots[row.shotIndex];
  return shot && shot.id === row.shotId ? shot.credit : line.shots.find((s) => s.id === row.shotId)?.credit;
}

const gpsOriginCache = new WeakMap<Project, { latitude: number; longitude: number } | null>();
/** The survey's GPS anchor (first zero datum), as the map and DataTable use it. */
export function gpsOriginOf(project: Project): { latitude: number; longitude: number } | null {
  if (gpsOriginCache.has(project)) return gpsOriginCache.get(project)!;
  const gps = project.zero_datums?.[0]?.gps;
  const origin = gps ? { latitude: gps.latitude, longitude: gps.longitude } : null;
  gpsOriginCache.set(project, origin);
  return origin;
}
