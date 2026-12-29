/**
 * Build the Data workspace's rows: per line (declaration order) an optional
 * header, then station 0, shot 1, station 1, ..., shot n, station n.
 * Reads the struct-of-arrays SurveyData only (never materializes Shot objects):
 * one pass over the station arrays to index them, one pass over the lines.
 */
import type { SurveyData } from '../../../types/survey-data';
import { occurrenceIds } from '../../common/SpreadsheetGrid/pastePreview';
import type { DataEntityRow, DataGridRow, DataRow, ShotRow, StationRow, StoredRow } from '../types';

export const lineRowKey = (lineId: number) => `sec:${lineId}`;
export const stationRowKey = (lineId: number, stationIndex: number) => `st:${lineId}:${stationIndex}`;
export const shotRowKey = (lineId: number, shotId: number) => `sh:${lineId}:${shotId}`;

/** (lineId, stationIndex) -> global station index, built once per SurveyData. */
const stationIndexCache = new WeakMap<SurveyData, Map<number, Map<number, number>>>();

export function stationGlobalIndex(data: SurveyData): Map<number, Map<number, number>> {
  let cached = stationIndexCache.get(data);
  if (cached) return cached;
  cached = new Map();
  for (let g = 0; g < data.stationCount; g++) {
    const sid = data.stationLineIds[g]!;
    let inner = cached.get(sid);
    if (!inner) cached.set(sid, (inner = new Map()));
    inner.set(data.stationIndices[g]!, g);
  }
  stationIndexCache.set(data, cached);
  return cached;
}

const heldRowIdsCache = new WeakMap<SurveyData, string[]>();

/** What a held paste calls a row (`PastePreviewConfig.rowId`): a station by its
 *  Station ID, since its key is its place in the line and moves on when a shot
 *  is added or deleted before it. */
export function heldRowId(data: SurveyData, row: DataGridRow): string {
  if (row.kind !== 'station') return row.key;
  let ids = heldRowIdsCache.get(data);
  if (!ids) {
    ids = occurrenceIds(Array.from(data.stationIds, (id, g) => `st:${data.stationLineIds[g]}:id${id}`));
    heldRowIdsCache.set(data, ids);
  }
  return ids[row.g]!;
}

export function buildDataRows(data: SurveyData, opts: { showLineHeaders: boolean }): StoredRow[] {
  const stationG = stationGlobalIndex(data);
  const rows: StoredRow[] = [];
  data.lines.forEach((sec, lineOrder) => {
    const lineId = sec.id;
    if (opts.showLineHeaders) {
      rows.push({ kind: 'line', key: lineRowKey(lineId), lineId, lineOrder, order: rows.length });
    }
    const stations = stationG.get(lineId);
    for (let i = 0; i <= sec.shotCount; i++) {
      const sg = stations?.get(i);
      if (sg !== undefined) {
        const station: StationRow = {
          kind: 'station',
          key: stationRowKey(lineId, i),
          lineId,
          lineOrder,
          order: rows.length,
          stationIndex: i,
          g: sg,
        };
        rows.push(station);
      }
      if (i < sec.shotCount) {
        const g = sec.shotOffset + i;
        const shotId = data.shotIds[g]!;
        const shot: ShotRow = {
          kind: 'shot',
          key: shotRowKey(lineId, shotId),
          lineId,
          lineOrder,
          order: rows.length,
          shotIndex: i,
          position: i + 1,
          shotId,
          g,
        };
        rows.push(shot);
      }
    }
  });
  return rows;
}

export function isEntityRow(row: DataGridRow | undefined): row is DataEntityRow {
  return row?.kind === 'station' || row?.kind === 'shot';
}

/** Position of an entity inside its line's interleaved run: station i -> 2i,
 *  shot i -> 2i + 1. Two rows of one line are adjacent iff these differ by 1. */
export function lineRunPosition(row: DataEntityRow): number {
  return row.kind === 'station' ? row.stationIndex * 2 : row.shotIndex * 2 + 1;
}

/** Count stations / shots / lines in a row list (headers count lines). */
export function countRows(rows: readonly DataRow[]): { stations: number; shots: number; lines: number } {
  let stations = 0;
  let shots = 0;
  const lines = new Set<number>();
  for (const r of rows) {
    if (r.kind === 'station') stations++;
    else if (r.kind === 'shot') shots++;
    lines.add(r.lineId);
  }
  return { stations, shots, lines: lines.size };
}

/** Index the displayed rows and track their order for scroll restoration and
 *  editor tracking in the same pass. Mix the numeric parts of each survey key
 *  directly. Temporary paste rows have their own selection handling. */
export function indexViewRows(rows: readonly DataGridRow[]) {
  const rowIndexByKey = new Map<string, number>();
  let version = 0;
  let count = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    rowIndexByKey.set(row.key, i);
    if (row.kind === 'append') continue;
    count++;
    version = Math.imul(version ^ row.lineId, 16777619);
    const kind = row.kind === 'line' ? 1 : row.kind === 'station' ? 2 : row.kind === 'shot' ? 3 : 4;
    version = Math.imul(version ^ kind, 16777619);
    const id = row.kind === 'station' ? row.stationIndex : row.kind === 'shot' ? row.shotId
      : row.kind === 'draft' ? Number(row.key.slice(4)) : 0;
    version = Math.imul(version ^ id, 16777619);
  }
  return { rowIndexByKey, rowsVersion: `${count}:${version >>> 0}` };
}

export type ParsedRowKey =
  | { kind: 'line'; lineId: number }
  | { kind: 'station'; lineId: number; stationIndex: number }
  | { kind: 'shot'; lineId: number; shotId: number };

/** Inverse of the row-key builders; null for anything else. */
export function parseRowKey(key: string): ParsedRowKey | null {
  const parts = key.split(':');
  const nums = parts.slice(1).map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return null;
  if (parts[0] === 'sec' && nums.length === 1) return { kind: 'line', lineId: nums[0]! };
  if (parts[0] === 'st' && nums.length === 2) return { kind: 'station', lineId: nums[0]!, stationIndex: nums[1]! };
  if (parts[0] === 'sh' && nums.length === 2) return { kind: 'shot', lineId: nums[0]!, shotId: nums[1]! };
  return null;
}

/**
 * {@link rowsVersionOf}, and the stations the rows stand on. A row key is a
 * place in its line: when the line is reversed the keys stay (stations only, or
 * a line of one shot) and name other stations.
 */
export function placedRowsVersion(rows: readonly DataRow[], data: SurveyData): string {
  const stations = stationGlobalIndex(data);
  let h = 0x811c9dc5;
  for (const r of rows) {
    const g = r.kind === 'station' ? r.g : r.kind === 'shot' ? stations.get(r.lineId)?.get(r.shotIndex) : undefined;
    h = Math.imul(h ^ (g === undefined ? 0 : data.stationIds[g]! + 1), 0x01000193);
  }
  return `${rowsVersionOf(rows)}:${(h >>> 0).toString(36)}`;
}

/** FNV-1a over the row keys: changes whenever the rows or their order do. */
export function rowsVersionOf(rows: readonly DataRow[]): string {
  let h = 0x811c9dc5;
  for (const r of rows) {
    const k = r.key;
    for (let i = 0; i < k.length; i++) {
      h ^= k.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    h ^= 0x7c;
  }
  return `${rows.length}:${(h >>> 0).toString(36)}`;
}
