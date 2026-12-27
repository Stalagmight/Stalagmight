/**
 * White-box inspector for the persisted `history` section of a `.stalx` v2 file.
 *
 * Mirrors the live Rust wire format in:
 *  - `src-tauri/crates/models/src/survey/changeset/entry.rs` (`HistoryEntry` / `WireOut`)
 *  - `src-tauri/crates/models/src/survey/changeset.rs` (`Changeset`)
 *  - `src-tauri/crates/models/src/survey/changeset/{stations,lines,shots,lists}.rs`
 *
 * Used by `undo-persistence-fuzz` to verify that the saved file on disk really
 * carries every live `HistoryEntry` / `Changeset` wire shape the coverage plan
 * promises, rather than relying solely on a hand-transcribed `commandType` map.
 */
import * as fs from 'fs';
import { sniffStalx } from './fixtures';

/** Supported `HistoryEntry.v` format versions (`entry.rs`: OLDEST..=CURRENT). */
export const OLDEST_HISTORY_FORMAT_VERSION = 2;
export const CURRENT_HISTORY_FORMAT_VERSION = 3;

/**
 * Every distinct persisted `HistoryEntry` and `Changeset` wire shape that the
 * station-graph undo engine writes into `.stalx` v2 `history.{undo,redo}`.
 */
export type HistoryShape =
  // HistoryEntry envelope (`entry.rs`)
  | 'entry:v3-label-parts'
  | 'entry:refs'
  | 'entry:recorded-preview'
  // ProjectChanges (`changeset.rs`)
  | 'ops:project.name'
  | 'ops:project.settings'
  // StationChanges (`stations.rs`)
  | 'ops:stations.add'
  | 'ops:stations.del'
  | 'ops:stations.name'
  | 'ops:stations.comment'
  | 'ops:stations.archived'
  // Line & shot changes (`changeset.rs`, `lines.rs`, `shots.rs`)
  | 'ops:order'
  | 'ops:lines.create'
  | 'ops:lines.delete'
  | 'ops:lines.meta'
  | 'ops:lines.meta.hand'
  | 'ops:lines.meta.sec'
  | 'ops:shots.rows'
  | 'ops:shots.copy-forward'
  | 'ops:shots.copy-edits'
  | 'ops:shots.copy-reversed'
  // List & table changes (`changeset.rs`)
  | 'ops:datums'
  | 'ops:placements'
  | 'ops:closures'
  | 'ops:sections'
  | 'ops:counters'
  | 'ops:credits';

/**
 * Persisted `Changeset` fields intentionally outside `undo-persistence-fuzz`'s
 * in-session coverage plan, with why each is owned elsewhere.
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

function hasNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function inspectShotSide(side: unknown, add: (shape: HistoryShape) => void, issues: string[], ctx: string): void {
  if (!isPlainObject(side)) {
    issues.push(`${ctx}: ShotSide is not an object`);
    return;
  }
  if (typeof side.n !== 'number' || !Number.isInteger(side.n) || side.n < 0) {
    issues.push(`${ctx}: ShotSide.n must be a non-negative integer`);
  }
  if (typeof side.h !== 'number' && typeof side.h !== 'bigint') {
    issues.push(`${ctx}: ShotSide.h (line hash) is missing`);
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

  if (typeof raw.t !== 'string' || Number.isNaN(Date.parse(raw.t))) {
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
  if (isPlainObject(ops.project)) {
    if (ops.project.name !== undefined) add('ops:project.name');
    if (ops.project.settings !== undefined) add('ops:project.settings');
  }

  // StationChanges
  if (isPlainObject(ops.stations)) {
    if (hasNonEmptyArray(ops.stations.add)) add('ops:stations.add');
    if (hasNonEmptyArray(ops.stations.del)) add('ops:stations.del');
    if (ops.stations.name !== undefined) add('ops:stations.name');
    if (ops.stations.comment !== undefined) add('ops:stations.comment');
    if (ops.stations.archived !== undefined) add('ops:stations.archived');
  }

  // Line order & line changes
  if (ops.order !== undefined) add('ops:order');

  if (Array.isArray(ops.lines)) {
    for (let i = 0; i < ops.lines.length; i++) {
      const lc = ops.lines[i];
      const lctx = `${ctx}.ops.lines[${i}]`;
      if (!isPlainObject(lc)) {
        issues.push(`${lctx}: LineChange is not an object`);
        continue;
      }
      if (isPlainObject(lc.meta) && Object.keys(lc.meta).length > 0) {
        add('ops:lines.meta');
        if (lc.meta.hand !== undefined) add('ops:lines.meta.hand');
        if (lc.meta.sec !== undefined) add('ops:lines.meta.sec');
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

  // List & table fields
  if (ops.datums !== undefined) add('ops:datums');
  if (ops.placements !== undefined) add('ops:placements');
  if (ops.closures !== undefined) add('ops:closures');
  if (ops.sections !== undefined) add('ops:sections');
  if (ops.counters !== undefined) add('ops:counters');
  if (hasNonEmptyArray(ops.credits)) add('ops:credits');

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
  const undoRaw = isPlainObject(history) && Array.isArray(history.undo) ? history.undo : [];
  const redoRaw = isPlainObject(history) && Array.isArray(history.redo) ? history.redo : [];

  if (history !== undefined && !isPlainObject(history)) {
    issues.push('history member is present but not a JSON object');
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
export function inspectPersistedHistoryFile(stalxPath: string): PersistedHistoryReport {
  const format = sniffStalx(stalxPath);
  if (format !== 'v2') {
    throw new Error(`expected a .stalx v2 file for history inspection, got ${format}: ${stalxPath}`);
  }
  const text = fs.readFileSync(stalxPath, 'utf8');
  return inspectPersistedHistoryPayload(JSON.parse(text));
}
