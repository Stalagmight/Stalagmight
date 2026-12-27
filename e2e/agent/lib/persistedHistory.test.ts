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
  inspectPersistedHistoryFile,
  inspectPersistedHistoryPayload,
  type HistoryShape,
} from './persistedHistory';
import {
  CATEGORY_BY_COMMAND_TYPE,
  COVERAGE_STEPS,
  GUARANTEED_CATEGORIES,
  GUARANTEED_HISTORY_SHAPES,
  PLANNED_CATEGORIES,
  PLANNED_HISTORY_SHAPES,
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
          before: { n: 2, h: 111, s: [[1, 0, 2, 0, null, { len: [[0, 1.5]] }]] },
          after: { n: 2, h: 222, s: [[1, 0, 2, 0, null, { len: [[0, 2.5]] }]] },
        },
      ],
    },
    ...overrides,
  };
}

describe('inspectPersistedHistoryPayload', () => {
  it('detects every live HistoryEntry and Changeset shape across undo and redo', () => {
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
              order: { at: 0, del: [], ins: [10] },
              counters: [[10, 1, 1, 1], [11, 1, 1, 5]],
              credits: [{ surveyors: [{ name: 'Diver' }], explorers: [], date: '2026-01-01' }],
              stations: {
                add: [{ id: 1, name: '0' }],
                del: [{ id: 2, name: '1' }],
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
                      [10, 0, 1, 0, null, { len: [[0, 3.0]] }],
                      [10, 1, 1, 2, null],
                      { u: ['shot-new'], f: {} },
                    ],
                  },
                },
              ],
              datums: { at: 0, del: [], ins: [{ station: 1 }] },
              placements: { at: 0, del: [], ins: [{ line: 10 }] },
              closures: { at: 0, del: [], ins: [{ id: 1 }] },
              sections: { at: 0, del: [], ins: [{ id: 1, name: 'Sec' }] },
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

    const expectedShapes: HistoryShape[] = [
      'entry:v3-label-parts',
      'entry:refs',
      'entry:recorded-preview',
      'ops:project.name',
      'ops:project.settings',
      'ops:stations.add',
      'ops:stations.del',
      'ops:stations.name',
      'ops:stations.comment',
      'ops:stations.archived',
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
      'ops:datums',
      'ops:placements',
      'ops:closures',
      'ops:sections',
      'ops:counters',
      'ops:credits',
    ];
    for (const shape of expectedShapes) {
      expect(report.shapeCounts.get(shape) ?? 0, `expected shape ${shape}`).toBeGreaterThan(0);
    }
  });

  it('reports structural wire-format violations', () => {
    const report = inspectPersistedHistoryPayload({
      format: 'stalx',
      version: 2,
      history: {
        undo: [
          makeEntry({ v: 1 }),
          makeEntry({ v: 2, label_parts: [{ kind: 'text', text: 'bad on v2' }] }),
          makeEntry({ ops: {} }),
          makeEntry({
            ops: {
              lines: [{ id: 1, after: { n: 1, h: 1, s: [[1, 0, 1, 99, null]] } }],
            },
          }),
        ],
      },
      end: true,
    });

    expect(report.issues.length).toBeGreaterThanOrEqual(4);
    expect(report.issues.some((m) => m.includes('unsupported history entry version 1'))).toBe(true);
    expect(report.issues.some((m) => m.includes('label_parts present on version 2'))).toBe(true);
    expect(report.issues.some((m) => m.includes('ops (Changeset) is empty'))).toBe(true);
    expect(report.issues.some((m) => m.includes('unknown CopyRun mode 99'))).toBe(true);
  });

  it('reads a real .stalx v2 file from disk', () => {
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
    const missing = undoableRustKinds.filter((k) => !(k in CATEGORY_BY_COMMAND_TYPE));
    expect(missing).toEqual([]);

    const rustKindSet = new Set(undoableRustKinds);
    const stale = Object.keys(CATEGORY_BY_COMMAND_TYPE).filter((k) => !rustKindSet.has(k));
    expect(stale).toEqual([]);
  });

  it('plans every non-import CommandCategory and every live HistoryShape in COVERAGE_STEPS', () => {
    expect(COVERAGE_STEPS.length).toBeGreaterThanOrEqual(25);
    expect(PLANNED_CATEGORIES).toContain('cave_section');
    expect(PLANNED_CATEGORIES).toContain('project_settings');
    expect(GUARANTEED_CATEGORIES).toContain('cave_section');
    expect(GUARANTEED_CATEGORIES).toContain('project_settings');
    expect(PLANNED_HISTORY_SHAPES).toContain('ops:closures');
    expect(GUARANTEED_HISTORY_SHAPES).toContain('ops:sections');
    expect(GUARANTEED_HISTORY_SHAPES).toContain('ops:lines.delete');
    expect(GUARANTEED_HISTORY_SHAPES).toContain('ops:stations.name');
    expect(GUARANTEED_HISTORY_SHAPES).toContain('ops:project.name');
    expect(GUARANTEED_HISTORY_SHAPES).toContain('ops:project.settings');
    expect(GUARANTEED_HISTORY_SHAPES).toContain('ops:credits');
  });
});
