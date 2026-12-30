/**
 * Screen-space hit index over the global view's systems (#customRender).
 *
 * When the custom WebGL layer draws the global survey, the stock shots/stations
 * layers (and their invisible hitbox layers) are hidden and their vector-tile
 * sources are dropped, so `queryRenderedFeatures` returns nothing. Interaction
 * therefore resolves geometrically here instead: given a screen point, find the
 * system under the cursor (station priority, then shot), the same station-first
 * order the stock hitbox queries used.
 *
 * Pure of MapLibre: takes a projection closure (`[lng,lat] -> {x,y}`), so it is
 * unit-testable in the `node` env with a synthetic projector. A conservative
 * per-system projected-AABB prefilter bounds the exact test to nearby systems.
 */
import type { SystemGeometry } from '../systemColor';
import { distanceToLineSegment } from '../../Map/surveyLayer/hitTest';
import { extractGlobalStations } from './globalTessellate';

/** Screen projection: `[lng, lat] -> pixel coords`. Wraps `map.project`. */
export type ProjectFn = (lngLat: [number, number]) => { x: number; y: number };

/** A resolved hit: which system, and whether a station or a shot was nearest. */
export interface GlobalHit {
  systemId: string;
  kind: 'station' | 'shot';
}

export interface GlobalHitOptions {
  /** When false, reference shots + all-reference stations are non-interactive
   *  (mirrors setShowReferenceShots(false) filtering the hitbox layers). */
  includeReference: boolean;
  /** Station hit radius, px (stock station hitbox circle-radius). */
  stationReach: number;
  /** Shot hit reach, px (stock shot hitbox line-width / 2). */
  shotReach: number;
}

interface SystemEntry {
  systemId: string;
  /** Station centers, interleaved `[lng,lat,...]`. */
  stations: Float64Array;
  /** 1 when the station only touches reference shots. */
  stationAllRef: Uint8Array;
  /** Shot endpoints, interleaved `[fromLng,fromLat,toLng,toLat,...]`. */
  shots: Float64Array;
  /** 1 when the shot is a reference shot. */
  shotRef: Uint8Array;
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
  // Allocate exact screen coordinates on the first bounds hit and reuse
  // their storage across camera changes.
  projected: { stations: Float64Array; shots: Float64Array } | null;
  featuresCurrent: boolean;
  projMinX: number;
  projMinY: number;
  projMaxX: number;
  projMaxY: number;
  boundsValid: boolean;
}

/** Build the per-system station/shot arrays + world AABB once. */
function buildEntry(
  system: SystemGeometry,
  stationTriples: ReturnType<typeof extractGlobalStations>[number],
): SystemEntry {
  const rawShots = system.geometry.shots;
  const shots = new Float64Array(rawShots.length * 4);
  const shotRef = new Uint8Array(rawShots.length);
  let count = 0;
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;
  const bump = (lng: number, lat: number): void => {
    if (lng < minLng) minLng = lng;
    if (lat < minLat) minLat = lat;
    if (lng > maxLng) maxLng = lng;
    if (lat > maxLat) maxLat = lat;
  };
  for (const shot of rawShots) {
    if (shot.from.length < 2 || shot.to.length < 2) continue;
    const f0 = shot.from[0]!;
    const f1 = shot.from[1]!;
    const t0 = shot.to[0]!;
    const t1 = shot.to[1]!;
    shots[count * 4] = f0;
    shots[count * 4 + 1] = f1;
    shots[count * 4 + 2] = t0;
    shots[count * 4 + 3] = t1;
    shotRef[count++] = shot.kind !== 'Normal' ? 1 : 0;
    bump(f0, f1);
    bump(t0, t1);
  }
  const stations = new Float64Array(stationTriples.length * 2);
  const stationAllRef = new Uint8Array(stationTriples.length);
  for (let i = 0; i < stationTriples.length; i++) {
    stations[i * 2] = stationTriples[i]![0];
    stations[i * 2 + 1] = stationTriples[i]![1];
    stationAllRef[i] = stationTriples[i]![2] ? 1 : 0;
  }
  return {
    systemId: system.metadata.file_path,
    stations,
    stationAllRef,
    shots: shots.subarray(0, count * 4),
    shotRef: shotRef.subarray(0, count),
    minLng,
    minLat,
    maxLng,
    maxLat,
    projected: null,
    featuresCurrent: false,
    projMinX: 0,
    projMinY: 0,
    projMaxX: 0,
    projMaxY: 0,
    boundsValid: false,
  };
}

function projectPairs(project: ProjectFn, coords: Float64Array, out: Float64Array): void {
  for (let i = 0; i < coords.length; i += 2) {
    const p = project([coords[i]!, coords[i + 1]!]);
    out[i] = p.x;
    out[i + 1] = p.y;
  }
}

export class GlobalHitIndex {
  private readonly entries: SystemEntry[];
  /** Camera key the cached screen projections were built for; null forces a
   *  reproject on the next pick (initial state, and the uncached test path). */
  private cachedCameraKey: string | null = null;

  constructor(systems: SystemGeometry[], stations = extractGlobalStations(systems)) {
    this.entries = systems.map((system, i) => buildEntry(system, stations[i]!));
  }

  /** Number of indexed systems (diagnostics / tests). */
  get systemCount(): number {
    return this.entries.length;
  }

  /** Refresh only system bounds. Empty systems have infinite bounds that
   *  MapLibre cannot project. */
  private reproject(project: ProjectFn): void {
    for (const e of this.entries) {
      if (
        !Number.isFinite(e.minLng) ||
        !Number.isFinite(e.minLat) ||
        !Number.isFinite(e.maxLng) ||
        !Number.isFinite(e.maxLat)
      ) {
        e.boundsValid = false;
        continue;
      }
      e.featuresCurrent = false;
      // Diagonal corners (the app's global map has no bearing/pitch, so axis
      // order is preserved) give the screen AABB.
      const p1 = project([e.minLng, e.minLat]);
      const p2 = project([e.maxLng, e.maxLat]);
      e.projMinX = Math.min(p1.x, p2.x);
      e.projMaxX = Math.max(p1.x, p2.x);
      e.projMinY = Math.min(p1.y, p2.y);
      e.projMaxY = Math.max(p1.y, p2.y);
      e.boundsValid = true;
    }
  }

  /** Station-first exact picking within the padded system bounds. Each
   *  system projects its geometry once per camera, only on entry. A null
   *  camera key disables reuse across picks. */
  pick(
    project: ProjectFn,
    px: number,
    py: number,
    opts: GlobalHitOptions,
    cameraKey: string | null = null,
  ): GlobalHit | null {
    if (cameraKey === null || cameraKey !== this.cachedCameraKey) {
      this.reproject(project);
      this.cachedCameraKey = cameraKey;
    }

    const pad = Math.max(opts.stationReach, opts.shotReach);
    let bestStation: { systemId: string; dist: number } | null = null;
    let bestShot: { systemId: string; dist: number } | null = null;

    for (const e of this.entries) {
      if (!e.boundsValid) continue;
      // Padded screen-AABB prefilter (cached corners).
      if (
        px < e.projMinX - pad ||
        px > e.projMaxX + pad ||
        py < e.projMinY - pad ||
        py > e.projMaxY + pad
      ) {
        continue;
      }

      const projected = e.projected ??= {
        stations: new Float64Array(e.stations.length),
        shots: new Float64Array(e.shots.length),
      };
      if (!e.featuresCurrent) {
        projectPairs(project, e.stations, projected.stations);
        projectPairs(project, e.shots, projected.shots);
        e.featuresCurrent = true;
      }

      // Stations have priority over every shot.
      for (let s = 0; s < e.stationAllRef.length; s++) {
        if (!opts.includeReference && e.stationAllRef[s] === 1) continue;
        const dx = projected.stations[s * 2]! - px;
        const dy = projected.stations[s * 2 + 1]! - py;
        const dist = Math.hypot(dx, dy);
        if (dist <= opts.stationReach && (!bestStation || dist < bestStation.dist)) {
          bestStation = { systemId: e.systemId, dist };
        }
      }

      if (bestStation) continue;
      for (let i = 0; i < e.shotRef.length; i++) {
        if (!opts.includeReference && e.shotRef[i] === 1) continue;
        const dist = distanceToLineSegment(
          px,
          py,
          projected.shots[i * 4]!,
          projected.shots[i * 4 + 1]!,
          projected.shots[i * 4 + 2]!,
          projected.shots[i * 4 + 3]!,
        );
        if (dist <= opts.shotReach && (!bestShot || dist < bestShot.dist)) {
          bestShot = { systemId: e.systemId, dist };
        }
      }
    }

    if (bestStation) return { systemId: bestStation.systemId, kind: 'station' };
    if (bestShot) return { systemId: bestShot.systemId, kind: 'shot' };
    return null;
  }
}
