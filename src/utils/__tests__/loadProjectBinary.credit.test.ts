/**
 * Binary envelope v10: per-shot survey credit rides as one project-wide people
 * table, project credits as indices into it, and one u32 index
 * per shot (empty when no shot is credited). Drives the real `buildResult`.
 */
import { describe, it, expect } from 'vitest';

import { buildResult, type BinaryEnvelope } from '../loadProjectBinary';
import { lazyShotCredits, linePeople } from '../projectPeople';
import { shotMaterialization } from '../../types/survey-data';

const SHOT_FLOAT_FIELDS = 12;
const SHOT_UINT_FIELDS = 3;
const NONE = 0xffffffff;

function envelope(creditIdx: number[] | null): BinaryEnvelope {
  const n = 3;
  const shotsF32 = new Float32Array(n * SHOT_FLOAT_FIELDS);
  const shotsU32 = new Uint32Array(n * SHOT_UINT_FIELDS);
  for (let i = 0; i < n; i++) {
    shotsF32[i * SHOT_FLOAT_FIELDS + 2] = 1; // length
    shotsU32[i * SHOT_UINT_FIELDS] = 1;
    shotsU32[i * SHOT_UINT_FIELDS + 1] = 100_000 + i;
    shotsU32[i * SHOT_UINT_FIELDS + 2] = NONE;
  }
  const u8 = (a: Float32Array | Uint32Array): Uint8Array => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  return {
    version: 10,
    loading_id: 1,
    is_remote: false,
    project_header: {
      name: 'credit',
      location: null,
      created_at: '2026-01-01T00:00:00Z',
      modified_at: '2026-01-01T00:00:00Z',
      file_path: null,
      next_line_id: 2,
      next_closure_id: 1,
      lines: [
        {
          id: 1,
          name: 'S',
          color: '#ff0000',
          direction: 'in',
          quality: 1.0,
          shot_offset: 0,
          shot_count: n,
          next_shot_id: 100_000 + n,
        },
      ] as unknown as BinaryEnvelope['project_header']['lines'],
      station_merges: [],
      zero_datums: [],
      loop_closures: [],
      station_offsets: [],
      station_comments_map: [],
      imported_file_hashes: [],
      imported_line_hashes: [],
      validation: {} as BinaryEnvelope['project_header']['validation'],
      surface_elevation: null,
      credits: [
        { surveyors: [0, 1], explorers: [2], date: '2024-02-03' },
        // An index past the people table is dropped, not a crash.
        { surveyors: [1, 9], explorers: [], date: null },
      ],
      credit_people: [{ name: 'Ann' }, { name: 'Bo', email: 'bo@example.org' }, { name: 'Ex' }],
    },
    shot_count: n,
    shots_floats: u8(shotsF32),
    shots_uints: u8(shotsU32),
    shots_flags: new Uint8Array(n),
    shot_comments: [],
    shots_credit: creditIdx === null ? new Uint8Array(0) : u8(Uint32Array.from(creditIdx)),
    station_count: 0,
    stations_floats: new Uint8Array(0),
    stations_uints: new Uint8Array(0),
    stations_flags: new Uint8Array(0),
    station_gps: [],
    station_merged_with: [],
    station_closures_with: [],
    station_comments: [],
    station_names: [],
    stations_ids: new Uint8Array(0 * 4),
    stats: {} as BinaryEnvelope['stats'],
    warnings: [],
    display_settings: {} as BinaryEnvelope['display_settings'],
    frozen_shots: [],
  };
}

describe('loadProjectBinary decodes per-shot credit (v10)', () => {
  it('rebuilds each shot credit from the people table, absent for none', () => {
    const { project } = buildResult(envelope([0, NONE, 1]), 0);
    const shots = project.lines[0]!.shots;
    expect(shots[0]!.credit).toEqual({
      surveyors: [{ name: 'Ann' }, { name: 'Bo', email: 'bo@example.org' }],
      explorers: [{ name: 'Ex' }],
      date: '2024-02-03',
    });
    expect('credit' in shots[1]!).toBe(false);
    expect(shots[2]!.credit).toEqual({ surveyors: [{ name: 'Bo', email: 'bo@example.org' }], explorers: [], date: null });
  });

  it('reads each credit by line position before expanding the shot array', () => {
    const before = shotMaterialization.count;
    const { project } = buildResult(envelope([0, NONE, 1]), 0);
    const line = project.lines[0]!;
    const read = lazyShotCredits(line)!;
    expect(read(0)?.date).toBe('2024-02-03');
    expect(read(1)).toBeUndefined();
    expect(read(2)?.surveyors[0]?.name).toBe('Bo');
    expect(shotMaterialization.count).toBe(before);
    expect(line.shots[0]!.credit).toBe(read(0));
    expect(lazyShotCredits(line)).toBeUndefined();
  });

  it('shares teams across lines while keeping lazy summaries local and in shot order', () => {
    const env = envelope([1, 1, 0]);
    const first = env.project_header.lines[0]!;
    first.shot_count = 1;
    env.project_header.lines.push({ ...first, id: 2, shot_offset: 1, shot_count: 2 });
    const before = shotMaterialization.count;
    const { project } = buildResult(env, 0);
    const [a, b] = project.lines;
    expect(linePeople(a!).map(p => p.name)).toEqual(['Bo']);
    expect(linePeople(b!).map(p => p.name)).toEqual(['Bo', 'Ann', 'Ex']);
    expect(lazyShotCredits(a!)!(0)).toBe(lazyShotCredits(b!)!(0));
    expect(shotMaterialization.count).toBe(before);
  });

  it('shares one credit object per distinct credit', () => {
    const { project } = buildResult(envelope([0, 0, 0]), 0);
    const shots = project.lines[0]!.shots;
    expect(shots[0]!.credit).toBe(shots[2]!.credit);
  });

  it('reads an empty buffer as an uncredited project, without materializing shots', () => {
    const before = shotMaterialization.count;
    const { project } = buildResult(envelope(null), 0);
    expect(shotMaterialization.count).toBe(before);
    expect(project.lines[0]!.shots.every((s) => s.credit === undefined)).toBe(true);
  });

  it('refuses a credit buffer of the wrong length', () => {
    expect(() => buildResult(envelope([0, 0]), 0)).toThrow(/shots_credit length mismatch/);
  });
});
