import { encode as msgpackEncode } from '@msgpack/msgpack';
import type { BinaryEnvelope } from '../utils/loadProjectBinary';

export interface MockBinaryStateInput {
  project: {
    name?: string;
    location?: string | null;
    created_at?: string;
    modified_at?: string;
    file_path?: string | null;
    next_line_id?: number;
    next_closure_id?: number | bigint;
    lines?: Array<{
      id: number;
      name?: string | null;
      color?: string;
      direction?: string;
      quality?: number;
      next_shot_id?: number;
      azimuth_reference?: unknown | null;
      cave_section_id?: number | null;
      shots?: Array<{
        id?: number;
        azimuth_in?: number;
        azimuth_out?: number;
        length?: number;
        depth_in?: number;
        depth_out?: number;
        pitch_in?: number | null;
        pitch_out?: number | null;
        left?: number | null;
        right?: number | null;
        up?: number | null;
        down?: number | null;
        temperature?: number | null;
        comment?: string | null;
        kind?: string;
        marker_index?: number | null;
      }>;
    }>;
    station_merges?: unknown[];
    zero_datums?: unknown[];
    loop_closures?: unknown[];
    imported_file_hashes?: string[];
    imported_line_hashes?: string[];
    validation?: Record<string, number>;
    surface_elevation?: number | null;
    default_azimuth_reference?: unknown | null;
    cave_sections?: Array<{ id: number; name: string; color: string }>;
    next_cave_section_id?: number;
  };
  stations?: Array<{
    station_ref: { line_id: number; station_index: number };
    coordinates?: { x: number; y: number; z: number };
    is_zero_datum?: boolean;
    gps_coordinates?: unknown | null;
    merged_with?: unknown[];
    closures_with?: unknown[];
    comment?: string | null;
    name?: string | null;
    id?: number;
    archived?: unknown[];
    shown?: unknown;
  }>;
  stats?: unknown;
  frozen_shots?: unknown[];
  warnings?: unknown[];
}

/**
 * Pack a lightweight test fixture into a real v10 msgpack `BinaryEnvelope`
 * byte buffer for `get_project_state_binary` unit-test mocks.
 */
export function encodeBinaryProjectState(input: MockBinaryStateInput): Uint8Array {
  const lines = input.project.lines ?? [];
  const totalShots = lines.reduce((sum, l) => sum + (l.shots?.length ?? 0), 0);
  const shotsFloats = new Uint8Array(totalShots * 48);
  const shotsUints = new Uint8Array(totalShots * 12);
  const shotsFlags = new Uint8Array(totalShots);
  const sfv = new DataView(shotsFloats.buffer);
  const suv = new DataView(shotsUints.buffer);
  const shotComments: Array<[number, string]> = [];
  const linesMeta: BinaryEnvelope['project_header']['lines'] = [];

  const nullToNaN = (v: number | null | undefined): number =>
    v === null || v === undefined ? NaN : v;

  let cursor = 0;
  for (const line of lines) {
    const shot_offset = cursor;
    const shots = line.shots ?? [];
    for (let j = 0; j < shots.length; j++) {
      const sh = shots[j]!;
      const fOff = cursor * 48;
      sfv.setFloat32(fOff + 0, sh.azimuth_in ?? 0, true);
      sfv.setFloat32(fOff + 4, sh.azimuth_out ?? 0, true);
      sfv.setFloat32(fOff + 8, sh.length ?? 0, true);
      sfv.setFloat32(fOff + 12, sh.depth_in ?? 0, true);
      sfv.setFloat32(fOff + 16, sh.depth_out ?? 0, true);
      sfv.setFloat32(fOff + 20, nullToNaN(sh.pitch_in), true);
      sfv.setFloat32(fOff + 24, nullToNaN(sh.pitch_out), true);
      sfv.setFloat32(fOff + 28, nullToNaN(sh.left), true);
      sfv.setFloat32(fOff + 32, nullToNaN(sh.right), true);
      sfv.setFloat32(fOff + 36, nullToNaN(sh.up), true);
      sfv.setFloat32(fOff + 40, nullToNaN(sh.down), true);
      sfv.setFloat32(fOff + 44, nullToNaN(sh.temperature), true);
      const uOff = cursor * 12;
      suv.setUint32(uOff + 0, line.id >>> 0, true);
      suv.setUint32(uOff + 4, (sh.id ?? j + 1) >>> 0, true);
      suv.setUint32(
        uOff + 8,
        sh.marker_index === null || sh.marker_index === undefined ? 0xffffffff : sh.marker_index >>> 0,
        true,
      );
      shotsFlags[cursor] = sh.kind === 'Jump' ? 1 : sh.kind === 'Reference' ? 2 : 0;
      if (sh.comment) shotComments.push([cursor, sh.comment]);
      cursor++;
    }
    linesMeta.push({
      id: line.id,
      name: line.name ?? null,
      color: line.color ?? '#888888',
      direction: (line.direction ?? 'in') as BinaryEnvelope['project_header']['lines'][number]['direction'],
      quality: line.quality ?? 1.0,
      shot_offset,
      shot_count: shots.length,
      next_shot_id: line.next_shot_id ?? shots.length + 1,
      ...(line.azimuth_reference !== undefined
        ? { azimuth_reference: line.azimuth_reference as Exclude<BinaryEnvelope['project_header']['lines'][number]['azimuth_reference'], undefined> }
        : { azimuth_reference: null }),
      cave_section_id: line.cave_section_id ?? null,
    });
  }

  const stations = input.stations ?? [];
  const sn = stations.length;
  const stationsFloats = new Uint8Array(sn * 24);
  const stationsUints = new Uint8Array(sn * 8);
  const stationsFlags = new Uint8Array(sn);
  const stationsIds = new Uint8Array(sn * 4);
  const stfv = new DataView(stationsFloats.buffer);
  const stuv = new DataView(stationsUints.buffer);
  const stiv = new DataView(stationsIds.buffer);
  const stationGps: BinaryEnvelope['station_gps'] = [];
  const stationMergedWith: BinaryEnvelope['station_merged_with'] = [];
  const stationClosuresWith: BinaryEnvelope['station_closures_with'] = [];
  const stationComments: Array<[number, string]> = [];
  const stationNames: Array<[number, string]> = [];
  const stationArchived: BinaryEnvelope['station_archived'] = [];
  const stationShown: BinaryEnvelope['station_shown'] = [];

  stations.forEach((st, idx) => {
    stfv.setFloat64(idx * 24 + 0, st.coordinates?.x ?? 0, true);
    stfv.setFloat64(idx * 24 + 8, st.coordinates?.y ?? 0, true);
    stfv.setFloat64(idx * 24 + 16, st.coordinates?.z ?? 0, true);
    stuv.setUint32(idx * 8 + 0, st.station_ref.line_id >>> 0, true);
    stuv.setUint32(idx * 8 + 4, st.station_ref.station_index >>> 0, true);
    stationsFlags[idx] = st.is_zero_datum ? 1 : 0;
    stiv.setUint32(idx * 4, (st.id ?? idx + 1) >>> 0, true);
    if (st.gps_coordinates) stationGps.push([idx, st.gps_coordinates as never]);
    if (st.merged_with && st.merged_with.length > 0) stationMergedWith.push([idx, st.merged_with as never]);
    if (st.closures_with && st.closures_with.length > 0) stationClosuresWith.push([idx, st.closures_with as never]);
    if (st.comment) stationComments.push([idx, st.comment]);
    if (st.name) stationNames.push([idx, st.name]);
    if (st.archived && st.archived.length > 0) stationArchived.push([idx, st.archived as never]);
    if (st.shown) stationShown.push([idx, st.shown as never]);
  });

  const envelope = {
    version: 10,
    loading_id: 0,
    is_remote: false,
    project_header: {
      name: input.project.name ?? 'Test',
      location: input.project.location ?? null,
      created_at: input.project.created_at ?? '2026-01-01T00:00:00Z',
      modified_at: input.project.modified_at ?? '2026-01-01T00:00:00Z',
      file_path: input.project.file_path ?? null,
      next_line_id: input.project.next_line_id ?? lines.length + 1,
      next_closure_id: Number(input.project.next_closure_id ?? 1),
      lines: linesMeta,
      station_merges: input.project.station_merges ?? [],
      zero_datums: input.project.zero_datums ?? [],
      loop_closures: input.project.loop_closures ?? [],
      station_offsets: [],
      station_comments_map: [],
      imported_file_hashes: input.project.imported_file_hashes ?? [],
      imported_line_hashes: input.project.imported_line_hashes ?? [],
      validation: input.project.validation ?? {
        warn_shot_length_min: 0.3,
        warn_shot_length_max: 50.0,
        warn_depth_change_per_shot_max: 10.0,
        warn_azimuth_deviation_max: 30.0,
        azimuth_diff_threshold: 20.0,
        pitch_diff_threshold: 10.0,
        inclination_depth_diff_threshold: 15.0,
      },
      surface_elevation: input.project.surface_elevation ?? null,
      default_azimuth_reference: input.project.default_azimuth_reference ?? null,
      credits: [],
      credit_people: [],
      cave_sections: input.project.cave_sections ?? [],
      next_cave_section_id: input.project.next_cave_section_id ?? 0,
    },
    shot_count: totalShots,
    shots_floats: shotsFloats,
    shots_uints: shotsUints,
    shots_flags: shotsFlags,
    shot_comments: shotComments,
    shots_credit: new Uint8Array(0),
    station_count: sn,
    stations_floats: stationsFloats,
    stations_uints: stationsUints,
    stations_flags: stationsFlags,
    station_gps: stationGps,
    station_merged_with: stationMergedWith,
    station_closures_with: stationClosuresWith,
    station_comments: stationComments,
    station_names: stationNames,
    stations_ids: stationsIds,
    station_archived: stationArchived,
    station_shown: stationShown,
    stats: input.stats ?? null,
    warnings: input.warnings ?? [],
    display_settings: {},
    frozen_shots: input.frozen_shots ?? [],
  };

  const sanitizeBigInts = (value: unknown): unknown => {
    if (typeof value === 'bigint') return Number(value);
    if (value === null || typeof value !== 'object' || value instanceof Uint8Array) {
      return value;
    }
    if (Array.isArray(value)) return value.map(sanitizeBigInts);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeBigInts(v);
    }
    return out;
  };

  return msgpackEncode(sanitizeBigInts(envelope));
}

/** Encode `[x, y, z]` station coordinate triples into the `get_adjusted_stations_binary` wire format. */
export function encodeAdjustedCoords(coords: ReadonlyArray<[number, number, number]>): Uint8Array {
  const buf = new Uint8Array(coords.length * 24);
  const view = new DataView(buf.buffer);
  coords.forEach(([x, y, z], i) => {
    view.setFloat64(i * 24 + 0, x, true);
    view.setFloat64(i * 24 + 8, y, true);
    view.setFloat64(i * 24 + 16, z, true);
  });
  return buf;
}
