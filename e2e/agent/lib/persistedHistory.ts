/**
 * White-box inspector for the persisted `history` section of a `.stalx` v2 file.
 *
 * Mirrors the live Rust wire format in:
 *  - `src-tauri/crates/models/src/survey/changeset/entry.rs` (`HistoryEntry` / `WireOut`)
 *  - `src-tauri/crates/models/src/survey/changeset.rs` (`Changeset`, `CounterChange`)
 *  - `src-tauri/crates/models/src/survey/changeset/{stations,lines,shots,lists}.rs`
 *
 * Verifies that the saved file on disk really carries valid wire structures and
 * every live `HistoryEntry` / `Changeset` shape the persistence coverage plan
 * promises, rather than relying solely on a hand-transcribed `commandType` map.
 */
import * as fs from 'fs';
import { sniffStalx } from './fixtures';

/** Supported `HistoryEntry.v` format versions (`entry.rs`: OLDEST..=CURRENT). */
export const OLDEST_HISTORY_FORMAT_VERSION = 2;
export const CURRENT_HISTORY_FORMAT_VERSION = 3;

/** Mirrors `MAX_V2_FILE_BYTES` (`stalx_v2/types.rs`): 256 MiB file-size cap. */
export const MAX_V2_FILE_BYTES = 256 * 1024 * 1024;

/** Strict RFC 3339 UTC/offset timestamp pattern (`entry.rs` uses `DateTime::parse_from_rfc3339`). */
const RFC3339_RE =
  /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/**
 * Canonical list of every distinct persisted `HistoryEntry` and `Changeset`
 * wire shape that the station-graph undo engine writes into `.stalx` v2
 * `history.{undo,redo}`.
 */
export const ALL_HISTORY_SHAPES = [
  // HistoryEntry envelope (`entry.rs`)
  'entry:v3-label-parts',
  'entry:refs',
  'entry:recorded-preview',
  // ProjectChanges (`changeset.rs`)
  'ops:project.name',
  'ops:project.settings',
  // StationChanges (`stations.rs`)
  'ops:stations.add',
  'ops:stations.del',
  'ops:stations.name',
  'ops:stations.comment',
  'ops:stations.archived',
  // Line & shot changes (`changeset.rs`, `lines.rs`, `shots.rs`)
  'ops:order',
  'ops:lines.create',
  'ops:lines.delete',
  'ops:lines.meta',
  'ops:lines.meta.hand',
  'ops:lines.meta.sec',
  'ops:shots.rows',
  'ops:shots.copy-forward',
  'ops:shots.copy-edits',
  'ops:shots.copy-reversed',
  // List & table changes (`changeset.rs`)
  'ops:datums',
  'ops:placements',
  'ops:closures',
  'ops:sections',
  'ops:counters',
  'ops:credits',
] as const;

export type HistoryShape = (typeof ALL_HISTORY_SHAPES)[number];

/**
 * Persisted `Changeset` fields intentionally outside the in-session persistence
 * coverage plan, with why each is owned elsewhere.
 */
export const OUT_OF_SCOPE_CHANGESET_FIELDS: Readonly<Record<string, string>> = {
  'ops.project.location': 'set at project creation / migration, not edited by an in-session command',
  'ops.project.created': 'project creation timestamp, immutable during normal editing',
  'ops.stations.external': 'populated only by external survey format importers',
  'ops.lines[].meta.hand': 'legacy migrated hand-move offsets; live move_station rewrites shot geometry and folds them away',
  'ops.file_hashes': 'populated by imports / untrack_import (covered by import-dialog-fuzz and undo-redo-fuzz v3)',
  'ops.line_hashes': 'populated by imports / untrack_import (covered by import-dialog-fuzz and undo-redo-fuzz v3)',
};

export interface PersistedEntrySummary {
  stack: 'undo' | 'redo';
  index: number;
  version: number;
  kind: string;
  label: string;
  shapes: HistoryShape[];
}

export interface PersistedHistoryReport {
  undoCount: number;
  redoCount: number;
  /** Command kinds (`k`) in stack order (oldest->newest for undo, as stored in `.stalx` v2). */
  undoKinds: string[];
  redoKinds: string[];
  entries: PersistedEntrySummary[];
  /** Count of entries carrying each observed `HistoryShape`. */
  shapeCounts: Map<HistoryShape, number>;
  /** Structural wire-format violations found across entries (empty when sound). */
  issues: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): boolean {
  return (
    (typeof value === 'number' && Number.isInteger(value) && value >= 0) ||
    (typeof value === 'bigint' && value >= 0n)
  );
}

function hasNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/** Validate Rust `ListChange<T>` (`lists.rs`): `{ n: [u32, u32], h: [[at, before[], after[]], ...] }`. */
function validateListChange(value: unknown, issues: string[], ctx: string): boolean {
  if (!isPlainObject(value)) {
    issues.push(`${ctx}: ListChange must be an object`);
    return false;
  }
  if (!Array.isArray(value.n) || value.n.length !== 2 || !isNonNegativeInt(value.n[0]) || !isNonNegativeInt(value.n[1])) {
    issues.push(`${ctx}: ListChange.n must be a [beforeLen, afterLen] pair of non-negative integers`);
    return false;
  }
  if (!Array.isArray(value.h) || value.h.length === 0) {
    issues.push(`${ctx}: ListChange.h must be a non-empty array of hunks`);
    return false;
  }
  for (let i = 0; i < value.h.length; i++) {
    const hunk = value.h[i];
    if (
      !Array.isArray(hunk) ||
      hunk.length !== 3 ||
      !isNonNegativeInt(hunk[0]) ||
      !Array.isArray(hunk[1]) ||
      !Array.isArray(hunk[2])
    ) {
      issues.push(`${ctx}.h[${i}]: Hunk must be [at, before[], after[]]`);
      return false;
    }
  }
  return true;
}

/** Validate Rust `CounterChange([u64; 3], [u64; 3])` (`changeset.rs`). */
function validateCounterChange(value: unknown, issues: string[], ctx: string): boolean {
  if (!Array.isArray(value) || value.length !== 2) {
    issues.push(`${ctx}: CounterChange must be a 2-tuple of [station, closure, section] arrays`);
    return false;
  }
  for (const side of value) {
    if (!Array.isArray(side) || side.length !== 3 || !side.every(isNonNegativeInt)) {
      issues.push(`${ctx}: each CounterChange side must be 3 non-negative integers`);
      return false;
    }
  }
  return true;
}

/** Validate Rust `StationRow` (`stations.rs`): `[id, name]` or `[id, name, { comment?, external?, archived? }]`. */
function validateStationRows(value: unknown, issues: string[], ctx: string): boolean {
  if (!Array.isArray(value)) {
    issues.push(`${ctx}: station list must be an array of StationRow tuples`);
    return false;
  }
  if (value.length === 0) return false;
  let valid = true;
  for (let i = 0; i < value.length; i++) {
    const row = value[i];
    if (
      !Array.isArray(row) ||
      (row.length !== 2 && row.length !== 3) ||
      !isNonNegativeInt(row[0]) ||
      typeof row[1] !== 'string' ||
      (row.length === 3 && !isPlainObject(row[2]))
    ) {
      issues.push(`${ctx}[${i}]: StationRow must be [id, name] or [id, name, extras]`);
      valid = false;
    }
  }
  return valid;
}

/** Validate Rust `FieldCol<T>` (`stations.rs`): `[idRuns, before[], after[]]`. */
function validateFieldCol(value: unknown, issues: string[], ctx: string): boolean {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !Array.isArray(value[0]) ||
    !Array.isArray(value[1]) ||
    !Array.isArray(value[2]) ||
    value[1].length === 0 ||
    value[1].length !== value[2].length
  ) {
    issues.push(`${ctx}: FieldCol must be [idRuns[], before[], after[]] with non-empty matching lengths`);
    return false;
  }
  let count = 0;
  for (let i = 0; i < value[0].length; i++) {
    const run = value[0][i];
    if (
      !Array.isArray(run) ||
      run.length !== 2 ||
      !isNonNegativeInt(run[0]) ||
      typeof run[1] !== 'number' ||
      !Number.isInteger(run[1]) ||
      run[1] < 1
    ) {
      issues.push(`${ctx}[0][${i}]: IdRun must be [start, len] with len >= 1`);
      return false;
    }
    count += run[1];
  }
  if (count !== value[1].length) {
    issues.push(`${ctx}: IdRuns count ${count} does not match value length ${value[1].length}`);
    return false;
  }
  return true;
}

/** Validate a `[before, after]` tuple pair. */
function validatePair(value: unknown, issues: string[], ctx: string): boolean {
  if (!Array.isArray(value) || value.length !== 2) {
    issues.push(`${ctx}: expected a [before, after] pair`);
    return false;
  }
  return true;
}

function inspectShotSide(side: unknown, add: (shape: HistoryShape) => void, issues: string[], ctx: string): void {
  if (!isPlainObject(side)) {
    issues.push(`${ctx}: ShotSide is not an object`);
    return;
  }
  if (!isNonNegativeInt(side.n)) {
    issues.push(`${ctx}: ShotSide.n must be a non-negative integer`);
  }
  if (!isNonNegativeInt(side.h)) {
    issues.push(`${ctx}: ShotSide.h (line hash) must be a non-negative integer`);
  }
  if (!Array.isArray(side.s)) {
    issues.push(`${ctx}: ShotSide.s must be an array of segments`);
    return;
  }
  for (let i = 0; i < side.s.length; i++) {
    const seg = side.s[i];
    if (Array.isArray(seg)) {
      // CopyRun: [line, at, n, mode, anchor, edits?]
      if (seg.length !== 5 && seg.length !== 6) {
        issues.push(`${ctx}.s[${i}]: CopyRun must have 5 or 6 elements, got ${seg.length}`);
        continue;
      }
      const mode = seg[3];
      if (mode === 0) {
        add('ops:shots.copy-forward');
      } else if (mode === 1 || mode === 2 || mode === 3) {
        add('ops:shots.copy-reversed');
      } else {
        issues.push(`${ctx}.s[${i}]: unknown CopyRun mode ${String(mode)}`);
      }
      if (seg.length === 6 && isPlainObject(seg[5]) && Object.keys(seg[5]).length > 0) {
        add('ops:shots.copy-edits');
      }
    } else if (isPlainObject(seg)) {
      // Rows: { u: [...], f?: {...} }
      if (!Array.isArray(seg.u)) {
        issues.push(`${ctx}.s[${i}]: literal Rows segment missing uuids array "u"`);
      } else if (seg.u.length > 0) {
        add('ops:shots.rows');
      }
    } else {
      issues.push(`${ctx}.s[${i}]: segment is neither a CopyRun array nor a Rows object`);
    }
  }
}

function inspectEntry(
  raw: unknown,
  stack: 'undo' | 'redo',
  index: number,
  issues: string[],
): PersistedEntrySummary {
  const ctx = `history.${stack}[${index}]`;
  const shapes = new Set<HistoryShape>();
  const add = (shape: HistoryShape): void => {
    shapes.add(shape);
  };

  if (!isPlainObject(raw)) {
    issues.push(`${ctx}: entry is not a JSON object`);
    return { stack, index, version: -1, kind: '', label: '', shapes: [] };
  }

  const version = typeof raw.v === 'number' ? raw.v : -1;
  if (
    !Number.isInteger(version) ||
    version < OLDEST_HISTORY_FORMAT_VERSION ||
    version > CURRENT_HISTORY_FORMAT_VERSION
  ) {
    issues.push(
      `${ctx}: unsupported history entry version ${String(raw.v)} ` +
        `(expected ${OLDEST_HISTORY_FORMAT_VERSION}..=${CURRENT_HISTORY_FORMAT_VERSION})`,
    );
  }

  if (typeof raw.t !== 'string' || !RFC3339_RE.test(raw.t) || Number.isNaN(Date.parse(raw.t))) {
    issues.push(`${ctx}: invalid RFC 3339 timestamp ${JSON.stringify(raw.t)}`);
  }

  const kind = typeof raw.k === 'string' ? raw.k : '';
  if (!kind) issues.push(`${ctx}: missing or empty command kind "k"`);

  const label = typeof raw.label === 'string' ? raw.label : '';
  if (!label) issues.push(`${ctx}: missing or empty label`);

  if (raw.label_parts !== undefined) {
    if (!Array.isArray(raw.label_parts) || raw.label_parts.length === 0) {
      issues.push(`${ctx}: label_parts present but not a non-empty array`);
    } else {
      if (version < 3) {
        issues.push(`${ctx}: label_parts present on version ${version} entry (expected v3)`);
      }
      add('entry:v3-label-parts');
    }
  }

  if (isPlainObject(raw.refs)) {
    const anyRef =
      hasNonEmptyArray(raw.refs.lines) ||
      hasNonEmptyArray(raw.refs.stations) ||
      hasNonEmptyArray(raw.refs.shots) ||
      hasNonEmptyArray(raw.refs.closures) ||
      hasNonEmptyArray(raw.refs.sections);
    if (anyRef) add('entry:refs');
  }

  if (isPlainObject(raw.preview) && hasNonEmptyArray(raw.preview.rows)) {
    add('entry:recorded-preview');
  }

  if (!isPlainObject(raw.ops)) {
    issues.push(`${ctx}: missing Changeset object "ops"`);
    return { stack, index, version, kind, label, shapes: [...shapes] };
  }

  const ops = raw.ops;
  if (Object.keys(ops).length === 0) {
    issues.push(`${ctx}: ops (Changeset) is empty`);
  }

  // ProjectChanges
  if (ops.project !== undefined) {
    if (!isPlainObject(ops.project)) {
      issues.push(`${ctx}.ops.project: must be an object`);
    } else {
      if (ops.project.name !== undefined && validatePair(ops.project.name, issues, `${ctx}.ops.project.name`)) {
        add('ops:project.name');
      }
      if (
        ops.project.settings !== undefined &&
        validatePair(ops.project.settings, issues, `${ctx}.ops.project.settings`)
      ) {
        add('ops:project.settings');
      }
    }
  }

  // StationChanges
  if (ops.stations !== undefined) {
    if (!isPlainObject(ops.stations)) {
      issues.push(`${ctx}.ops.stations: must be an object`);
    } else {
      if (ops.stations.add !== undefined && validateStationRows(ops.stations.add, issues, `${ctx}.ops.stations.add`)) {
        add('ops:stations.add');
      }
      if (ops.stations.del !== undefined && validateStationRows(ops.stations.del, issues, `${ctx}.ops.stations.del`)) {
        add('ops:stations.del');
      }
      if (ops.stations.name !== undefined && validateFieldCol(ops.stations.name, issues, `${ctx}.ops.stations.name`)) {
        add('ops:stations.name');
      }
      if (
        ops.stations.comment !== undefined &&
        validateFieldCol(ops.stations.comment, issues, `${ctx}.ops.stations.comment`)
      ) {
        add('ops:stations.comment');
      }
      if (
        ops.stations.archived !== undefined &&
        validateFieldCol(ops.stations.archived, issues, `${ctx}.ops.stations.archived`)
      ) {
        add('ops:stations.archived');
      }
    }
  }

  // Line order & line changes
  if (ops.order !== undefined && validateListChange(ops.order, issues, `${ctx}.ops.order`)) {
    add('ops:order');
  }

  if (ops.lines !== undefined) {
    if (!Array.isArray(ops.lines)) {
      issues.push(`${ctx}.ops.lines: must be an array`);
    } else {
      for (let i = 0; i < ops.lines.length; i++) {
        const lc = ops.lines[i];
        const lctx = `${ctx}.ops.lines[${i}]`;
        if (!isPlainObject(lc)) {
          issues.push(`${lctx}: LineChange is not an object`);
          continue;
        }
        if (!isNonNegativeInt(lc.id)) {
          issues.push(`${lctx}.id: must be a non-negative integer`);
        }
        if (lc.meta !== undefined) {
          if (!isPlainObject(lc.meta)) {
            issues.push(`${lctx}.meta: must be an object`);
          } else {
            let validMetaCount = 0;
            for (const [field, pair] of Object.entries(lc.meta)) {
              if (!validatePair(pair, issues, `${lctx}.meta.${field}`)) continue;
              validMetaCount += 1;
              if (field === 'hand') add('ops:lines.meta.hand');
              if (field === 'sec') add('ops:lines.meta.sec');
            }
            if (validMetaCount > 0) add('ops:lines.meta');
          }
        }
        if (lc.before !== undefined) {
          inspectShotSide(lc.before, add, issues, `${lctx}.before`);
          if (isPlainObject(lc.before) && isPlainObject(lc.before.line)) {
            add('ops:lines.delete');
          }
        }
        if (lc.after !== undefined) {
          inspectShotSide(lc.after, add, issues, `${lctx}.after`);
          if (isPlainObject(lc.after) && isPlainObject(lc.after.line)) {
            add('ops:lines.create');
          }
        }
      }
    }
  }

  // List & table fields
  if (ops.datums !== undefined && validateListChange(ops.datums, issues, `${ctx}.ops.datums`)) {
    add('ops:datums');
  }
  if (ops.placements !== undefined && validateListChange(ops.placements, issues, `${ctx}.ops.placements`)) {
    add('ops:placements');
  }
  if (ops.closures !== undefined && validateListChange(ops.closures, issues, `${ctx}.ops.closures`)) {
    add('ops:closures');
  }
  if (ops.sections !== undefined && validateListChange(ops.sections, issues, `${ctx}.ops.sections`)) {
    add('ops:sections');
  }
  if (ops.counters !== undefined && validateCounterChange(ops.counters, issues, `${ctx}.ops.counters`)) {
    add('ops:counters');
  }
  if (ops.credits !== undefined) {
    if (!Array.isArray(ops.credits)) {
      issues.push(`${ctx}.ops.credits: must be an array`);
    } else if (ops.credits.length > 0) {
      add('ops:credits');
    }
  }

  return { stack, index, version, kind, label, shapes: [...shapes] };
}

/**
 * Inspect an already-parsed `.stalx` v2 JSON payload (pure helper for unit tests
 * and for `inspectPersistedHistoryFile`).
 */
export function inspectPersistedHistoryPayload(payload: unknown): PersistedHistoryReport {
  const issues: string[] = [];
  const entries: PersistedEntrySummary[] = [];
  const shapeCounts = new Map<HistoryShape, number>();

  if (!isPlainObject(payload)) {
    return {
      undoCount: 0,
      redoCount: 0,
      undoKinds: [],
      redoKinds: [],
      entries,
      shapeCounts,
      issues: ['root payload is not a JSON object'],
    };
  }
  if (payload.format !== 'stalx' || payload.version !== 2) {
    issues.push(
      `unexpected project format/version: format=${JSON.stringify(payload.format)} version=${JSON.stringify(payload.version)}`,
    );
  }

  const history = payload.history;
  let undoRaw: unknown[] = [];
  let redoRaw: unknown[] = [];
  if (history !== undefined) {
    if (!isPlainObject(history)) {
      issues.push('history member is present but not a JSON object');
    } else {
      if (history.undo !== undefined) {
        if (Array.isArray(history.undo)) undoRaw = history.undo;
        else issues.push('history.undo is present but not an array');
      }
      if (history.redo !== undefined) {
        if (Array.isArray(history.redo)) redoRaw = history.redo;
        else issues.push('history.redo is present but not an array');
      }
    }
  }

  const undoKinds: string[] = [];
  const redoKinds: string[] = [];

  for (let i = 0; i < undoRaw.length; i++) {
    const summary = inspectEntry(undoRaw[i], 'undo', i, issues);
    entries.push(summary);
    undoKinds.push(summary.kind);
    for (const shape of summary.shapes) {
      shapeCounts.set(shape, (shapeCounts.get(shape) ?? 0) + 1);
    }
  }
  for (let i = 0; i < redoRaw.length; i++) {
    const summary = inspectEntry(redoRaw[i], 'redo', i, issues);
    entries.push(summary);
    redoKinds.push(summary.kind);
    for (const shape of summary.shapes) {
      shapeCounts.set(shape, (shapeCounts.get(shape) ?? 0) + 1);
    }
  }

  return {
    undoCount: undoRaw.length,
    redoCount: redoRaw.length,
    undoKinds,
    redoKinds,
    entries,
    shapeCounts,
    issues,
  };
}

/** Read a saved `.stalx` v2 file on disk and inspect its persisted `history`. */
export function inspectPersistedHistoryFile(
  stalxPath: string,
  maxBytes = MAX_V2_FILE_BYTES,
): PersistedHistoryReport {
  const stat = fs.statSync(stalxPath);
  if (stat.size > maxBytes) {
    throw new Error(
      `refusing to read oversized .stalx v2 file (${stat.size} bytes > cap ${maxBytes}): ${stalxPath}`,
    );
  }
  const format = sniffStalx(stalxPath);
  if (format !== 'v2') {
    throw new Error(`expected a .stalx v2 file for history inspection, got ${format}: ${stalxPath}`);
  }
  const text = fs.readFileSync(stalxPath, 'utf8');
  return inspectPersistedHistoryPayload(JSON.parse(text));
}
