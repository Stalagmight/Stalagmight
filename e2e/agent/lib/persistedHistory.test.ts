/**
 * Unit tests for the `.stalx` v2 persisted-history inspector and its contract
 * against the live Rust `command_kind` table (`history_item.rs`).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

import {
  ALL_HISTORY_SHAPES,
  inspectPersistedHistoryFile,
  inspectPersistedHistoryPayload,
} from './persistedHistory';
import {
  CATEGORY_BY_COMMAND_TYPE,
  COVERAGE_STEPS,
  GUARANTEED_CATEGORIES,
  GUARANTEED_HISTORY_SHAPES,
  PLANNED_CATEGORIES,
  PLANNED_HISTORY_SHAPES,
  categoryOfCommandType,
} from '../scenarios/undoPersistenceCoverage';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Non-undoable lifecycle commands + retired integrity repair that never sit on the undo stack. */
const NON_UNDOABLE_COMMAND_KINDS = new Set([
  'create_project',
  'open_project',
  'save_project',
  'close_project',
  'repair_integrity',
]);

function makeEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 3,
    t: '2026-12-27T06:00:00.000000000Z',
    k: 'update_shot',
    label: 'Update shot Main: 1 -> 2',
    label_parts: [{ kind: 'text', text: 'Update shot Main: 1 -> 2' }],
    refs: { lines: [1], shots: ['uuid-1'] },
    ops: {
      lines: [
        {
          id: 1,
          before: { n: 2, h: 111, s: [[1, 0, 2, 0, null, { len: [[0, [1.5]]] }]] },
          after: { n: 2, h: 222, s: [[1, 0, 2, 0, null, { len: [[0, [2.5]]] }]] },
        },
      ],
    },
    ...overrides,
  };
}

describe('inspectPersistedHistoryPayload', () => {
  it('detects every live HistoryEntry and Changeset shape using exact Rust wire JSON', () => {
    const payload = {
      format: 'stalx',
      version: 2,
      history: {
        undo: [
          makeEntry({
            k: 'create_line',
            refs: { lines: [10], sections: [1] },
            preview: { rows: [['Line', '', 'Main']] },
            ops: {
              // ListChange<LineId>: { n: [beforeLen, afterLen], h: [[at, before[], after[]]] }
              order: { n: [0, 1], h: [[0, [], [10]]] },
              // CounterChange: [[next_station, next_closure, next_section], [...]]
              counters: [[10, 1, 1], [15, 1, 2]],
              credits: [{ surveyors: [{ name: 'Diver' }], explorers: [], date: '2026-01-01' }],
              stations: {
                // StationRow: [id, name] or [id, name, { comment?, external?, archived? }]
                add: [[1, '0'], [3, '2', { comment: 'Tie-off' }]],
                del: [[2, '1']],
                // FieldCol<T>: [idRuns, before[], after[]]
                name: [[[1, 1]], ['0'], ['P1']],
                comment: [[[1, 1]], [null], ['Entrance']],
                archived: [[[1, 1]], [[]], [[{ id: 2, name: '1', lines: [10] }]]],
              },
              lines: [
                {
                  id: 10,
                  meta: {
                    name: ['A', 'B'],
                    hand: [[], [[1, [0.1, 0.2, 0.3]]]],
                    sec: [null, 1],
                  },
                  before: {
                    n: 1,
                    h: 100,
                    line: { name: 'Old', color: '#fff', dir: 'in', q: 1, start: 1 },
                    s: [{ u: ['shot-del'], f: {} }],
                  },
                  after: {
                    n: 2,
                    h: 200,
                    line: { name: 'New', color: '#fff', dir: 'in', q: 1, start: 1 },
                    s: [
                      [10, 0, 1, 0, null, { len: [[0, [3.0]]] }],
                      [10, 1, 1, 2, null],
                      { u: ['shot-new'], f: {} },
                    ],
                  },
                },
              ],
              datums: { n: [0, 1], h: [[0, [], [{ station: 1 }]]] },
              placements: { n: [0, 1], h: [[0, [], [{ line: 10 }]]] },
              closures: { n: [0, 1], h: [[0, [], [{ id: 1 }]]] },
              sections: { n: [0, 1], h: [[0, [], [{ id: 1, name: 'Sec' }]]] },
              project: {
                name: ['Old Project', 'New Project'],
                settings: [{ surface_elevation: null }, { surface_elevation: 12.5 }],
              },
            },
          }),
        ],
        redo: [
          makeEntry({
            v: 2,
            k: 'set_surface_elevation',
            label: 'Set entrance elevation',
            label_parts: undefined,
            refs: undefined,
            ops: {
              project: { settings: [{ surface_elevation: null }, { surface_elevation: 10 }] },
            },
          }),
        ],
      },
      end: true,
    };

    const report = inspectPersistedHistoryPayload(payload);
    expect(report.issues).toEqual([]);
    expect(report.undoCount).toBe(1);
    expect(report.redoCount).toBe(1);
    expect(report.undoKinds).toEqual(['create_line']);
    expect(report.redoKinds).toEqual(['set_surface_elevation']);

    for (const shape of ALL_HISTORY_SHAPES) {
      expect(report.shapeCounts.get(shape) ?? 0, `expected shape ${shape}`).toBeGreaterThan(0);
    }
  });

  it('rejects malformed wire shapes and hostile payload structures', () => {
    const report = inspectPersistedHistoryPayload({
      format: 'stalx',
      version: 2,
      history: {
        undo: [
          makeEntry({ v: 1 }),
          makeEntry({ v: 2, label_parts: [{ kind: 'text', text: 'bad on v2' }] }),
          makeEntry({ t: '2026' }),
          makeEntry({ ops: {} }),
          makeEntry({
            ops: {
              order: { at: 0, del: [], ins: [1] }, // wrong ListChange shape
              datums: { n: [1, 1], h: [] }, // empty hunk list rejected by Rust ListChange::shape_ok
              counters: [[1, 2, 3, 4], [1, 2, 3, 4]], // wrong CounterChange arity
              stations: {
                add: [{ id: 1, name: '0' }], // wrong StationRow shape
                name: ['not-a-fieldcol'],
                comment: [[['bad']], ['a'], ['b']], // bad IdRun entry
                archived: [[], [], []], // empty FieldCol
              },
              lines: [
                {
                  id: -1,
                  meta: { hand: 'not-a-pair' },
                  after: { n: 1, h: -5, s: [[1, 0, 1, 99, null]] },
                },
              ],
            },
          }),
          makeEntry({ ops: { lines: 'not-an-array' } }),
        ],
        redo: 'not-an-array',
      },
      end: true,
    });

    expect(report.issues.some((m) => m.includes('unsupported history entry version 1'))).toBe(true);
    expect(report.issues.some((m) => m.includes('label_parts present on version 2'))).toBe(true);
    expect(report.issues.some((m) => m.includes('invalid RFC 3339 timestamp'))).toBe(true);
    expect(report.issues.some((m) => m.includes('ops (Changeset) is empty'))).toBe(true);
    expect(report.issues.some((m) => m.includes('ListChange.n'))).toBe(true);
    expect(report.issues.some((m) => m.includes('ListChange.h must be a non-empty array'))).toBe(true);
    expect(report.issues.some((m) => m.includes('CounterChange side must be 3'))).toBe(true);
    expect(report.issues.some((m) => m.includes('StationRow must be'))).toBe(true);
    expect(report.issues.some((m) => m.includes('FieldCol must be'))).toBe(true);
    expect(report.issues.some((m) => m.includes('IdRun must be'))).toBe(true);
    expect(report.issues.some((m) => m.includes('meta.hand: expected a [before, after] pair'))).toBe(true);
    expect(report.issues.some((m) => m.includes('ShotSide.h'))).toBe(true);
    expect(report.issues.some((m) => m.includes('unknown CopyRun mode 99'))).toBe(true);
    expect(report.issues.some((m) => m.includes('ops.lines: must be an array'))).toBe(true);
    expect(report.issues.some((m) => m.includes('history.redo is present but not an array'))).toBe(true);
    // Malformed shapes must not be credited.
    expect(report.shapeCounts.get('ops:order')).toBeUndefined();
    expect(report.shapeCounts.get('ops:datums')).toBeUndefined();
    expect(report.shapeCounts.get('ops:counters')).toBeUndefined();
    expect(report.shapeCounts.get('ops:stations.add')).toBeUndefined();
    expect(report.shapeCounts.get('ops:stations.name')).toBeUndefined();
    expect(report.shapeCounts.get('ops:stations.comment')).toBeUndefined();
    expect(report.shapeCounts.get('ops:stations.archived')).toBeUndefined();
    expect(report.shapeCounts.get('ops:lines.meta')).toBeUndefined();
  });

  it('reads a real .stalx v2 file from disk and enforces the file-size cap', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persisted-history-test-'));
    try {
      const file = path.join(dir, 'sample.stalx');
      fs.writeFileSync(
        file,
        JSON.stringify({
          format: 'stalx',
          version: 2,
          history: { undo: [makeEntry()], redo: [] },
          end: true,
        }),
      );
      const report = inspectPersistedHistoryFile(file);
      expect(report.issues).toEqual([]);
      expect(report.undoCount).toBe(1);
      expect(report.redoCount).toBe(0);
      expect(report.shapeCounts.get('ops:shots.copy-edits')).toBe(1);
      expect(() => inspectPersistedHistoryFile(file, 64)).toThrow(/oversized \.stalx v2 file/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CATEGORY_BY_COMMAND_TYPE contract against Rust command_kind', () => {
  it('covers every undoable command_kind arm in src-tauri/crates/core/src/core/undo/history_item.rs', () => {
    const rustPath = path.join(
      repoRoot,
      'src-tauri',
      'crates',
      'core',
      'src',
      'core',
      'undo',
      'history_item.rs',
    );
    const source = fs.readFileSync(rustPath, 'utf8');
    const fnStart = source.indexOf('pub fn command_kind(');
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = source.indexOf('\n}\n', fnStart);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = source.slice(fnStart, fnEnd);

    const rustKinds = [...body.matchAll(/=>\s*"([a-z0-9_]+)"/g)].map((m) => m[1] ?? '');
    expect(rustKinds.length).toBeGreaterThan(25);

    const undoableRustKinds = rustKinds.filter((k) => !NON_UNDOABLE_COMMAND_KINDS.has(k));
    const missing = undoableRustKinds.filter((k) => categoryOfCommandType(k) === undefined);
    expect(missing).toEqual([]);

    const rustKindSet = new Set(undoableRustKinds);
    const stale = Object.keys(CATEGORY_BY_COMMAND_TYPE).filter((k) => !rustKindSet.has(k));
    expect(stale).toEqual([]);
  });

  it('rejects Object.prototype property names via categoryOfCommandType', () => {
    expect(categoryOfCommandType('toString')).toBeUndefined();
    expect(categoryOfCommandType('constructor')).toBeUndefined();
    expect(categoryOfCommandType('__proto__')).toBeUndefined();
    expect(categoryOfCommandType('hasOwnProperty')).toBeUndefined();
    expect(categoryOfCommandType('update_shot')).toBe('shot_edit');
  });

  it('plans every non-import CommandCategory and every in-scope HistoryShape in COVERAGE_STEPS', () => {
    expect(COVERAGE_STEPS.length).toBeGreaterThanOrEqual(25);

    const expectedCategories = [...new Set(Object.values(CATEGORY_BY_COMMAND_TYPE))]
      .filter((cat) => cat !== 'import_merge')
      .sort();
    expect([...PLANNED_CATEGORIES].sort()).toEqual(expectedCategories);
    expect([...GUARANTEED_CATEGORIES].sort()).toEqual(
      expectedCategories.filter((cat) => cat !== 'loop_closure'),
    );

    const expectedShapes = ALL_HISTORY_SHAPES.filter((shape) => shape !== 'ops:lines.meta.hand').sort();
    expect([...PLANNED_HISTORY_SHAPES].sort()).toEqual(expectedShapes);
    expect([...GUARANTEED_HISTORY_SHAPES].sort()).toEqual(
      expectedShapes.filter((shape) => shape !== 'ops:closures'),
    );
  });
});
