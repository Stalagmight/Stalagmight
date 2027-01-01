import { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { dirname, resolve as pathResolve } from 'node:path';
import { createRequire } from 'node:module';
import type { TmlFile } from '../../src/types/ipc/TmlFile';
import type { TmlShot } from '../../src/types/ipc/TmlShot';
import type { BackupInfo } from '../../src/types/ipc/BackupInfo';
import type { Permission } from '../../src/types/ipc/Permission';
import type { SpeleoFileAccess } from '../../src/types/ipc/SpeleoFileAccess';

/** The wire shape of a ts-rs generated type: serde writes i64 as a JSON
 *  number, so fields the generated interfaces declare as `bigint` arrive as
 *  `number` at runtime. Recursive and type-only (erases at compile time) -
 *  its purpose is that a `gen:ipc-types` regen which adds a required field
 *  fails `typecheck:playwright` here instead of drifting silently. */
type TmlWire<T> = T extends bigint
  ? number
  : T extends Array<infer U>
    ? Array<TmlWire<U>>
    : T extends object
      ? { [K in keyof T]: TmlWire<T[K]> }
      : T;

declare global {
  interface Window {
    /** Installed by this mock; the app's IPC bridge. Also used to emit events. */
    __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
  }
}

// ----------------------------------------------------------------------------
// msgpack UMD bundle loader.
//
// The production frontend hits `load_project_full_binary` and expects a
// msgpack-encoded `BinaryEnvelope` (see src/utils/loadProjectBinary.ts).
// The mock runs inside the browser via `addInitScript` and can't import
// from npm, so before the mock attaches we inject the @msgpack/msgpack
// UMD bundle, which exposes `window.MessagePack.encode`.  The mock
// handler for `load_project_full_binary` builds the same fixture as
// `load_project_full`, repacks it into the binary wire format, and
// encodes it - exercising the real decoder end-to-end with no
// production-code fallbacks.
// ----------------------------------------------------------------------------
let cachedMsgpackUmd: string | null = null;
export function loadMsgpackUmd(): string {
  if (cachedMsgpackUmd !== null) return cachedMsgpackUmd;
  const req = createRequire(import.meta.url);
  const cjsPath = req.resolve('@msgpack/msgpack');
  // dist.cjs/index.cjs → ../dist.umd/msgpack.min.js
  const pkgRoot = dirname(dirname(cjsPath));
  const umdPath = pathResolve(pkgRoot, 'dist.umd/msgpack.min.js');
  cachedMsgpackUmd = readFileSync(umdPath, 'utf8');
  return cachedMsgpackUmd;
}

/**
 * Mock data types matching the Stalagmight Rust backend models.
 */
interface MockProject {
  id: string;
  name: string;
  lines: MockLine[];
  station_merges: unknown[];
  zero_datums: unknown[];
}

interface MockLine {
  id: string;
  name: string;
  surveyor: string;
  date: string;
  color: string;
  shots: MockShot[];
}

interface MockShot {
  id: number;
  azimuth: number;
  length: number;
  depth: number;
  left?: number;
  right?: number;
  up?: number;
  down?: number;
  pitch_in?: number;
  pitch_out?: number;
  comment?: string;
}

/**
 * Set up Tauri IPC mocks before the page loads.
 * This intercepts all Tauri API calls and returns mock data.
 */
/** 1x1 transparent PNG, enough for MapLibre to treat a tile as loaded. */
const STUB_TILE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

export async function setupTauriMocks(page: Page): Promise<void> {
  // Serve the custom tile protocol. In the real app Tauri registers
  // `stalagmight-tiles` and answers these; a plain browser has no such handler,
  // so every tile 404s through CORS and floods the console. That was invisible
  // while satellite defaulted off - now that it ships on, the map requests tiles
  // in every spec, and the ones asserting a clean console would fail on noise
  // that says nothing about the app.
  await page.route(/stalagmight-tiles(\.localhost)?/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'image/png',
      headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'max-age=86400' },
      body: STUB_TILE_PNG,
    }),
  );

  // Note on external hosts (#417): the frontend never fetches the live esri
  // host in this env - tileConfig always emits the stalagmight-tiles protocol
  // stubbed above (the mock's arcgisonline url_template has no fetching
  // consumer). The #417 local-red/CI-green console noise was the dev-only
  // agent bridge's /__agent/token probe, now gated off under VITE_E2E in
  // main.tsx. The maplibre CSS is bundled from the installed package (#606),
  // so the page makes no external fetch at all.

  // Inject the msgpack UMD bundle first so the load_project_full_binary
  // mock can encode its result the same way the real backend does.
  // Exposes `window.MessagePack` synchronously before any app JS runs.
  await page.addInitScript({ content: loadMsgpackUmd() });

  await page.addInitScript(() => {
    // Event listener registry for mock Tauri events (plugin:event|listen/emit/unlisten)
    // This is defined early so it can be used by both mockHandler and __tauriEventMock
    interface EventListener {
      handler: number; // The callback ID (transformCallback ID)
      event: string;
    }
    const eventListeners = new Map<number, EventListener>();
    let eventListenerId = 0;
    // Callback registry: transformCallback stores callbacks as window[`_${id}`]
    const callbackRegistry = new Map<string, (arg: unknown) => void>();

    // Helper to emit events to all listeners
    const emitEvent = (eventName: string, payload: unknown) => {
      eventListeners.forEach((listener) => {
        if (listener.event === eventName) {
          const callbackId = listener.handler;
          // Callbacks are stored as window[`_${id}`] by transformCallback
          const callbackKey = `_${callbackId}`;
          const callback = (window as unknown as Record<string, unknown>)[callbackKey] as
            | ((arg: unknown) => void)
            | undefined;
          if (callback) {
            callback({ payload });
          } else {
            // Also check our local registry
            const localCallback = callbackRegistry.get(String(callbackId));
            if (localCallback) {
              localCallback({ payload });
            }
          }
        }
      });
    };

    // Store the mock command handler
    const mockHandler = (() => {
      let currentProject: {
        id: number;
        name: string;
        location: string | null;
        created_at: string;
        modified_at: string;
        file_path: string | null;
        lines: unknown[];
        station_merges: unknown[];
        zero_datums: unknown[];
        loop_closures: unknown[];
        // Sections (#327): named groupings of lines.
        cave_sections?: Array<{ id: number; name: string; color: string }>;
        next_cave_section_id?: number;
      } | null = null;
      let projectPath: string | null = null;
      // `BinaryEnvelope::is_remote` (#270): whether the loaded `.stalx` lives in
      // the SpeleoDB cache. The frontend resolves the read-only gate from this
      // SYNCHRONOUSLY at load, so leaving it off the envelope pinned every
      // Playwright load to `projectLinkKind: 'local'`. Local by default (what
      // almost every spec means); flip per-spec with __MOCK_SET_PROJECT_IS_REMOTE__.
      let projectIsRemote = false;
      // Window teardown calls, so an exit-guard spec can assert the POSITIVE
      // outcome of an unguarded close instead of only "no dialog appeared".
      let windowDestroyCount = 0;
      let windowCloseCount = 0;
      let lineCounter = 0;
      // Shot ids are line-encoded, exactly as the backend allocates them:
      // `Line::new` seeds `next_shot_id = line.id * FEATURE_ID_STRIDE` and
      // increments from there (src-tauri/src/models/line.rs). Keeping the mock
      // on flat 1,2,3 ids made `Math.floor(fid / STRIDE)` accidentally correct and
      // hid a whole class of id-decoding bugs from Playwright (#301).
      const MOCK_FEATURE_ID_STRIDE = 100000;
      const mockShotId = (lineId: number, seq: number): number =>
        lineId * MOCK_FEATURE_ID_STRIDE + seq;

      // Per-shot survey credit, the shape the backend serves since surveyors,
      // explorers and the date moved onto every shot (a line keeps none).
      // Mock lines still carry the legacy line-level `surveyor`/`date`
      // (every fixture builds them that way); exactly like the backend's
      // migration, that is the credit of each shot that has none of its own.
      // `withShotCredit` applies it to every project this mock hands out, so the
      // app only ever sees the per-shot shape (`Shot.credit`, absent when empty).
      type MockPerson = { name: string; email?: string };
      type MockCredit = { surveyors: MockPerson[]; explorers: MockPerson[]; date: string | null };
      const mockPersonKey = (p: MockPerson): string =>
        `${p.name.trim().split(/\s+/).join(' ').toLowerCase()}\u0000${p.email?.trim().toLowerCase() ?? ''}`;
      const mockDedupe = (people: MockPerson[]): MockPerson[] => {
        const seen = new Set<string>();
        return people.filter((p) => {
          if (!p.name.trim()) return false;
          const key = mockPersonKey(p);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      };
      /** The backend's `credit::split_role`, for the mock's legacy text. */
      const mockSplitRole = (half: string, source: 'nameList' | 'freeText'): MockPerson[] => {
        const text = half.trim();
        const parts = text.split(',').map((p) => p.trim());
        const lastFirst = source === 'freeText' && !text.includes(';') && parts.length === 2
          && parts.every((p) => p !== '' && !/\s/.test(p));
        const pieces = lastFirst ? [text] : text.split(';').flatMap((piece) => piece.split(','));
        return mockDedupe(
          pieces
            .map((piece) => piece.trim())
            .filter((piece) => piece !== '' && !['unknown', 'none', '?'].includes(piece.toLowerCase()))
            .map((name) => ({ name })),
        );
      };
      /** `(explorers, surveyors)` of legacy text, as `credit::legacy_people` (`split_roles`, free text). */
      const mockLegacyPeople = (text: string): { explorers: MockPerson[]; surveyors: MockPerson[]; halves: boolean } => {
        // `credit::legacy_halves`: two " / " halves, or explorers only - no
        // " / " and a text ending in " /" once trimmed ("Ida Ice /").
        let halves = text.split(' / ');
        if (halves.length === 1 && text.trimEnd().endsWith(' /')) halves = [text.trimEnd().slice(0, -2), ''];
        return halves.length === 2
          ? {
            explorers: mockSplitRole(halves[0] ?? '', 'nameList'),
            surveyors: mockSplitRole(halves[1] ?? '', 'nameList'),
            halves: true,
          }
          : { explorers: [], surveyors: mockSplitRole(text, 'freeText'), halves: false };
      };
      const mockLegacyCredit = (surveyor: unknown, date: unknown): MockCredit | null => {
        const people = typeof surveyor === 'string' ? mockLegacyPeople(surveyor) : { explorers: [], surveyors: [] };
        const day = typeof date === 'string' && date !== '' ? date : null;
        if (people.surveyors.length === 0 && people.explorers.length === 0 && day === null) return null;
        return { surveyors: people.surveyors, explorers: people.explorers, date: day };
      };
      const mockShotCredit = (
        line: Record<string, unknown>,
        shot: Record<string, unknown>,
      ): MockCredit => (shot.credit as MockCredit | undefined)
        ?? mockLegacyCredit(line.surveyor, line.date)
        ?? { surveyors: [], explorers: [], date: null };
      const mockStoreCredit = (shot: Record<string, unknown>, credit: MockCredit): void => {
        // An explicit empty credit stays EXPLICIT (it must not fall back to the
        // legacy line template); `withShotCredit` leaves it off the wire, as
        // the backend's `Shot::set_credit` does.
        if (credit.surveyors.length === 0 && credit.explorers.length === 0 && credit.date === null) {
          shot.credit = { surveyors: [], explorers: [], date: null };
        } else {
          shot.credit = credit;
        }
      };
      const withShotCredit = <P extends { lines: unknown[] } | null>(project: P): P => {
        if (!project) return project;
        const lines = (project.lines as Array<Record<string, unknown>>).map((line) => {
          const { surveyor, date, ...rest } = line;
          const template = mockLegacyCredit(surveyor, date);
          const shots = ((rest.shots as Array<Record<string, unknown>> | undefined) ?? []).map((shot) => {
            const own = shot.credit as MockCredit | undefined;
            const credit = own ?? template;
            const { credit: _dropped, ...bare } = shot;
            void _dropped;
            const empty = !credit
              || (credit.surveyors.length === 0 && credit.explorers.length === 0 && credit.date === null);
            return empty ? bare : { ...bare, credit: structuredClone(credit) };
          });
          return { ...rest, shots };
        });
        return { ...project, lines };
      };

      // #741: a zero datum's ROLE is derived, never stored (backend
      // `datum_roles.rs`): the first datum (list order) of each merge-connected
      // group of lines places that group, every later one in the group is a GPS
      // fix. Lines join through station merges.
      type MockStationRef = { line_id: number; station_index: number };
      const mockDatumRole = (
        project: { station_merges?: unknown[]; zero_datums?: unknown[] },
        ref: MockStationRef
      ): 'Placement' | 'GpsFix' => {
        const parent = new Map<number, number>();
        const root = (s: number): number => {
          let r = s;
          while (parent.has(r)) r = parent.get(r)!;
          return r;
        };
        const merges = (project.station_merges ?? []) as Array<{ station_a: MockStationRef; station_b: MockStationRef }>;
        for (const m of merges) {
          const a = root(m.station_a.line_id);
          const b = root(m.station_b.line_id);
          if (a !== b) parent.set(a, b);
        }
        const group = root(ref.line_id);
        const datums = (project.zero_datums ?? []) as Array<{ station_ref: MockStationRef }>;
        const placing = datums.find((d) => root(d.station_ref.line_id) === group);
        if (!placing) return 'Placement';
        const same =
          placing.station_ref.line_id === ref.line_id && placing.station_ref.station_index === ref.station_index;
        return same ? 'Placement' : 'GpsFix';
      };
      // #741: whether a datum is an ENTRANCE, resolved like the backend
      // (`datum_entrance.rs`): a placement datum always is; a GPS fix follows
      // its stored `entrance` answer, else is one on its line's first or
      // last station.
      const mockDatumIsEntrance = (
        project: { lines?: unknown[] },
        ref: MockStationRef,
        role: 'Placement' | 'GpsFix',
        entrance: boolean | undefined
      ): boolean => {
        if (role === 'Placement') return true;
        if (entrance !== undefined) return entrance;
        const line = ((project.lines ?? []) as Array<{ id: number; shots?: unknown[] }>).find(
          (s) => s.id === ref.line_id
        );
        return ref.station_index === 0 || ref.station_index === (line?.shots?.length ?? 0);
      };
      /** A GPS fix's gap. The mock has no geometry, so it is canned; a spec can
       *  override it through `window.__MOCK_DATUM_GAP__`. */
      const mockDatumGap = (): unknown =>
        (window as unknown as Record<string, unknown>).__MOCK_DATUM_GAP__ ?? {
          gap_m: 40,
          bearing_deg: 45,
          survey_distance_m: 1400,
          threshold_m: 43,
          exceeds_threshold: false,
        };
      /** Stamp each datum's derived role, entrance flag and, for a GPS fix, its
       *  gap on an (already cloned) wire project, as `Project::zero_datums_wire` does. */
      const withDatumRoles = <P extends { station_merges?: unknown[]; zero_datums?: unknown[]; lines?: unknown[] } | null>(project: P): P => {
        if (!project) return project;
        for (const d of (project.zero_datums ?? []) as Array<{
          station_ref: MockStationRef;
          role?: 'Placement' | 'GpsFix';
          entrance?: boolean;
          is_entrance?: boolean;
          gap?: unknown;
        }>) {
          d.role = mockDatumRole(project, d.station_ref);
          d.is_entrance = mockDatumIsEntrance(project, d.station_ref, d.role, d.entrance);
          // The stored answer is backend-only; the wire carries the resolved flag.
          delete d.entrance;
          if (d.role === 'GpsFix') d.gap = mockDatumGap();
          else delete d.gap;
        }
        return project;
      };

      // #310: live plan pins are kept as opaque ANCHORS beside their positional refs, so a
      // survey edit that renumbers stations doesn't silently retarget them. The real backend
      // names a station by the shots on either side of it (core/state/dive_plan.rs's
      // `PlanAnchor`); this mock mirrors that NEIGHBOUR-PAIR semantics only - no reverse-parity
      // or terminal-shot-length tracking, since the mock only needs to survive the shot
      // add/delete an e2e can actually drive. The anchor shape below is this mock's own and is
      // opaque to the app (`PlanAnchor` is `unknown` on the TS side).
      interface MockPlanRefLite {
        line_id: number;
        station_index: number;
      }
      interface MockPlanAnchor {
        line_id: number;
        before_shot_uuid: string | null;
        after_shot_uuid: string | null;
      }
      interface MockShotRef {
        id: number;
        uuid?: string;
      }
      interface MockLineRef {
        id: number;
        shots: MockShotRef[];
      }
      const lineForAnchor = (lineId: number): MockLineRef | undefined =>
        (currentProject?.lines as MockLineRef[] | undefined)?.find(
          (s) => s.id === lineId,
        );
      /** Describe the station at `ref` by the uuids of its neighbouring shots (station `i` sits
       *  between shot `i-1` and shot `i`; a line end has no neighbour on that side). `null`
       *  when the line is gone or the index is out of range - mirrors the backend's
       *  `to_anchor`. */
      const refToAnchor = (ref: MockPlanRefLite | null | undefined): MockPlanAnchor | null => {
        if (!ref) return null;
        const line = lineForAnchor(ref.line_id);
        if (!line || ref.station_index < 0 || ref.station_index > line.shots.length) {
          return null;
        }
        const before = ref.station_index > 0 ? line.shots[ref.station_index - 1] : undefined;
        const after =
          ref.station_index < line.shots.length ? line.shots[ref.station_index] : undefined;
        return {
          line_id: ref.line_id,
          before_shot_uuid: before?.uuid ?? null,
          after_shot_uuid: after?.uuid ?? null,
        };
      };
      /** Place an anchor against the project as it stands now, following the backend's
       *  `resolve_anchor` rules: with BOTH neighbours found the station is the boundary between
       *  them regardless of which now comes first (`pa < pb ? pa+1 : pa` - the order-agnosticism
       *  is what makes a reverse a no-op for interior stations); with one side that was NEVER
       *  recorded (a line END at capture), the station follows its sole shot to whichever end
       *  it currently touches (a reverse carries station 0 to station N and back); with one side
       *  recorded but deleted, the surviving side keeps its directional meaning. `null` only when
       *  NEITHER uuid is found anymore. */
      const anchorToRef = (anchor: MockPlanAnchor | null | undefined): MockPlanRefLite | null => {
        if (!anchor) return null;
        const line = lineForAnchor(anchor.line_id);
        if (!line) return null;
        const find = (u: string | null) =>
          u ? line.shots.findIndex((s) => s.uuid === u) : -1;
        const pa = find(anchor.before_shot_uuid);
        const pb = find(anchor.after_shot_uuid);
        const n = line.shots.length;
        if (pa >= 0 && pb >= 0) {
          return { line_id: anchor.line_id, station_index: pa < pb ? pa + 1 : pa };
        }
        if (pa >= 0) {
          if (anchor.after_shot_uuid === null) {
            // Tail-end station at capture: stay on the end its shot touches now.
            const idx = pa === 0 ? 0 : n;
            return { line_id: anchor.line_id, station_index: idx };
          }
          return { line_id: anchor.line_id, station_index: pa + 1 };
        }
        if (pb >= 0) {
          if (anchor.before_shot_uuid === null) {
            // Head-end station at capture: stay on the end its shot touches now.
            const idx = pb === n - 1 ? n : 0;
            return { line_id: anchor.line_id, station_index: idx };
          }
          return { line_id: anchor.line_id, station_index: pb };
        }
        return null;
      };


      // Cache mock state - tracks cache operations for verification
      // Use explicit types so providers can be empty and keys can be deleted
      interface MockProviderStats {
        tiles: bigint;
        bytes: bigint;
        newest_fetched_at: number;
        recent_lifetime_secs: number | null;
      }
      interface MockCacheStats {
        total_tiles: bigint;
        total_bytes: bigint;
        providers: Record<string, MockProviderStats>;
      }
      const defaultCacheStats: MockCacheStats = {
        total_tiles: 150n,
        total_bytes: 25600000n, // ~25MB
        providers: {
          esri: { tiles: 150n, bytes: 25600000n, newest_fetched_at: 1_700_000_000, recent_lifetime_secs: 86_400 },
        },
      };
      let mockCacheStats: MockCacheStats = {
        total_tiles: defaultCacheStats.total_tiles,
        total_bytes: defaultCacheStats.total_bytes,
        providers: { ...defaultCacheStats.providers },
      };
      let mockNetworkStatus = true; // Online by default

      // Config override for testing config reload effects
      interface MockConfigOverrides {
        debug?: { map?: { show_hitboxes?: boolean; log_hit_detection?: boolean } };
        map?: {
          station?: { hit_area?: number };
          shot?: { hit_area?: number };
          animation?: { enabled?: boolean; duration?: number; point_zoom?: number };
        };
      }
      let mockConfigOverrides: MockConfigOverrides = {};

      // Expose reset function for tests via window
      (window as unknown as Record<string, unknown>).__MOCK_CACHE_RESET__ = () => {
        mockCacheStats = {
          total_tiles: defaultCacheStats.total_tiles,
          total_bytes: defaultCacheStats.total_bytes,
          providers: { ...defaultCacheStats.providers },
        };
        mockNetworkStatus = true;
      };
      (window as unknown as Record<string, unknown>).__MOCK_SET_NETWORK_STATUS__ = (status: boolean) => {
        mockNetworkStatus = status;
      };
      (window as unknown as Record<string, unknown>).__MOCK_GET_CACHE_STATS__ = () => mockCacheStats;

      // Geometry loading mock control
      // Paths listed here will fail geometry loading (throw error instead of returning data)
      const geometryErrorPaths = new Set<string>();
      // Paths listed here will delay geometry loading (resolve after delay ms)
      const geometryDelayPaths = new Map<string, number>();

      (window as unknown as Record<string, unknown>).__MOCK_SET_GEOMETRY_ERROR__ = (path: string) => {
        geometryErrorPaths.add(path);
      };
      (window as unknown as Record<string, unknown>).__MOCK_CLEAR_GEOMETRY_ERROR__ = (path: string) => {
        geometryErrorPaths.delete(path);
      };
      (window as unknown as Record<string, unknown>).__MOCK_SET_GEOMETRY_DELAY__ = (path: string, delayMs: number) => {
        geometryDelayPaths.set(path, delayMs);
      };
      (window as unknown as Record<string, unknown>).__MOCK_CLEAR_GEOMETRY_DELAY__ = (path: string) => {
        geometryDelayPaths.delete(path);
      };

      // Duplicate import mock state - configurable for hash-tracking tests
      let mockCheckDuplicateResult = false; // Default: no duplicate
      let mergeStationCalls: Array<{
        stationA: { line_id: number; station_index: number };
        stationB: { line_id: number; station_index: number };
      }> = [];
      let unmergeStationPairCalls: Array<{
        stationA: { line_id: number; station_index: number };
        stationB: { line_id: number; station_index: number };
      }> = [];
      let mockOrphanPlacementSuggestions: unknown[] = [];
      let mockImportPlacementSuggestions: unknown[] = [];
      // Records execute_walls_import args (esp. selectedSurveys) so the Walls
      // import dialog spec can assert the select-all→null / explicit-index path.
      let wallsImportCalls: Array<Record<string, unknown>> = [];
      // Records execute_tml_import args (includeExcluded, virtualShotMode, …) so
      // the Ariane import spec can assert what the dialog's toggles actually sent.
      let tmlImportCalls: Array<Record<string, unknown>> = [];
      // Dive-plan (.plnx) mock store (#244): an in-memory list of saved plans for the
      // open project. Reset per test via __MOCK_RESET_DIVE_PLANS__.
      let mockDivePlans: Array<{
        id: number;
        name: string;
        created_at: string;
        updated_at: string;
        snapshot: unknown;
      }> = [];
      let mockDivePlanNextId = 1;
      let mockDivePlanClock = 0;
      const nextDivePlanStamp = () => {
        mockDivePlanClock += 1;
        return `2026-07-06T10:00:${String(mockDivePlanClock).padStart(2, '0')}Z`;
      };

      (window as unknown as Record<string, unknown>).__MOCK_SET_CHECK_DUPLICATE_RESULT__ = (result: boolean) => {
        mockCheckDuplicateResult = result;
      };
      (window as unknown as Record<string, unknown>).__MOCK_GET_WALLS_IMPORT_CALLS__ = () => [...wallsImportCalls];
      (window as unknown as Record<string, unknown>).__MOCK_RESET_WALLS_IMPORT_CALLS__ = () => {
        wallsImportCalls = [];
      };
      (window as unknown as Record<string, unknown>).__MOCK_GET_TML_IMPORT_CALLS__ = () => [...tmlImportCalls];
      (window as unknown as Record<string, unknown>).__MOCK_RESET_TML_IMPORT_CALLS__ = () => {
        tmlImportCalls = [];
      };
      (window as unknown as Record<string, unknown>).__MOCK_RESET_DIVE_PLANS__ = () => {
        mockDivePlans = [];
        mockDivePlanNextId = 1;
        mockDivePlanClock = 0;
      };
      (window as unknown as Record<string, unknown>).__MOCK_GET_DIVE_PLANS__ = () => [...mockDivePlans];
      // Give the open project a file path (a saved project) so dive-plan save/list is
      // enabled - the bar gates on file_path AND databaseOpen (#275 B3). Call
      // refreshProjectState() after to pick up the file_path change; databaseOpen is
      // set here directly (refreshProjectState doesn't touch it) to mirror what the
      // real app does on load (projectStore.ts:727) and on save success (:1002): a
      // project with a path has an open, saved database. Clearing the path (null)
      // mirrors the unsaved/deferred state.
      (window as unknown as Record<string, unknown>).__MOCK_SET_PROJECT_PATH__ = (
        path: string | null,
      ) => {
        projectPath = path;
        if (currentProject) currentProject.file_path = path;
        (
          window as unknown as {
            __E2E_TEST__?: { projectStore?: { setState: (partial: { databaseOpen: boolean }) => void } };
          }
        ).__E2E_TEST__?.projectStore?.setState({ databaseOpen: path !== null });
      };
      // Make the next binary load report the project as a SpeleoDB-cached copy
      // (or back to local), so a spec can exercise the #270 read-only gate from
      // the load path itself rather than by poking the speleo store afterwards.
      (window as unknown as Record<string, unknown>).__MOCK_SET_PROJECT_IS_REMOTE__ = (
        isRemote: boolean,
      ) => {
        projectIsRemote = isRemote;
      };
      (window as unknown as Record<string, unknown>).__MOCK_GET_WINDOW_TEARDOWN_COUNTS__ = () => ({
        destroy: windowDestroyCount,
        close: windowCloseCount,
      });
      (window as unknown as Record<string, unknown>).__MOCK_RESET_WINDOW_TEARDOWN_COUNTS__ = () => {
        windowDestroyCount = 0;
        windowCloseCount = 0;
      };
      (window as unknown as Record<string, unknown>).__MOCK_GET_DISPLAY_SETTINGS__ = () => ({ ...mockDisplaySettings });
      (window as unknown as Record<string, unknown>).__MOCK_GET_MERGE_STATION_CALLS__ = () => [...mergeStationCalls];
      (window as unknown as Record<string, unknown>).__MOCK_RESET_MERGE_STATION_CALLS__ = () => {
        mergeStationCalls = [];
      };
      (window as unknown as Record<string, unknown>).__MOCK_GET_UNMERGE_STATION_PAIR_CALLS__ = () => [...unmergeStationPairCalls];
      (window as unknown as Record<string, unknown>).__MOCK_RESET_UNMERGE_STATION_PAIR_CALLS__ = () => {
        unmergeStationPairCalls = [];
      };
      // Records undo/redo invocations so specs can prove the shortcuts are inert in the
      // read-only workspaces (zero calls in Plan/Export, then one back in Survey).
      let undoRedoCalls: string[] = [];
      // Split Line Here and Combine Lines each push a whole-project
      // snapshot here, and `undo` restores the newest one, so a spec can prove
      // one Undo puts the lines back. Only these two commands and the five
      // Section commands (#327) record one: every other mocked mutation stays
      // a no-op under undo, as before.
      const structuralUndo: Array<Record<string, unknown>> = [];
      // What those undos took back, for `redo`. Valid while no new snapshot was
      // recorded since the undo, i.e. while `structuralUndo` is as deep as then.
      const structuralRedo: Array<Record<string, unknown>> = [];
      let structuralRedoDepth = 0;
      // Ends left co-located but unmerged, `[a, b]`: what the real backend finds
      // by position. (A split no longer leaves one: its halves share the split
      // station, recorded as a merge.)
      let colocatedJoins: Array<[{ line_id: number; station_index: number }, { line_id: number; station_index: number }]> = [];
      // The ties a combine at `keptJoin` / `otherJoin` removes because, combined,
      // they would be a loop closure across one shot (#746). A narrow model of
      // the real plan's sweep, for the issue's shape: a one-shot passage X
      // merged to the kept join station at one end and to the other line's
      // join station at the other. The join makes the two one point, so the
      // merge at the other line's end (the side that moves here) would tear
      // into a closure across X's one shot. The candidate query lists exactly
      // what `combine_lines` removes: both call this.
      const mockCombineRemovals = (
        keptJoin: { line_id: number; station_index: number },
        otherJoin: { line_id: number; station_index: number },
      ) => {
        type Ref = { line_id: number; station_index: number };
        const merges = (currentProject?.station_merges ?? []) as Array<{ station_a: Ref; station_b: Ref }>;
        const lines = (currentProject?.lines ?? []) as Array<{ id: number; shots: unknown[] }>;
        const same = (x: Ref, y: Ref) => x.line_id === y.line_id && x.station_index === y.station_index;
        const merged = (x: Ref, y: Ref) =>
          merges.some((m) => (same(m.station_a, x) && same(m.station_b, y)) || (same(m.station_a, y) && same(m.station_b, x)));
        return merges.flatMap((m) => {
          const passage = same(m.station_a, otherJoin) ? m.station_b : same(m.station_b, otherJoin) ? m.station_a : null;
          if (!passage || [keptJoin.line_id, otherJoin.line_id].includes(passage.line_id)) return [];
          const x = lines.find((s) => s.id === passage.line_id);
          if (x?.shots.length !== 1) return [];
          const far = { line_id: x.id, station_index: 1 - passage.station_index };
          return merged(far, keptJoin) ? [{ station_a: m.station_a, station_b: m.station_b, kind: 'merge' as const }] : [];
        });
      };
      (window as unknown as Record<string, unknown>).__MOCK_GET_UNDO_REDO_CALLS__ = () => [...undoRedoCalls];
      (window as unknown as Record<string, unknown>).__MOCK_RESET_UNDO_REDO_CALLS__ = () => {
        undoRedoCalls = [];
      };
      // Survey-credit edits are undoable for real here (the backend's
      // EditShotCredit keeps each touched shot's before-credit): one step per
      // edit_shot_credit, or per execute_batch that carries any. Other commands
      // stay untracked, so `undo` with an empty credit stack is the old no-op.
      type MockCreditStep = Array<{ shot: Record<string, unknown>; before: unknown; after: unknown }>;
      const mockCreditUndo: MockCreditStep[] = [];
      const mockCreditRedo: MockCreditStep[] = [];
      // set_station_name steps (`line:index` key, the name before and after), so
      // a rename undoes and redoes like the backend's SetStationName. Kept apart
      // from the credit steps; the specs never interleave the two.
      type MockNameStep = { key: string; before: string | undefined; after: string };
      const mockNameUndo: MockNameStep[] = [];
      const mockNameRedo: MockNameStep[] = [];
      // Set while execute_batch runs, so its credit sub-commands share one step.
      let mockCreditBatchStep: MockCreditStep | null = null;
      const mockRestoreCredit = (shot: Record<string, unknown>, credit: unknown): void => {
        if (credit === undefined) delete shot.credit;
        else shot.credit = structuredClone(credit);
      };
      // Counts native file-picker opens so a spec can prove the read-only-map guard
      // blocks Import (Ctrl+I) in Plan/Export before the picker even opens (#243).
      // Incremented inside the dialog `open` mock below (same init-script closure).
      let dialogOpenCount = 0;
      (window as unknown as Record<string, unknown>).__MOCK_GET_DIALOG_OPEN_COUNT__ = () => dialogOpenCount;
      (window as unknown as Record<string, unknown>).__MOCK_RESET_DIALOG_OPEN_COUNT__ = () => {
        dialogOpenCount = 0;
      };
      (window as unknown as Record<string, unknown>).__MOCK_SET_ORPHAN_SUGGESTIONS__ = (suggestions: unknown[]) => {
        mockOrphanPlacementSuggestions = Array.isArray(suggestions) ? [...suggestions] : [];
      };
      (window as unknown as Record<string, unknown>).__MOCK_RESET_ORPHAN_SUGGESTIONS__ = () => {
        mockOrphanPlacementSuggestions = [];
      };
      (window as unknown as Record<string, unknown>).__MOCK_SET_IMPORT_PLACEMENT_SUGGESTIONS__ = (suggestions: unknown[]) => {
        mockImportPlacementSuggestions = Array.isArray(suggestions) ? [...suggestions] : [];
      };
      (window as unknown as Record<string, unknown>).__MOCK_RESET_IMPORT_PLACEMENT_SUGGESTIONS__ = () => {
        mockImportPlacementSuggestions = [];
      };

      // Expose config override for testing config reload
      (window as unknown as Record<string, unknown>).__MOCK_SET_CONFIG_OVERRIDES__ = (overrides: MockConfigOverrides) => {
        mockConfigOverrides = overrides;
      };
      (window as unknown as Record<string, unknown>).__MOCK_RESET_CONFIG_OVERRIDES__ = () => {
        mockConfigOverrides = {};
      };

      // Store saved config for persistence testing
      let savedConfig: Record<string, unknown> | null = null;
      (window as unknown as Record<string, unknown>).__MOCK_GET_SAVED_CONFIG__ = () => savedConfig;
      (window as unknown as Record<string, unknown>).__MOCK_RESET_SAVED_CONFIG__ = () => {
        savedConfig = null;
      };

      // The built-in Esri and Mapbox credits (mirror tile_providers.rs), and
      // the tile a provider test answers with: a 1x1 PNG, as the byte array the
      // real command serializes a Vec<u8> to.
      const MOCK_ESRI_CREDIT = 'Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community';
      const MOCK_MAPBOX_LINKS = [
        { label: '© Mapbox', url: 'https://www.mapbox.com/about/maps' },
        { label: '© OpenStreetMap', url: 'https://www.openstreetmap.org/copyright' },
        { label: 'Improve this map', url: 'https://www.mapbox.com/contribute/' },
        { label: '© Maxar', url: 'https://www.maxar.com/' },
      ];
      // `imagery_presets()` as the backend answers it: each known service's
      // entry as a save stores it (`imagery_services.rs`), without a key.
      const presetTemplate = (
        id: string,
        name: string,
        url: string,
        size: number,
        attribution: string,
        extra: Record<string, string | null> = {},
      ) => ({
        id: '',
        name,
        url_template: url,
        api_key: '',
        attribution,
        tile_size: size,
        min_zoom: 0,
        max_zoom: size === 512 ? 22 : 19,
        attribution_notice: null,
        attribution_url: null,
        service_info_url: null,
        tilemap_url_template: null,
        preset: id,
        cache_enabled: true,
        ...extra,
      });
      const MOCK_IMAGERY_PRESETS = [
        {
          id: 'tomtom',
          name: 'TomTom',
          endpoint: 'https://api.tomtom.com',
          cache_header_bound: true,
          cache_limit_days: 365,
          terms_url: 'https://docs.tomtom.com/legal/terms-and-conditions/',
          key_url: 'https://developer.tomtom.com/',
          template: presetTemplate(
            'tomtom',
            'TomTom Satellite',
            'https://api.tomtom.com/maps/orbis/display/satellite/tile/{z}/{x}/{y}?apiVersion=2',
            256,
            '© TomTom, © OpenStreetMap, Satellite imagery © Vantor',
            { attribution_url: 'https://www.tomtom.com/' },
          ),
        },
        {
          id: 'esri',
          name: 'Esri',
          endpoint: 'https://ibasemaps-api.arcgis.com',
          cache_header_bound: true,
          cache_limit_days: 365,
          terms_url: 'https://www.esri.com/en-us/legal/terms/product-specific-scope-of-use',
          key_url: 'https://location.arcgis.com/',
          template: presetTemplate(
            'esri',
            'Esri World Imagery',
            'https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token={api_key}',
            256,
            MOCK_ESRI_CREDIT,
            { attribution_notice: 'Powered by Esri', attribution_url: 'https://www.esri.com' },
          ),
        },
        {
          id: 'mapbox',
          name: 'Mapbox',
          endpoint: 'https://api.mapbox.com',
          cache_header_bound: false,
          cache_limit_days: 30,
          terms_url: 'https://www.mapbox.com/legal/product-terms',
          key_url: 'https://account.mapbox.com/access-tokens/',
          template: presetTemplate(
            'mapbox',
            'Mapbox Satellite',
            'https://api.mapbox.com/styles/v1/mapbox/satellite-v9/tiles/512/{z}/{x}/{y}?access_token={api_key}',
            512,
            MOCK_MAPBOX_LINKS.map((l) => l.label).join(' '),
            { attribution_url: 'https://www.mapbox.com/about/maps' },
          ),
        },
      ];
      const MOCK_TEST_TILE_PNG = Array.from(
        atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='),
        (c) => c.charCodeAt(0),
      );

      // Data-table view state persisted via update_data_table_view, merged
      // back into get_config's panels: the frontend re-syncs its in-memory
      // config via loadConfig() after each save, so without the merge a
      // saved view change would silently revert on the next remount.
      //
      // Seeded from `window.__E2E_SEED_DATA_TABLE_VIEW__`, set by a test's OWN
      // `page.addInitScript` call registered before `setupMockedPage` (init
      // scripts run in registration order, before any app JS) - this is the
      // only way to have a seeded value present for the app's FIRST
      // `get_config` call at boot, which `update_data_table_view` (an
      // in-page IPC call, necessarily after boot) cannot reach in time.
      const mockDataTableView: Record<string, unknown> = {
        ...(((window as unknown as Record<string, unknown>).__E2E_SEED_DATA_TABLE_VIEW__ as
          | Record<string, unknown>
          | undefined) ?? {}),
      };

      // The new-line dialog's grid layout, persisted via
      // update_new_line_view. Its own store rather than more keys in
      // mockDataTableView, mirroring the Rust side where the two are separate
      // commands writing disjoint `panels` fields - a shared object would let one
      // view's partial write appear to carry the other's keys. Overlaid onto
      // get_config / reload_config alongside it, and seedable the same way via
      // `window.__E2E_SEED_NEW_LINE_VIEW__`.
      const mockNewLineView: Record<string, unknown> = {
        ...(((window as unknown as Record<string, unknown>).__E2E_SEED_NEW_LINE_VIEW__ as
          | Record<string, unknown>
          | undefined) ?? {}),
      };

      // The edit-line dialog's shot grid, persisted via
      // update_edit_line_view. Third store for the third grid, matching the
      // Rust side's three disjoint `panels` field sets.
      // The Data workspace's view (`panels.data_workspace_*`: columns, tint,
      // map pane, line headers), persisted via update_data_workspace_view and
      // overlaid onto get_config / reload_config like the stores above. Seedable
      // via `window.__E2E_SEED_DATA_WORKSPACE_VIEW__` (keys are the panels field
      // names) from a test's own init script registered before setupMockedPage.
      const mockDataWorkspaceView: Record<string, unknown> = {
        ...(((window as unknown as Record<string, unknown>).__E2E_SEED_DATA_WORKSPACE_VIEW__ as
          | Record<string, unknown>
          | undefined) ?? {}),
      };

      const mockEditLineView: Record<string, unknown> = {
        ...(((window as unknown as Record<string, unknown>).__E2E_SEED_EDIT_LINE_VIEW__ as
          | Record<string, unknown>
          | undefined) ?? {}),
      };
      // Its OWN seed, deliberately not derived from the edit-line one. The
      // production change gave the import-time grids separate `import_shots_*`
      // fields precisely so reshaping columns mid-import cannot rewrite the
      // edit-line layout; seeding both from one hook would let a regression
      // that reads or writes the wrong slice look identical to correct
      // behaviour, in the mock that exists to prove they stay apart.
      const mockImportShotsView: Record<string, unknown> = {
        ...(((window as unknown as Record<string, unknown>).__E2E_SEED_IMPORT_SHOTS_VIEW__ as
          | Record<string, unknown>
          | undefined) ?? {}),
      };

      // `map.controls.show_navigation_tools` (#409): the Pan/Zoom toolbar group is
      // hidden unless the user opts in, so the mock's config reports false and a
      // spec that needs the tools seeds `window.__E2E_SEED_SHOW_NAVIGATION_TOOLS__`
      // via its OWN `page.addInitScript` before `setupMockedPage` (see
      // `seedNavigationTools` in helpers/app.ts) - same reason as the view seeds
      // above: the toolbar reads the value from the FIRST `get_config` at boot.
      const mockShowNavigationTools =
        (window as unknown as Record<string, unknown>).__E2E_SEED_SHOW_NAVIGATION_TOOLS__ === true;

      // The `[gas]` block persisted via update_gas_config, overlaid onto
      // get_config the same way. Null until something writes it, so an untouched
      // run keeps whatever gas config get_config would otherwise return.
      let mockGasConfig: Record<string, unknown> | null = null;

      // The `[map_palette]` block persisted via update_map_palette (the depth /
      // distance colour palettes and pins), overlaid onto get_config / reload_config
      // exactly like mockGasConfig.
      let mockMapPalette: Record<string, unknown> | null = null;

      // `[people].recent` persisted via remember_people: the people last added to
      // a shot's credit, most recent first, deduped by identity, capped at 200
      // (Rust `PeopleConfig::remember`). Overlaid onto get_config / reload_config
      // like mockMapPalette. Specs may seed it with window.__MOCK_RECENT_PEOPLE__
      // (read until the first remember_people write, so an init script that runs
      // after this one still seeds it).
      const MOCK_MAX_RECENT_PEOPLE = 200;
      let mockRecentPeopleWritten: Array<{ name: string; email?: string }> | null = null;
      const mockRecentPeople = (): Array<{ name: string; email?: string }> => {
        if (mockRecentPeopleWritten) return [...mockRecentPeopleWritten];
        const seeded = (window as unknown as Record<string, unknown>).__MOCK_RECENT_PEOPLE__;
        return Array.isArray(seeded)
          ? (seeded as Array<{ name: string; email?: string }>).slice(0, MOCK_MAX_RECENT_PEOPLE)
          : [];
      };

      // Station comments set via set_station_comment, keyed
      // "lineId:stationIndex". get_project_state derives its station array
      // from the project's lines on every refresh, so comments must be
      // threaded back in from here or an edit would vanish on the next refresh.
      const mockStationComments: Record<string, string> = {};

      // Station names (the MNemo numbers a DMP import sends as `station_names`),
      // keyed "lineId:stationIndex" and threaded into get_project_state's
      // derived stations like the comments above. Filled by import_lines;
      // tests can also seed one through __MOCK_SET_STATION_NAME__. The mock
      // never reverses an imported line, so the indexes are used as sent.
      const mockStationNames: Record<string, string> = {};
      // Every station has a name (seeded from its index) and a Station ID.
      // The mock derives a stable id from the line and index (the backend
      // allocates them from a project counter); good enough for a fixture.
      const mockStationName = (lineId: number, stationIndex: number): string =>
        mockStationNames[`${lineId}:${stationIndex}`] ?? String(stationIndex);
      const mockStationId = (lineId: number, stationIndex: number): number =>
        lineId * 100_000 + stationIndex;
      // The station graph (`.stalx` v2, plan 9.2) with kept and archived
      // stations (plan 2026-11-23, RS): a merge is ONE station that two or
      // more lines pass. The mock keeps its merges as stored pairs, but
      // derives what the backend's wire shows from their union: every slot of
      // a junction lists every other slot of it in `merged_with` (transitively),
      // they share one node id (`id`), and every slot shows the KEPT station
      // (the member a merge's `keep` named, else the junction's first slot in
      // line order then index): its name and comment on every line (RS 4.1).
      // The other members are the node's records (`archived`: their own id,
      // name and line, RS 3), and a slot on a record's line is foreign
      // (`shown`: the kept Station ID with the kept line as its home line, RS
      // 6). A loop closure with an `archived` end shows the kept end's
      // identity on the archived end's slots, with the loop mark (RS 5).
      // `station_merges` goes out as star pairs from the first slot.
      const mockSlotKey = (ref: MockStationRef): string => `${ref.line_id}:${ref.station_index}`;
      const mockJunctions = (
        lines: ReadonlyArray<{ id: number }>,
        merges: ReadonlyArray<{ station_a: MockStationRef; station_b: MockStationRef }>,
      ): Map<string, MockStationRef[]> => {
        const parent = new Map<string, string>();
        const refOf = new Map<string, MockStationRef>();
        const root = (k: string): string => {
          let r = k;
          while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
          return r;
        };
        for (const m of merges) {
          const a = mockSlotKey(m.station_a);
          const b = mockSlotKey(m.station_b);
          refOf.set(a, { line_id: m.station_a.line_id, station_index: m.station_a.station_index });
          refOf.set(b, { line_id: m.station_b.line_id, station_index: m.station_b.station_index });
          const ra = root(a);
          const rb = root(b);
          if (ra !== rb) parent.set(rb, ra);
        }
        const order = new Map<number, number>();
        lines.forEach((line, i) => order.set(line.id, i));
        const groups = new Map<string, MockStationRef[]>();
        for (const [k, ref] of refOf) {
          const r = root(k);
          const members = groups.get(r) ?? [];
          members.push(ref);
          groups.set(r, members);
        }
        const bySlot = new Map<string, MockStationRef[]>();
        for (const members of groups.values()) {
          if (members.length < 2) continue;
          members.sort(
            (x, y) =>
              (order.get(x.line_id) ?? Number.MAX_SAFE_INTEGER) -
                (order.get(y.line_id) ?? Number.MAX_SAFE_INTEGER) ||
              x.line_id - y.line_id ||
              x.station_index - y.station_index,
          );
          for (const m of members) bySlot.set(mockSlotKey(m), members);
        }
        return bySlot;
      };
      // Slots a merge's `keep` named (RS 4.1): the kept member of its junction.
      const mockKeptSlots = new Set<string>();
      // RS-FX4: the member each archived member was archived under, when a
      // later merge archived its junction whole (its `into`); absent for a
      // member archived under the junction's kept station.
      const mockRecordOwner = new Map<string, string>();
      /** The owner of `ref` among `members` (its `into`), if it has one there
       *  that is not the junction's kept member. */
      const mockOwnerIn = (
        members: ReadonlyArray<MockStationRef>,
        kept: MockStationRef,
        ref: MockStationRef,
      ): MockStationRef | undefined => {
        const owner = mockRecordOwner.get(mockSlotKey(ref));
        if (owner === undefined || owner === mockSlotKey(kept)) return undefined;
        return members.find((m) => mockSlotKey(m) === owner);
      };
      /** The member under the junction's kept station whose subtree holds
       *  `ref` (the station a Detach of `ref`'s line gives back, RS-FX4). */
      const mockRecordTop = (
        members: ReadonlyArray<MockStationRef>,
        kept: MockStationRef,
        ref: MockStationRef,
      ): MockStationRef => {
        let top = ref;
        const seen = new Set<string>([mockSlotKey(ref)]);
        for (let owner = mockOwnerIn(members, kept, top); owner; owner = mockOwnerIn(members, kept, top)) {
          if (seen.has(mockSlotKey(owner))) break;
          seen.add(mockSlotKey(owner));
          top = owner;
        }
        return top;
      };
      /** `top` and every member archived under it, in junction order. */
      const mockSubtree = (
        members: ReadonlyArray<MockStationRef>,
        kept: MockStationRef,
        top: MockStationRef,
      ): MockStationRef[] =>
        members.filter(
          (m) => mockSlotKey(m) !== mockSlotKey(kept) && mockSlotKey(mockRecordTop(members, kept, m)) === mockSlotKey(top),
        );
      type MockShown = {
        id: number;
        home_line?: number;
        foreign: boolean;
        loop_end: boolean;
        loop_closure?: bigint;
      };
      type MockRecord = { id: number; name: string; comment?: string; into?: number; lines: number[] };
      type MockArchivedClosure = {
        id: bigint;
        station_a: MockStationRef;
        station_b: MockStationRef;
        archived?: { end: 'a' | 'b' };
      };
      /** The kept member of `ref`'s junction (RS 4.1), `ref` off a junction. */
      const mockKeptOf = (junctions: Map<string, MockStationRef[]>, ref: MockStationRef): MockStationRef => {
        const members = junctions.get(mockSlotKey(ref));
        if (!members) return ref;
        return members.find((m) => mockKeptSlots.has(mockSlotKey(m))) ?? members[0]!;
      };
      /** The identity a node shows without closures: its kept member's. */
      const mockNodeIdentity = (
        junctions: Map<string, MockStationRef[]>,
        ref: MockStationRef,
      ): { kept: MockStationRef; id: number; name: string; comment: string | undefined } => {
        const kept = mockKeptOf(junctions, ref);
        const members = junctions.get(mockSlotKey(ref)) ?? [ref];
        // One comment per junction: the kept member's, else (a seeded comment
        // stored on another slot) the first member's that has one.
        let comment = mockStationComments[mockSlotKey(kept)];
        for (const m of members) {
          if (comment !== undefined) break;
          comment = mockStationComments[mockSlotKey(m)];
        }
        return {
          kept,
          id: mockStationId(kept.line_id, kept.station_index),
          name: mockStationName(kept.line_id, kept.station_index),
          comment,
        };
      };
      /** What a slot shows on the wire (RS 6): its junction's other slots, the
       *  node id, the shown identity's name and comment, the node's records
       *  and, on a foreign slot or a loop end, the shown slot. */
      const mockSlotIdentity = (
        junctions: Map<string, MockStationRef[]>,
        ref: MockStationRef,
        closures: ReadonlyArray<MockArchivedClosure> = [],
      ): {
        merged_with: MockStationRef[];
        id: number;
        name: string;
        comment: string | undefined;
        archived: MockRecord[] | undefined;
        shown: MockShown | undefined;
      } => {
        const members = junctions.get(mockSlotKey(ref));
        const node = mockNodeIdentity(junctions, ref);
        const others = members
          ? members.filter((m) => m.line_id !== ref.line_id || m.station_index !== ref.station_index)
          : [];
        const records = (members ?? [])
          .filter((m) => mockSlotKey(m) !== mockSlotKey(node.kept))
          .map((m) => {
            const owner = mockOwnerIn(members ?? [], node.kept, m);
            return {
              id: mockStationId(m.line_id, m.station_index),
              name: mockStationName(m.line_id, m.station_index),
              ...(owner ? { into: mockStationId(owner.line_id, owner.station_index) } : {}),
              lines: [m.line_id],
            };
          });
        let name = node.name;
        let comment = node.comment;
        let shown: MockShown | undefined =
          ref.line_id !== node.kept.line_id
            ? { id: node.id, home_line: node.kept.line_id, foreign: true, loop_end: false }
            : undefined;
        // A closure archiving this node shows its kept end's identity here.
        const inNode = new Set((members ?? [ref]).map(mockSlotKey));
        for (const closure of closures) {
          const end = closure.archived?.end;
          if (end === undefined) continue;
          const archivedEnd = end === 'a' ? closure.station_a : closure.station_b;
          const keptEnd = end === 'a' ? closure.station_b : closure.station_a;
          if (!inNode.has(mockSlotKey(archivedEnd))) continue;
          const kept = mockNodeIdentity(junctions, keptEnd);
          const keptLines = new Set((junctions.get(mockSlotKey(keptEnd)) ?? [keptEnd]).map((m) => m.line_id));
          name = kept.name;
          comment = kept.comment;
          shown = {
            id: kept.id,
            home_line: kept.kept.line_id,
            foreign: !keptLines.has(ref.line_id),
            loop_end: true,
            loop_closure: closure.id,
          };
          break;
        }
        return {
          merged_with: others.map((m) => ({ line_id: m.line_id, station_index: m.station_index })),
          id: node.id,
          name,
          comment,
          // Absent when none, as the backend omits the keys.
          archived: records.length > 0 ? records : undefined,
          shown,
        };
      };
      /** The kept member's slot of the station a Station ID names (a merge's
       *  `keep`, a rename's target), among `candidates`. */
      const mockSlotOfId = (
        junctions: Map<string, MockStationRef[]>,
        candidates: ReadonlyArray<MockStationRef>,
        id: number,
      ): MockStationRef | undefined => {
        for (const ref of candidates) {
          const node = mockNodeIdentity(junctions, ref);
          if (node.id === id) return node.kept;
          if (mockStationId(ref.line_id, ref.station_index) === id) return ref;
        }
        return undefined;
      };
      /** Apply a dialog's renames (RS 4.1 step 6): each renames the station
       *  with that Station ID, wherever it is a slot's own. */
      const mockApplyRenames = (renames: unknown): void => {
        if (!Array.isArray(renames)) return;
        const lines = (currentProject?.lines ?? []) as Array<{ id: number; shots?: unknown[] }>;
        for (const rename of renames as Array<{ station_id?: number; name?: string }>) {
          if (typeof rename?.station_id !== 'number' || typeof rename.name !== 'string') continue;
          for (const line of lines) {
            for (let i = 0; i <= (line.shots?.length ?? 0); i++) {
              if (mockStationId(line.id, i) === rename.station_id) {
                mockStationNames[`${line.id}:${i}`] = rename.name;
              }
            }
          }
        }
      };
      /** The first collision `renames` leaves unanswered (RS 4.1 step 6): a
       *  command given renames refuses one with `NameTaken`, as the backend
       *  does; without renames rule L letters it. A collision is answered by
       *  a rename of either of its two stations. */
      const mockUnanswered = (
        collisions: ReadonlyArray<{
          line_id: number;
          name: string;
          letter: { station: { id: number } };
          alternative: { station: { id: number } };
        }>,
        renames: unknown,
      ): string | null => {
        if (!Array.isArray(renames)) return null;
        const renamed = new Set(
          (renames as Array<{ station_id?: number }>).map((r) => r?.station_id).filter((id) => typeof id === 'number'),
        );
        const open = collisions.find((c) => !renamed.has(c.letter.station.id) && !renamed.has(c.alternative.station.id));
        return open ? `Line ${open.line_id} would show two stations named ${JSON.stringify(open.name)}; rename one of them` : null;
      };
      type MockIdentity = { id: number; name: string; comment?: string; home_line?: number };
      /** A node's shown identity as a preview names it (RS 7). */
      const mockIdentityOf = (junctions: Map<string, MockStationRef[]>, ref: MockStationRef): MockIdentity => {
        const node = mockNodeIdentity(junctions, ref);
        return {
          id: node.id,
          name: node.name,
          ...(node.comment !== undefined ? { comment: node.comment } : {}),
          home_line: node.kept.line_id,
        };
      };
      /** The name collisions (N8) a station shown anew makes on `lines`, the
       *  lines it is NATIVE on afterwards (RS-FX5: a foreign slot or a loop
       *  end counts for no name uniqueness): each other station a native slot
       *  there shows by its name, with the dialog's two answers. Rule L
       *  letters the one shown on fewer lines, on a tie the one new on the
       *  line (`letterNew`): a merge's kept station is on more lines than a
       *  plain station, a restored station is new on its line. */
      const mockCollisions = (
        junctions: Map<string, MockStationRef[]>,
        closures: ReadonlyArray<MockArchivedClosure>,
        shownAnew: MockIdentity,
        lines: ReadonlyArray<number>,
        exceptKeys: ReadonlySet<string>,
        letterNew: boolean,
      ) => {
        const out: Array<{
          line_id: number;
          name: string;
          letter: { station: MockIdentity; to: string };
          alternative: { station: MockIdentity; to: string };
        }> = [];
        const projectLines = (currentProject?.lines ?? []) as Array<{ id: number; shots?: unknown[] }>;
        for (const lineId of new Set(lines)) {
          const line = projectLines.find((l) => l.id === lineId);
          if (!line) continue;
          for (let i = 0; i <= (line.shots?.length ?? 0); i++) {
            const ref = { line_id: lineId, station_index: i };
            if (exceptKeys.has(mockSlotKey(ref))) continue;
            const slot = mockSlotIdentity(junctions, ref, closures);
            // A dotted slot (foreign or a loop end) never collides.
            if (slot.shown !== undefined) continue;
            if (slot.name !== shownAnew.name || slot.id === shownAnew.id) continue;
            const other: MockIdentity = { id: slot.id, name: slot.name, home_line: lineId };
            const anew = { station: shownAnew, to: `${shownAnew.name}a` };
            const lettered = { station: other, to: `${slot.name}a` };
            out.push({
              line_id: lineId,
              name: slot.name,
              letter: letterNew ? anew : lettered,
              alternative: letterNew ? lettered : anew,
            });
          }
        }
        return out;
      };
      /** The names a line will show twice after a merge (RS-FX6, P2-6): on
       *  each line that shows the kept station through a foreign slot, a
       *  native slot already named like it keeps its name (RS-FX5), and the
       *  line then shows that name twice. */
      const mockRepeats = (
        junctions: Map<string, MockStationRef[]>,
        closures: ReadonlyArray<MockArchivedClosure>,
        kept: MockIdentity,
        lines: ReadonlyArray<number>,
        exceptKeys: ReadonlySet<string>,
      ) => {
        const out: Array<{
          line_id: number;
          name: string;
          station: MockIdentity;
          shown: MockIdentity;
          loop_end: boolean;
        }> = [];
        const projectLines = (currentProject?.lines ?? []) as Array<{ id: number; shots?: unknown[] }>;
        for (const lineId of new Set(lines)) {
          const line = projectLines.find((l) => l.id === lineId);
          if (!line) continue;
          for (let i = 0; i <= (line.shots?.length ?? 0); i++) {
            const ref = { line_id: lineId, station_index: i };
            if (exceptKeys.has(mockSlotKey(ref))) continue;
            const slot = mockSlotIdentity(junctions, ref, closures);
            if (slot.shown !== undefined) continue;
            if (slot.name !== kept.name || slot.id === kept.id) continue;
            out.push({
              line_id: lineId,
              name: slot.name,
              station: { id: slot.id, name: slot.name, home_line: lineId },
              shown: kept,
              loop_end: false,
            });
          }
        }
        return out;
      };
      /** `check_merge_connectivity`'s merge preview (RS 4.1, 7): both stations
       *  as keep candidates, the default (the one a merge without `keep`
       *  keeps: the first slot in line order), and per keep the lines that
       *  show the kept name, the station archived and the collisions. The
       *  kept name is shown anew on the other station's lines through
       *  foreign slots (RS-FX5), so a collision is listed only on a line the
       *  kept station is native on afterwards: its kept member's (the mock's
       *  foreign rule), which a same-line merge alone can share. */
      const mockMergePreview = (a: MockStationRef, b: MockStationRef) => {
        const lines = (currentProject?.lines ?? []) as Array<{ id: number }>;
        const junctions = mockJunctions(
          lines,
          (currentProject?.station_merges ?? []) as Array<{ station_a: MockStationRef; station_b: MockStationRef }>,
        );
        const closures = (currentProject?.loop_closures ?? []) as MockArchivedClosure[];
        const order = new Map<number, number>();
        lines.forEach((line, i) => order.set(line.id, i));
        const membersOf = (ref: MockStationRef) => junctions.get(mockSlotKey(ref)) ?? [ref];
        const rank = (ref: MockStationRef) => [order.get(ref.line_id) ?? Number.MAX_SAFE_INTEGER, ref.station_index];
        const first = (refs: MockStationRef[]) =>
          [...refs].sort((x, y) => rank(x)[0]! - rank(y)[0]! || rank(x)[1]! - rank(y)[1]!)[0]!;
        const union = [...membersOf(a), ...membersOf(b)];
        const unionKeys = new Set(union.map(mockSlotKey));
        const [ia, ib] = [mockIdentityOf(junctions, a), mockIdentityOf(junctions, b)];
        const defaultIdentity = membersOf(a).some((m) => mockSlotKey(m) === mockSlotKey(first(union))) ? ia : ib;
        const keep = (keptRef: MockStationRef, kept: MockIdentity, otherRef: MockStationRef, other: MockIdentity) => {
          const renamed = [...new Set(membersOf(otherRef).map((m) => m.line_id))];
          const nativeLine = mockKeptOf(junctions, keptRef).line_id;
          return {
            keep: kept.id,
            renamed_lines: renamed,
            collisions: mockCollisions(
              junctions,
              closures,
              kept,
              renamed.filter((l) => l === nativeLine),
              unionKeys,
              false,
            ),
            hidden: other,
            // The mock's merges run no promotion: nothing else is hidden.
            comments_hidden: [],
            repeats: mockRepeats(
              junctions,
              closures,
              kept,
              renamed.filter((l) => l !== nativeLine),
              unionKeys,
            ),
          };
        };
        return {
          moving_line_ids: [a.line_id],
          shift_m: 0,
          joins: b,
          junctions: [],
          candidates: [
            { station: a, identity: ia, holds_datum: false },
            { station: b, identity: ib, holds_datum: false },
          ],
          default_keep: defaultIdentity.id,
          keeps: [keep(a, ia, b, ib), keep(b, ib, a, ia)],
        };
      };
      /** The wire's `station_merges`: star pairs from each junction's first slot,
       *  stamped with the project's creation time (`merged_at`, plan W4). */
      const mockStarMerges = (
        junctions: Map<string, MockStationRef[]>,
        createdAt: string | undefined,
      ): Array<{ station_a: MockStationRef; station_b: MockStationRef; merged_at: string }> => {
        const seen = new Set<MockStationRef[]>();
        const pairs: Array<{ station_a: MockStationRef; station_b: MockStationRef; merged_at: string }> = [];
        for (const members of junctions.values()) {
          if (seen.has(members)) continue;
          seen.add(members);
          const [first, ...rest] = members;
          for (const m of rest) {
            pairs.push({
              station_a: { ...first! },
              station_b: { ...m },
              merged_at: createdAt ?? new Date(0).toISOString(),
            });
          }
        }
        return pairs;
      };
      type MockClosureRef = {
        closure_id: bigint;
        station_ref: MockStationRef;
        via_station: MockStationRef | null;
        is_transitive: boolean;
      };
      /** Every slot's `closures_with`, by the backend's rule
       *  (`survey/wire/stations.rs`), keyed "lineId:stationIndex": a closure
       *  lists its far end directly on the end's own slot and transitively
       *  (via that slot) on the end station's other slots, plus the far
       *  station's other slots (via the far end); then a slot with two or more
       *  direct closures lets each of its partners see the others, via it,
       *  under the id of the closure that reaches the far one (the
       *  "closure-chain" entries the move tools must not follow, plan D15). */
      const mockClosureRefs = (
        junctions: Map<string, MockStationRef[]>,
        closures: ReadonlyArray<{ id: bigint; station_a: MockStationRef; station_b: MockStationRef }>,
      ): Map<string, MockClosureRef[]> => {
        const sameSlot = (a: MockStationRef, b: MockStationRef): boolean =>
          a.line_id === b.line_id && a.station_index === b.station_index;
        const slotsOf = (ref: MockStationRef): MockStationRef[] =>
          junctions.get(mockSlotKey(ref)) ?? [ref];
        const copy = (ref: MockStationRef): MockStationRef => ({
          line_id: ref.line_id,
          station_index: ref.station_index,
        });
        const out = new Map<string, MockClosureRef[]>();
        const push = (at: MockStationRef, entry: MockClosureRef): void => {
          const key = mockSlotKey(at);
          const list = out.get(key) ?? [];
          list.push(entry);
          out.set(key, list);
        };
        for (const closure of closures) {
          // Both ends on one station: the backend lists nothing.
          if (slotsOf(closure.station_a).some((s) => sameSlot(s, closure.station_b))) continue;
          for (const [nearRef, farRef] of [
            [closure.station_a, closure.station_b],
            [closure.station_b, closure.station_a],
          ] as const) {
            for (const slot of slotsOf(nearRef)) {
              const via = sameSlot(slot, nearRef) ? null : copy(nearRef);
              push(slot, {
                closure_id: closure.id,
                station_ref: copy(farRef),
                via_station: via,
                is_transitive: via !== null,
              });
              for (const member of slotsOf(farRef)) {
                if (sameSlot(member, farRef)) continue;
                push(slot, {
                  closure_id: closure.id,
                  station_ref: copy(member),
                  via_station: copy(farRef),
                  is_transitive: true,
                });
              }
            }
          }
        }
        const chained: Array<[MockStationRef, MockClosureRef]> = [];
        for (const [key, list] of out) {
          const direct = list.filter((r) => !r.is_transitive);
          if (direct.length < 2) continue;
          const [lineId, stationIndex] = key.split(':').map(Number);
          const shared = { line_id: lineId!, station_index: stationIndex! };
          for (const [i, a] of direct.entries()) {
            for (const [j, b] of direct.entries()) {
              if (i === j || sameSlot(a.station_ref, b.station_ref)) continue;
              chained.push([
                a.station_ref,
                {
                  closure_id: b.closure_id,
                  station_ref: copy(b.station_ref),
                  via_station: copy(shared),
                  is_transitive: true,
                },
              ]);
            }
          }
        }
        for (const [slot, entry] of chained) {
          const list = out.get(mockSlotKey(slot)) ?? [];
          const known = list.some(
            (r) =>
              sameSlot(r.station_ref, entry.station_ref) &&
              r.via_station !== null &&
              entry.via_station !== null &&
              sameSlot(r.via_station, entry.via_station),
          );
          if (!known) {
            list.push(entry);
            out.set(mockSlotKey(slot), list);
          }
        }
        return out;
      };
      /** Every slot of the junction `ref` is on (itself when it is on no other line). */
      const mockJunctionSlots = (ref: MockStationRef): MockStationRef[] => {
        const merges = (currentProject?.station_merges ?? []) as Array<{
          station_a: MockStationRef;
          station_b: MockStationRef;
        }>;
        const lines = (currentProject?.lines ?? []) as Array<{ id: number }>;
        return mockJunctions(lines, merges).get(mockSlotKey(ref)) ?? [ref];
      };
      /**
       * What deleting shots `firstId..=lastId` of a line does, per choice, as
       * the backend's dry runs shape it, on the mock's own layout (a station
       * every 10 m, due east). Datums, comments, depths and blocked gaps are
       * the backend's to work out: a spec that needs them overrides the answer.
       */
      const mockDeleteOutcomes = (lineId: number, firstId: number, lastId: number) => {
        const lines = (currentProject?.lines ?? []) as Array<{ id: number; shots: Array<{ id: number }> }>;
        const shots = lines.find((l) => l.id === lineId)?.shots ?? [];
        const ends = [firstId, lastId].map((id) => shots.findIndex((s) => s.id === id)).sort((a, b) => a - b);
        const [start, end] = ends as [number, number];
        if (start < 0) throw new Error('That shot no longer exists.');
        const total = shots.length;
        const slot = (index: number): MockStationRef => ({ line_id: lineId, station_index: index });
        const closures = (currentProject?.loop_closures ?? []) as Array<{
          id: bigint;
          station_a: MockStationRef;
          station_b: MockStationRef;
        }>;
        /** The outcome of taking stations `from..=to` off the line. */
        const leaving = (from: number, to: number) => {
          const removed = Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => slot(from + i));
          const goes = (ref: MockStationRef) => removed.some((r) => mockSlotKey(r) === mockSlotKey(ref));
          return {
            removed_stations: removed,
            moves: [] as unknown[],
            depth_changes: [],
            removed_merges: removed.flatMap((a) =>
              mockJunctionSlots(a).filter((b) => b.line_id !== lineId).map((b) => ({ station_a: a, station_b: b })),
            ),
            removed_closures: closures
              .filter((c) => goes(c.station_a) || goes(c.station_b))
              .map((c) => ({ closure_id: c.id, station_a: c.station_a, station_b: c.station_b })),
            closures_across_one_shot: [],
            closure_to_merge: [],
            removed_datums: [],
            removed_comments: [],
          };
        };
        const [atStart, atEnd] = [start === 0, end === total - 1];
        const kind = atStart && atEnd ? 'whole_line' : atStart ? 'prefix' : atEnd ? 'suffix' : 'interior';
        const place = { line_id: lineId, start_pos: start, end_pos: end, kind };
        const shift =
          kind === 'prefix' ? leaving(0, end) : kind === 'suffix' ? leaving(start + 1, total) : leaving(start + 1, end + 1);
        if (kind === 'interior') {
          shift.moves.push({
            east_m: -10 * (end - start + 1),
            north_m: 0,
            stations: [{ line_id: lineId, first: end + 2, last: total }],
          });
        }
        return {
          place,
          impact: {
            ...(kind === 'whole_line' ? {} : { shift }),
            ...(kind === 'interior' ? { split: leaving(start + 1, end) } : {}),
            shift_blocked: false,
            shift_blocked_reasons: [],
          },
        };
      };
      /** Detach `ref`'s line from its junction (plan 5.2). When `ref` is an
       *  archived member, the member it was archived under that sits under
       *  the junction's kept station comes back with every member under it,
       *  as one station of their own (RS-FX4: the former junction whole).
       *  When `ref` is the junction's kept member, the other lines come off
       *  together onto the member `restKeep` picks among those directly
       *  under the kept station (RS 4.2 case 2; default: the first, as
       *  `preview_detach_line` says), which the backend refuses when it is
       *  not one of them (`InvalidKeep`); otherwise `restKeep` is ignored, as
       *  the backend does. Each side stays ONE station (stored again as a
       *  star). Returns the refusal, or null. */
      const mockDetachSlot = (ref: MockStationRef, restKeep?: unknown): string | null => {
        if (!currentProject) return 'No project open';
        const merges = currentProject.station_merges as Array<{
          station_a: MockStationRef;
          station_b: MockStationRef;
        }>;
        const lines = currentProject.lines as Array<{ id: number }>;
        const junctions = mockJunctions(lines, merges);
        const members = junctions.get(mockSlotKey(ref));
        if (!members) return null;
        const kept = mockKeptOf(junctions, ref);
        let off: MockStationRef[];
        let offKept: MockStationRef;
        if (mockSlotKey(kept) === mockSlotKey(ref)) {
          const rest = members.filter((m) => mockSlotKey(m) !== mockSlotKey(ref));
          const choices = rest.filter((m) => mockOwnerIn(members, kept, m) === undefined);
          const pick =
            restKeep === undefined || restKeep === null
              ? choices[0]
              : choices.find((m) => mockStationId(m.line_id, m.station_index) === restKeep);
          if (!pick) return `Station ${String(restKeep)} is not one this can keep`;
          off = rest;
          offKept = pick;
        } else {
          offKept = mockRecordTop(members, kept, ref);
          off = mockSubtree(members, kept, offKept);
        }
        // The members under the station that comes back are its own records
        // now (their `into` unset).
        for (const m of off) {
          if (mockRecordOwner.get(mockSlotKey(m)) === mockSlotKey(offKept)) mockRecordOwner.delete(mockSlotKey(m));
        }
        mockRecordOwner.delete(mockSlotKey(offKept));
        for (const m of off) mockKeptSlots.delete(mockSlotKey(m));
        mockKeptSlots.add(mockSlotKey(offKept));
        const offKeys = new Set(off.map(mockSlotKey));
        const stay = members.filter((m) => !offKeys.has(mockSlotKey(m)));
        const inGroup = new Set(members.map(mockSlotKey));
        const others = merges.filter(
          (m) => !inGroup.has(mockSlotKey(m.station_a)) && !inGroup.has(mockSlotKey(m.station_b)),
        );
        const star = (group: MockStationRef[], hub: MockStationRef) => {
          for (const m of group) {
            if (mockSlotKey(m) !== mockSlotKey(hub)) others.push({ station_a: { ...hub }, station_b: { ...m } });
          }
        };
        star(off, offKept);
        if (stay.length > 0) star(stay, stay.find((m) => mockSlotKey(m) === mockSlotKey(kept)) ?? stay[0]!);
        currentProject.station_merges = others;
        return null;
      };
      /** The slots of the node `ref` is on (its junction's, else itself). */
      const mockNodeSlots = (junctions: Map<string, MockStationRef[]>, ref: MockStationRef): MockStationRef[] =>
        junctions.get(mockSlotKey(ref)) ?? [ref];
      /** `preview_loop_closure` (RS 5.2): both ends, which may be kept and
       *  why rule K's may not (C1: the other end is already archived by a
       *  closure; C2: the kept end already shows the other end), the default
       *  and what each choice hides and repeats. Rule K is the mock's
       *  simplification: the first end. The archived end becomes a loop end,
       *  which counts for no name uniqueness (RS-FX5), so no option lists a
       *  collision (the wire's `ClosureKeepPreview` has no such field). */
      const mockClosureNaming = (stationA: MockStationRef, stationB: MockStationRef) => {
        const junctions = mockJunctions(
          (currentProject?.lines ?? []) as Array<{ id: number }>,
          (currentProject?.station_merges ?? []) as Array<{ station_a: MockStationRef; station_b: MockStationRef }>,
        );
        const closures = (currentProject?.loop_closures ?? []) as MockArchivedClosure[];
        const archivedKeys = new Set<string>();
        for (const c of closures) {
          if (!c.archived) continue;
          const end = c.archived.end === 'a' ? c.station_a : c.station_b;
          for (const m of mockNodeSlots(junctions, end)) archivedKeys.add(mockSlotKey(m));
        }
        const own = (ref: MockStationRef): MockIdentity => {
          const node = mockNodeIdentity(junctions, ref);
          return { id: node.id, name: node.name, home_line: node.kept.line_id };
        };
        const shownOf = (ref: MockStationRef): MockIdentity => {
          const slot = mockSlotIdentity(junctions, ref, closures);
          return slot.shown?.loop_end
            ? { id: slot.shown.id, name: slot.name, home_line: slot.shown.home_line ?? ref.line_id }
            : own(ref);
        };
        const refusal = (keep: MockStationRef, other: MockStationRef) =>
          mockNodeSlots(junctions, other).some((m) => archivedKeys.has(mockSlotKey(m)))
            ? ('other_end_archived' as const)
            : shownOf(keep).id === own(other).id
              ? ('kept_shows_other_end' as const)
              : undefined;
        const [a, b] = [own(stationA), own(stationB)];
        const end = (ref: MockStationRef, identity: MockIdentity) => {
          const shown = shownOf(ref);
          return { station: ref, identity, ...(shown.id !== identity.id ? { shown_as: shown } : {}), holds_datum: false };
        };
        const choice = (keepRef: MockStationRef, otherRef: MockStationRef, other: MockIdentity) => {
          const lines = [...new Set(mockNodeSlots(junctions, otherRef).map((m) => m.line_id))];
          return { keep: own(keepRef).id, hidden: other, renamed_lines: lines };
        };
        const ruleKRefused = refusal(stationA, stationB);
        const allowed = [
          ...(ruleKRefused === undefined ? [{ id: a.id, option: choice(stationA, stationB, b) }] : []),
          ...(refusal(stationB, stationA) === undefined ? [{ id: b.id, option: choice(stationB, stationA, a) }] : []),
        ];
        return {
          ends: [end(stationA, a), end(stationB, b)],
          allowed: allowed.map((x) => x.id),
          rule_k: a.id,
          ...(ruleKRefused !== undefined ? { rule_k_refused: ruleKRefused } : { default_keep: a.id }),
          options: [...allowed.map((x) => x.option), { renamed_lines: [] }],
        };
      };
      /** `preview_remove_loop_closure` (RS 5.3): what comes back (the
       *  archived end's own station) and on which slot; its name is shown
       *  anew on its lines, so a name a native slot shows another station by
       *  collides on a line it is native on (RS-FX5: its node's kept
       *  member's line in the mock; the dotted slots elsewhere never do),
       *  and rule L letters the station that comes back (new on the line). */
      const mockRemovalNaming = (closure: {
        id: bigint;
        station_a: MockStationRef;
        station_b: MockStationRef;
        archived?: { end: 'a' | 'b'; station: MockIdentity; shown_as: MockIdentity };
      }) => {
        const archive = closure.archived;
        if (!archive) return { closure_id: closure.id, renamed_lines: [], collisions: [] };
        const junctions = mockJunctions(
          (currentProject?.lines ?? []) as Array<{ id: number }>,
          (currentProject?.station_merges ?? []) as Array<{ station_a: MockStationRef; station_b: MockStationRef }>,
        );
        const others = ((currentProject?.loop_closures ?? []) as MockArchivedClosure[]).filter((c) => c.id !== closure.id);
        const slot = archive.end === 'a' ? closure.station_a : closure.station_b;
        const slots = mockNodeSlots(junctions, slot);
        const lines = [...new Set(slots.map((m) => m.line_id))];
        const nativeLine = mockKeptOf(junctions, slot).line_id;
        return {
          closure_id: closure.id,
          archived_slot: slot,
          comes_back: archive.station,
          shown_as: archive.shown_as,
          renamed_lines: lines,
          collisions: mockCollisions(
            junctions,
            others,
            archive.station,
            lines.filter((l) => l === nativeLine),
            new Set(slots.map(mockSlotKey)),
            true,
          ),
        };
      };
      /** `preview_detach_line` (UX-4, I-1, RS 4.2). Every member of a mock
       *  junction but its kept one is a record naming its line, so such a
       *  line gets its own station back; the kept member's line keeps the
       *  junction, and the other lines come off together onto the record
       *  `restKeep` picks (default: the next member). The detach commands
       *  check their renames against the same collisions. */
      const mockDetachPreview = (
        stationRef: MockStationRef | undefined,
        lineId: number,
        restKeep: unknown,
      ) => {
        const lines = (currentProject?.lines ?? []) as Array<{ id: number }>;
        const junctions = mockJunctions(
          lines,
          (currentProject?.station_merges ?? []) as Array<{ station_a: MockStationRef; station_b: MockStationRef }>,
        );
        const members = stationRef ? junctions.get(mockSlotKey(stationRef)) : undefined;
        const slot = members?.find((m) => m.line_id === lineId);
        if (!members || !slot) return { success: false, error: 'Stations are not directly merged' };
        const rep = mockKeptOf(junctions, slot);
        const kept = slot === rep;
        const others = members.filter((m) => m !== rep);
        // Case 2's choices: the members directly under the kept station.
        const choices = others.filter((m) => mockOwnerIn(members, rep, m) === undefined);
        const picked =
          restKeep === undefined || restKeep === null
            ? choices[0]
            : choices.find((m) => mockStationId(m.line_id, m.station_index) === restKeep);
        // A pick that is not one of the remaining lines' records refuses
        // (`InvalidKeep`), as the backend's does.
        if (kept && !picked) return { success: false, error: `Station ${String(restKeep)} is not one this can keep` };
        // Case 1 gives back the member the slot's was archived under, with
        // every member under it (RS-FX4).
        const back = kept ? picked! : mockRecordTop(members, rep, slot);
        // What every line ends up with (V-1): the lines that come off
        // (the slot's and those of the station it comes back with, or with
        // `kept` every other one, together on the chosen record's station)
        // and the lines that stay on the kept station; each shows the
        // station it is on by that station's name.
        const offLines = kept ? others : mockSubtree(members, rep, back);
        const stayLines = members.filter((m) => !offLines.includes(m));
        const result = (m: MockStationRef, comesOff: boolean) => {
          const group = comesOff ? offLines : stayLines;
          const on = comesOff ? back : rep;
          return {
            line_id: m.line_id,
            name: mockStationName(on.line_id, on.station_index),
            station_id: mockStationId(on.line_id, on.station_index),
            comes_off: comesOff,
            joined_with: group.filter((o) => o !== m).map((o) => o.line_id),
          };
        };
        const comment = mockStationComments[mockSlotKey(back)];
        const record = (m: MockStationRef) => ({
          id: mockStationId(m.line_id, m.station_index),
          name: mockStationName(m.line_id, m.station_index),
          home_line: m.line_id,
        });
        // The station that comes back is shown anew on the lines that come
        // off; it is native on its own line only (the others come off with
        // it as records, foreign slots), so a name a native slot of that
        // line shows another station by collides (N8, RS-FX5), and rule L
        // letters the station new on the line.
        const collisions = mockCollisions(
          junctions,
          (currentProject?.loop_closures ?? []) as MockArchivedClosure[],
          record(back),
          offLines.filter((m) => m.line_id === back.line_id).map((m) => m.line_id),
          new Set(offLines.map(mockSlotKey)),
          true,
        );
        return {
          name: mockStationName(back.line_id, back.station_index),
          station_id: mockStationId(back.line_id, back.station_index),
          restored: true,
          kept,
          lines: members.map((m) => result(m, offLines.includes(m))),
          ...(comment !== undefined ? { comment } : {}),
          together: kept ? [] : offLines.filter((m) => m !== slot).map((m) => m.line_id),
          rest_choices: kept && choices.length > 1 ? choices.map(record) : [],
          ...(kept && choices.length > 1 ? { rest_default: record(choices[0]!).id } : {}),
          collisions,
          // No promotion and no closure end moves in the mock.
          shown_elsewhere: [],
          comments_hidden: [],
        };
      };
      /** The project as the wire sends it: `station_merges` derived as star
       *  pairs (the stored pairs stay the mock's own bookkeeping). */
      const withWireMerges = <
        P extends { lines?: unknown[]; station_merges?: unknown[]; created_at?: string } | null,
      >(
        project: P,
      ): P => {
        if (!project) return project;
        const junctions = mockJunctions(
          (project.lines ?? []) as Array<{ id: number }>,
          (project.station_merges ?? []) as Array<{ station_a: MockStationRef; station_b: MockStationRef }>,
        );
        return { ...project, station_merges: mockStarMerges(junctions, project.created_at) };
      };
      (window as unknown as Record<string, unknown>).__MOCK_SET_STATION_NAME__ = (
        lineId: number,
        stationIndex: number,
        name: string | null,
      ) => {
        const key = `${lineId}:${stationIndex}`;
        if (name === null) delete mockStationNames[key];
        else mockStationNames[key] = name;
      };
      // The backend derives `is_aligned` from the geometry (a snap or a tie is
      // aligned); the mock creates every closure unaligned, so a spec that
      // needs an aligned one flips it here, then refreshes the project state.
      (window as unknown as Record<string, unknown>).__MOCK_SET_CLOSURE_ALIGNED__ = (
        closureId: number | bigint,
        aligned: boolean,
      ): boolean => {
        const closures = (currentProject?.loop_closures ?? []) as Array<{ id: bigint; is_aligned: boolean }>;
        const closure = closures.find((c) => c.id === BigInt(closureId));
        if (!closure) return false;
        closure.is_aligned = aligned;
        return true;
      };

      // Track last export_image call for test assertions
      let lastExportImageArgs: Record<string, unknown> | null = null;

      // What the next export_tml has to tell the user (`ExportNote[]`), set by
      // `__E2E_MOCKS__.setExportTmlNotes`: the mock writes no file to judge.
      let exportTmlNotes: { code: string; count: number | null }[] = [];

      // Per-path project-name overrides applied by set_project_name_for_path,
      // so list_recent_projects reflects renames within a test.
      const recentNameOverrides: Record<string, string> = {};

      // Restore an earlier copy (list_backups / restore_from_backup), as the
      // backend answers them: every project has the 0.6.0 original its first
      // save kept; a restore keeps the replaced file as
      // `<project>.stalx.pre-restore`, which the next listing offers first
      // (newest first). Restores are recorded for assertions. Specs that need
      // another list still override through __MOCK_IPC_OVERRIDES__.
      const restoredAt: Record<string, string> = {};
      const restoreCalls: Array<{ projectPath: string; backupPath: string }> = [];
      (window as unknown as Record<string, unknown>).__MOCK_GET_RESTORE_CALLS__ = () => [...restoreCalls];
      const fileNameOf = (path: string): string => path.split(/[\\/]/).pop() ?? path;
      const preRestoreNameOf = (path: string): string => `${fileNameOf(path).replace(/\.[^.]*$/, '')}.stalx.pre-restore`;

      // [#473] Whether the loaded project's undo/redo history was unreadable and
      // discarded. Default false - every existing spec opens a project whose
      // history loads fine, and a banner appearing over them would be a false
      // failure. Seeded by __MOCK_SET_HISTORY_DISCARDED__.
      let mockHistoryDiscarded = false;
      // How many times the app has ASKED. A spec asserting the banner is absent needs
      // this: `toHaveCount(0)` passes on its first poll, so without a positive signal
      // that the post-load effect has actually run, the assertion is satisfied by the
      // effect not having happened yet and can never fail.
      let mockHistoryDiscardedCalls = 0;
      // Whether that history was an earlier version's (compact undo entries). Seeded by
      // __MOCK_SET_HISTORY_DISCARDED__'s second argument.
      let mockHistoryDiscardedEarlier = false;
      (window as unknown as Record<string, unknown>).__MOCK_SET_HISTORY_DISCARDED__ = (
        discarded: boolean,
        earlierVersion = false
      ) => {
        mockHistoryDiscarded = !!discarded;
        mockHistoryDiscardedEarlier = !!discarded && !!earlierVersion;
        mockHistoryDiscardedCalls = 0;
      };
      (window as unknown as Record<string, unknown>).__MOCK_HISTORY_DISCARDED_CALLS__ = () =>
        mockHistoryDiscardedCalls;

      // `.stalx` v2 file status (plan 6.4, 6.5, 7.2.10). All default to the
      // ordinary case (an editable file nobody else touched, no conversion), so
      // no existing spec sees a banner or a save prompt it did not ask for.
      // - __MOCK_SET_EXTERNALLY_MODIFIED__(true): the next saves to the open
      //   file are refused with `EXTERNALLY_MODIFIED: ...`, as the guard does,
      //   until `save_project_overwriting` writes over it (or the spec clears it).
      //   `'missing'` instead: the file was moved or deleted, so the refusal
      //   carries `FILE_MISSING` and `reload_project_full_binary` refuses
      //   with the session kept. `'exists'`: a first save found a file at its
      //   path, so the refusal carries `FILE_EXISTS`.
      // - __MOCK_SET_READ_ONLY_REASON__(text): the file was made with a newer
      //   Stalagmight; `project_read_only_reason` answers `text`, saves are
      //   refused with `READ_ONLY_FILE: ...`.
      // - __MOCK_SET_CONVERSION_NOTICE__(view): the next `take_conversion_notice`
      //   hands `view` (a ConversionNoticeView) over, once; a view without
      //   `change_parts` / `detail_parts` (RS-PROSE) gets them empty and
      //   index-aligned, as the backend always sends them. `unsaved: true`: the
      //   open changed the survey, so `has_unsaved_changes` answers true until
      //   the save that converts the file (`__MOCK_SET_LEGACY_ORIGIN__`).
      // - __MOCK_SET_LEGACY_ORIGIN__(true): the open project came from a 0.6.0
      //   file, so its next successful save converts it and says so
      //   (`legacy_converted`: `saved` to the open file, `saved_as_new_file`
      //   elsewhere), once, as the backend does; until then
      //   `project_file_is_legacy` answers true (the status bar's old format).
      // - __MOCK_SET_AWAITING_UPGRADE__(view): the open project is a 0.6.0 file
      //   waiting for the user's upgrade (a partial FormatUpgradeView: a
      //   `mismatch`, `held_by_speleodb`, `can_upgrade`). It is a legacy
      //   origin too; `project_read_only_reason` answers the prompt's view,
      //   saves are refused with `READ_ONLY_FILE: ...` and
      //   `accept_format_upgrade` refuses as the backend does or makes it
      //   editable and saves it (calls in `__MOCK_ACCEPT_FORMAT_UPGRADE_CALLS__`).
      //   __MOCK_SET_SPELEODB_ACCEPTS_V2__(true): the next `check_format_upgrade`
      //   finds the linked server accepting the new format.
      //   __MOCK_SET_UPGRADE_SAVE_ERROR__(error): the accept's save fails so.
      let mockExternallyModified: boolean | 'missing' | 'exists' = false;
      let mockReadOnlyReason: string | null = null;
      let mockAwaitingUpgrade: {
        mismatch: string | null;
        held_by_speleodb: boolean;
        can_upgrade: boolean;
        backups_dir: string | null;
      } | null = null;
      const mockAcceptFormatUpgradeCalls: Array<{ acknowledgeMismatch: boolean }> = [];
      let mockSpeleoAcceptsV2 = false;
      let mockUpgradeSaveError: string | null = null;
      (window as unknown as Record<string, unknown>).__MOCK_SET_SPELEODB_ACCEPTS_V2__ = (on: boolean) => {
        mockSpeleoAcceptsV2 = !!on;
      };
      (window as unknown as Record<string, unknown>).__MOCK_SET_UPGRADE_SAVE_ERROR__ = (error: string | null) => {
        mockUpgradeSaveError = error;
      };
      (window as unknown as Record<string, unknown>).__MOCK_ACCEPT_FORMAT_UPGRADE_CALLS__ = mockAcceptFormatUpgradeCalls;
      // Why the open file is read-only, in the backend's words, or null.
      const mockReadOnlyText = (): string | null =>
        mockAwaitingUpgrade !== null ? 'in an older format, awaiting upgrade' : mockReadOnlyReason;
      const mockReadOnlyClause = (): string =>
        mockAwaitingUpgrade !== null
          ? 'this project is in an older format and has not been upgraded yet'
          : 'this project was made with a newer Stalagmight';
      let mockConversionNotice: unknown = null;
      let mockLegacyOrigin = false;
      let mockConversionUnsaved = false;
      let mockBackendDirty = false;
      const mockSaveCalls: Array<{ command: string; path: string | null }> = [];
      (window as unknown as Record<string, unknown>).__MOCK_SET_EXTERNALLY_MODIFIED__ = (on: boolean | 'missing' | 'exists') => {
        mockExternallyModified = on === 'missing' || on === 'exists' ? on : !!on;
      };
      (window as unknown as Record<string, unknown>).__MOCK_SET_READ_ONLY_REASON__ = (reason: string | null) => {
        mockReadOnlyReason = reason;
      };
      (window as unknown as Record<string, unknown>).__MOCK_SET_CONVERSION_NOTICE__ = (notice: unknown) => {
        const view = notice as { changes?: unknown[]; details?: unknown[]; unsaved?: boolean } | null;
        mockConversionUnsaved = view?.unsaved === true;
        mockConversionNotice =
          view && typeof view === 'object'
            ? {
                change_parts: (view.changes ?? []).map(() => []),
                detail_parts: (view.details ?? []).map(() => []),
                merges_opened: false,
                unsaved: false,
                ...view,
              }
            : notice;
      };
      (window as unknown as Record<string, unknown>).__MOCK_SET_LEGACY_ORIGIN__ = (on: boolean) => {
        mockLegacyOrigin = !!on;
      };
      (window as unknown as Record<string, unknown>).__MOCK_SET_AWAITING_UPGRADE__ = (
        view: { mismatch?: string | null; held_by_speleodb?: boolean; can_upgrade?: boolean } | null,
      ) => {
        mockAwaitingUpgrade = view
          ? {
              mismatch: view.mismatch ?? null,
              held_by_speleodb: view.held_by_speleodb ?? false,
              can_upgrade: view.can_upgrade ?? !view.held_by_speleodb,
              backups_dir: '/mock/backups',
            }
          : null;
        if (view) mockLegacyOrigin = true;
      };
      (window as unknown as Record<string, unknown>).__MOCK_GET_SAVE_CALLS__ = () => [...mockSaveCalls];

      // Expose currentProject setter for E2E tests (allows injecting test fixtures)
      (window as unknown as Record<string, unknown>).__E2E_MOCKS__ = {
        setCurrentProject: (project: typeof currentProject) => {
          currentProject = project;
        },
        getCurrentProject: () => currentProject,
        getLastExportImageArgs: () => lastExportImageArgs,
        clearLastExportImageArgs: () => { lastExportImageArgs = null; },
        setExportTmlNotes: (notes: typeof exportTmlNotes) => { exportTmlNotes = notes; },
      };

      // Display settings persistence - in-memory storage for testing reload behavior
      const mockDisplaySettings: Record<string, string> = {
        showStations: 'true',
        showShots: 'true',
        showLineNames: 'true',
        showDepthGradient: 'false',
      };
      // The hidden Sections (#327) as the backend reads them back on load: the
      // stored JSON array, anything unreadable as none.
      const mockHiddenSections = (): number[] => {
        try {
          const parsed: unknown = JSON.parse(mockDisplaySettings.hiddenSections ?? '[]');
          return Array.isArray(parsed) ? parsed.filter((v): v is number => typeof v === 'number') : [];
        } catch {
          return [];
        }
      };

      interface MockGpxPoint {
        latitude: number;
        longitude: number;
        elevation: number | null;
        time: string | null;
      }

      const buildMockGpxFile = (path: string | null | undefined) => {
        const normalized = (path ?? '').toLowerCase();
        const now = new Date();
        const iso = now.toISOString();

        const waypointOnlyFile = {
          name: 'Waypoint Check Dive',
          waypoints: [
            { name: 'Entry Bell', comment: 'Main entry', latitude: 24.55, longitude: -81.78, elevation: 1.2, time: iso },
            { name: 'Jump Reel', comment: null, latitude: 24.5504, longitude: -81.7794, elevation: 3.4, time: iso },
          ],
          tracks: [],
          routes: [],
        };

        if (normalized.includes('waypoints-only')) {
          return waypointOnlyFile;
        }

        return {
          name: 'Reef Traverse',
          waypoints: waypointOnlyFile.waypoints,
          tracks: [
            {
              name: 'Main Line',
              comment: 'Primary track',
              segments: [
                {
                  points: [
                    { latitude: 24.55, longitude: -81.78, elevation: 2.0, time: iso },
                    { latitude: 24.5502, longitude: -81.7798, elevation: 2.6, time: iso },
                    { latitude: 24.55045, longitude: -81.7795, elevation: 3.1, time: iso },
                  ],
                },
              ],
            },
          ],
          routes: [
            {
              name: 'Exit Route',
              comment: null,
              points: [
                { name: 'Route Start', latitude: 24.55045, longitude: -81.7795, elevation: 3.1, time: iso },
                { name: 'Route Mid', latitude: 24.55065, longitude: -81.7792, elevation: 2.8, time: iso },
                { name: 'Route End', latitude: 24.5508, longitude: -81.7789, elevation: 2.5, time: iso },
              ],
            },
          ],
        };
      };

      // Synthetic Ariane TML preview (#411). Fully in-memory - no .tml fixture
      // is read - carrying one of each shot flavour the import dialog's optional
      // controls key off: an excluded shot, a commented shot and a virtual shot.
      const buildMockTmlShot = (
        id: number,
        fromId: number,
        line: string,
        depth: number,
        overrides: Partial<TmlWire<TmlShot>> = {}
      ): TmlWire<TmlShot> => ({
        id,
        from_id: fromId,
        shot_type: 'Real',
        azimuth: (id * 30) % 360,
        length: 10,
        depth,
        depth_in: depth - 1,
        inclination: 0,
        left: 1,
        right: 1,
        up: 1,
        down: 1,
        comment: null as string | null,
        explorer: 'Synthetic Surveyor',
        date: '2026-01-02',
        color: '#3b82f6',
        excluded: false,
        latitude: 0,
        longitude: 0,
        closure_to_id: 0,
        line,
        ...overrides,
      });

      // Preview closures derived the way the real parser's extract_closures
      // does (parsers/tml.rs): every Closure-type shot with closure_to_id >= 0
      // contributes one entry; "from" is the closure shot's own RAW position,
      // "to" is the target shot's RAW position (indices over the unfiltered
      // shot lists, including Closure/excluded rows). The real START-target
      // fallback is not modeled - this fixture has no START shots.
      const deriveTmlClosures = (
        lines: TmlWire<TmlFile>['lines']
      ): TmlWire<TmlFile>['closures'] => {
        const idToRawLoc = new Map<number, [number, number]>();
        lines.forEach((line, si) =>
          line.shots.forEach((shot, idx) => idToRawLoc.set(shot.id, [si, idx]))
        );
        const closures: TmlWire<TmlFile>['closures'] = [];
        lines.forEach((line, si) =>
          line.shots.forEach((shot, idx) => {
            if (shot.shot_type !== 'Closure' || shot.closure_to_id < 0) return;
            const to = idToRawLoc.get(shot.closure_to_id);
            if (to) {
              closures.push({
                from_line_index: si,
                from_station_index: idx,
                to_line_index: to[0],
                to_station_index: to[1],
              });
            }
          })
        );
        return closures;
      };

      // A path containing "imperial" yields an Imperial-unit file, so a spec can
      // drive the "converted from feet" branch of the dialog and the receipt.
      // The real parser converts ft->m BEFORE returning the preview (see
      // apply_unit_conversion in parsers/tml.rs: shot length/depth/depth_in and
      // LRUD scale by 0.3048; start_depth and first_start_absolute_elevation
      // deliberately mirror master and stay unscaled), so the imperial fixture's
      // canonical numbers are FEET and the parse output below is metric.
      const buildMockTmlFile = (path: string | null | undefined): TmlWire<TmlFile> => {
        const imperial = (path ?? '').toLowerCase().includes('imperial');
        const scale = imperial ? 0.3048 : 1;
        const scaleShot = (shot: TmlWire<TmlShot>): TmlWire<TmlShot> => ({
          ...shot,
          length: shot.length * scale,
          depth: shot.depth * scale,
          depth_in: shot.depth_in * scale,
          left: shot.left * scale,
          right: shot.right * scale,
          up: shot.up * scale,
          down: shot.down * scale,
        });
        // `.../crowded...` gives every shot a full credit - five surveyors, two
        // explorers, dates spanning a range - for the preview table's layout.
        const crowded = (path ?? '').toLowerCase().includes('crowded');
        const crowd = (date: string): Partial<TmlWire<TmlShot>> =>
          crowded
            ? {
                credit: {
                  surveyors: ['Ann Diver', 'Bo Lead', 'Cy Cave', 'Dee Deep', 'Eve Echo'].map((name) => ({ name })),
                  explorers: ['Fay Fathom', 'Gus Grotto'].map((name) => ({ name })),
                  date,
                },
              }
            : {};
        const lines: TmlWire<TmlFile>['lines'] = [
          {
            name: 'Main Line',
            shots: [
              buildMockTmlShot(1, 0, 'Main Line', 2, crowd('2026-03-02')),
              buildMockTmlShot(2, 1, 'Main Line', 4, { comment: 'Restriction at the T', ...crowd('2026-04-11') }),
              buildMockTmlShot(3, 2, 'Main Line', 6, { excluded: true, ...crowd('2026-04-11') }),
            ].map(scaleShot),
            surveyor: 'Synthetic Surveyor',
            date: '2026-01-02',
            color: '#3b82f6',
            is_branch_split: false,
            start_ariane_id: 0,
            end_ariane_id: 3,
            start_depth: 0,
          },
          {
            name: 'Side Passage',
            shots: [
              buildMockTmlShot(4, 1, 'Side Passage', 3, crowd('2026-03-02')),
              buildMockTmlShot(5, 4, 'Side Passage', 5, { shot_type: 'Virtual', ...crowd('2026-04-11') }),
              // The loop closure, as the real format stores it: a Closure-type
              // ROW near the end of the file. from_id=1 (Main Line station 1)
              // and closure_to_id=4 (Side Passage station 1) keep the previous
              // round's by-construction exclusion-safety: neither endpoint is
              // the excluded shot (id 3, Main Line's terminal) nor preceded by
              // it, so import-space indices agree under BOTH states of the
              // excluded-shots toggle.
              buildMockTmlShot(6, 1, 'Side Passage', 0, {
                shot_type: 'Closure',
                closure_to_id: 4,
                length: 0,
              }),
            ].map(scaleShot),
            surveyor: 'Synthetic Surveyor',
            date: '2026-01-03',
            color: '#22c55e',
            is_branch_split: true,
            start_ariane_id: 1,
            end_ariane_id: 5,
            start_depth: 2,
          },
        ];
        return {
          cave_name: 'Synthetic Cavern',
          unit: imperial ? 'Imperial' : 'Metric',
          use_magnetic_azimuth: true,
          first_start_absolute_elevation: 0,
          geo_coding: null,
          lines,
          closures: deriveTmlClosures(lines),
        };
      };

      const toShot = (
        pointA: MockGpxPoint,
        pointB: MockGpxPoint,
        shotId: number,
        depthInverted: boolean
      ) => {
        const dLat = pointB.latitude - pointA.latitude;
        const dLon = pointB.longitude - pointA.longitude;
        const horizontalMeters = Math.max(0.1, Math.hypot(dLat, dLon) * 111_000);
        const azimuth = ((Math.atan2(dLon, dLat) * 180) / Math.PI + 360) % 360;
        const toDepth = (value: number | null): number => {
          if (value == null || !Number.isFinite(value)) return 0;
          return depthInverted ? -Math.abs(value) : -value;
        };
        return {
          id: shotId,
          azimuth_in: azimuth,
          azimuth_out: azimuth,
          length: Number(horizontalMeters.toFixed(2)),
          depth_in: toDepth(pointA.elevation),
          depth_out: toDepth(pointB.elevation),
          pitch_in: null,
          pitch_out: null,
          left: null,
          right: null,
          up: null,
          down: null,
          comment: null,
          kind: 'Normal',
          marker_index: null,
          temperature: null,
        };
      };

      const EXIT_RECORDED_COMMANDS = new Set([
        'close_project', 'save_project', 'speleodb_done', 'speleodb_release_lock',
        // A project switch / quit settles the open project's lock first.
        'speleodb_settle_open_lock',
        'speleodb_logout', 'speleodb_login', 'speleodb_check_login',
        'install_app_update_and_restart',
        // Home's remove-copy prompt and Settings' purge: specs assert the consent
        // flag each one carried.
        'speleodb_remove_cached_copy', 'speleodb_purge_cached_copies', 'speleodb_open_project',
        // The save prompt's "Use the file's version": one reload, never a close first.
        'reload_project_full_binary',
      ]);

      type MockBinaryPackInput = {
        loadingId: number;
        project: {
          id?: number; name?: string; location?: string | null;
          created_at?: string; modified_at?: string; file_path?: string | null;
          next_line_id?: number; next_closure_id?: number;
          lines: Array<{
            id: number; name?: string | null; surveyor?: string | null;
            date?: string | null; color?: string; direction?: string; quality?: number;
            azimuth_reference?: unknown | null;
            cave_section_id?: number | null;
            shots?: Array<{
              id: number; azimuth_in?: number; azimuth_out?: number;
              length?: number; depth_in?: number; depth_out?: number;
              pitch_in?: number | null; pitch_out?: number | null;
              left?: number | null; right?: number | null;
              up?: number | null; down?: number | null;
              temperature?: number | null;
              comment?: string | null;
              kind?: string;
              marker_index?: number | null;
              credit?: MockCredit;
            }>;
          }>;
          station_merges?: unknown[]; zero_datums?: unknown[];
          loop_closures?: unknown[];
          validation?: Record<string, number>;
          surface_elevation?: number | null;
          default_azimuth_reference?: unknown | null;
          cave_sections?: Array<{ id: number; name: string; color: string }>;
          next_cave_section_id?: number;
          imported_file_hashes?: string[];
          imported_line_hashes?: string[];
        };
        stations: Array<{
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
        stats: Record<string, unknown>;
        warnings: unknown[];
        displaySettings: Record<string, unknown>;
        frozen_shots?: unknown[];
      };

      const packBinaryEnvelope = (jsonResult: MockBinaryPackInput): number[] => {
        const totalShots = jsonResult.project.lines.reduce(
          (n, s) => n + (s.shots?.length ?? 0),
          0,
        );
        const SHOT_FLOAT_STRIDE = 48;
        const SHOT_UINT_STRIDE = 12;
        const shotsFloats = new Uint8Array(totalShots * SHOT_FLOAT_STRIDE);
        const shotsUints = new Uint8Array(totalShots * SHOT_UINT_STRIDE);
        const shotsFlags = new Uint8Array(totalShots);
        const shotsFloatsView = new DataView(shotsFloats.buffer);
        const shotsUintsView = new DataView(shotsUints.buffer);
        const linesMeta: Array<Record<string, unknown>> = [];
        const shotComments: Array<[number, string]> = [];
        const creditPeople: MockPerson[] = [];
        const personIndex = new Map<string, number>();
        const internPerson = (p: MockPerson): number => {
          const key = JSON.stringify([p.name, p.email ?? null]);
          let idx = personIndex.get(key);
          if (idx === undefined) {
            idx = creditPeople.length;
            creditPeople.push(p);
            personIndex.set(key, idx);
          }
          return idx;
        };
        const projectCredits: Array<{ surveyors: number[]; explorers: number[]; date: string | null }> = [];
        const creditKey = new Map<string, number>();
        const shotsCreditIdx = new Uint32Array(totalShots).fill(0xffffffff);
        let anyCredit = false;
        let shotCursor = 0;

        for (const line of jsonResult.project.lines) {
          const shot_offset = shotCursor;
          const shot_count = line.shots?.length ?? 0;
          for (const shot of line.shots ?? []) {
            if (shot.credit) {
              const key = JSON.stringify(shot.credit);
              let ci = creditKey.get(key);
              if (ci === undefined) {
                ci = projectCredits.length;
                projectCredits.push({
                  surveyors: shot.credit.surveyors.map(internPerson),
                  explorers: shot.credit.explorers.map(internPerson),
                  date: shot.credit.date,
                });
                creditKey.set(key, ci);
              }
              shotsCreditIdx[shotCursor] = ci;
              anyCredit = true;
            }
            const fOff = shotCursor * SHOT_FLOAT_STRIDE;
            const nullToNaN = (v: number | null | undefined): number =>
              v === null || v === undefined ? NaN : v;
            shotsFloatsView.setFloat32(fOff + 0,  shot.azimuth_in ?? 0, true);
            shotsFloatsView.setFloat32(fOff + 4,  shot.azimuth_out ?? 0, true);
            shotsFloatsView.setFloat32(fOff + 8,  shot.length ?? 0, true);
            shotsFloatsView.setFloat32(fOff + 12, shot.depth_in ?? 0, true);
            shotsFloatsView.setFloat32(fOff + 16, shot.depth_out ?? 0, true);
            shotsFloatsView.setFloat32(fOff + 20, nullToNaN(shot.pitch_in), true);
            shotsFloatsView.setFloat32(fOff + 24, nullToNaN(shot.pitch_out), true);
            shotsFloatsView.setFloat32(fOff + 28, nullToNaN(shot.left), true);
            shotsFloatsView.setFloat32(fOff + 32, nullToNaN(shot.right), true);
            shotsFloatsView.setFloat32(fOff + 36, nullToNaN(shot.up), true);
            shotsFloatsView.setFloat32(fOff + 40, nullToNaN(shot.down), true);
            shotsFloatsView.setFloat32(fOff + 44, nullToNaN(shot.temperature), true);
            const uOff = shotCursor * SHOT_UINT_STRIDE;
            shotsUintsView.setUint32(uOff + 0, line.id >>> 0, true);
            shotsUintsView.setUint32(uOff + 4, shot.id >>> 0, true);
            shotsUintsView.setUint32(
              uOff + 8,
              shot.marker_index === null || shot.marker_index === undefined
                ? 0xffffffff
                : shot.marker_index >>> 0,
              true,
            );
            shotsFlags[shotCursor] =
              shot.kind === 'Jump' ? 1 : shot.kind === 'Reference' ? 2 : 0;
            if (shot.comment) shotComments.push([shotCursor, shot.comment]);
            shotCursor++;
          }
          linesMeta.push({
            id: line.id,
            name: line.name ?? null,
            color: line.color ?? '#888888',
            direction: line.direction ?? 'in',
            quality: line.quality ?? 1.0,
            shot_offset,
            shot_count,
            next_shot_id: mockShotId(line.id as number, shot_count),
            azimuth_reference: line.azimuth_reference ?? null,
            cave_section_id: line.cave_section_id ?? null,
          });
        }
        const shotsCredit = anyCredit
          ? new Uint8Array(shotsCreditIdx.buffer)
          : new Uint8Array(0);

        const STATION_FLOAT_STRIDE = 24;
        const STATION_UINT_STRIDE = 8;
        const totalStations = jsonResult.stations.length;
        const stationsFloats = new Uint8Array(totalStations * STATION_FLOAT_STRIDE);
        const stationsUints = new Uint8Array(totalStations * STATION_UINT_STRIDE);
        const stationsFlags = new Uint8Array(totalStations);
        const stationsFloatsView = new DataView(stationsFloats.buffer);
        const stationsUintsView = new DataView(stationsUints.buffer);
        const stationGps: Array<[number, unknown]> = [];
        const stationMergedWith: Array<[number, unknown[]]> = [];
        const stationClosuresWith: Array<[number, unknown[]]> = [];
        const stationCommentsArr: Array<[number, string]> = [];
        const stationNamesArr: Array<[number, string]> = [];
        const stationArchivedArr: Array<[number, unknown[]]> = [];
        const stationShownArr: Array<[number, unknown]> = [];
        const stationsIds = new Uint8Array(totalStations * 4);
        const stationsIdsView = new DataView(stationsIds.buffer);

        jsonResult.stations.forEach((station, idx) => {
          const fOff = idx * STATION_FLOAT_STRIDE;
          stationsFloatsView.setFloat64(fOff + 0,  station.coordinates?.x ?? 0, true);
          stationsFloatsView.setFloat64(fOff + 8,  station.coordinates?.y ?? 0, true);
          stationsFloatsView.setFloat64(fOff + 16, station.coordinates?.z ?? 0, true);
          const uOff = idx * STATION_UINT_STRIDE;
          stationsUintsView.setUint32(uOff + 0, station.station_ref.line_id >>> 0, true);
          stationsUintsView.setUint32(uOff + 4, station.station_ref.station_index >>> 0, true);
          stationsFlags[idx] = station.is_zero_datum ? 1 : 0;
          if (station.gps_coordinates) stationGps.push([idx, station.gps_coordinates]);
          if (station.merged_with?.length) stationMergedWith.push([idx, station.merged_with]);
          if (station.closures_with?.length) stationClosuresWith.push([idx, station.closures_with]);
          if (station.comment) stationCommentsArr.push([idx, station.comment]);
          if (station.name) stationNamesArr.push([idx, station.name]);
          if (station.archived?.length) stationArchivedArr.push([idx, station.archived]);
          if (station.shown) stationShownArr.push([idx, station.shown]);
          stationsIdsView.setUint32(idx * 4, (station.id ?? idx) >>> 0, true);
        });

        const envelope = {
          version: 10,
          loading_id: jsonResult.loadingId,
          is_remote: projectIsRemote,
          project_header: {
            name: jsonResult.project.name ?? 'Test Project',
            location: jsonResult.project.location ?? null,
            created_at: jsonResult.project.created_at ?? new Date().toISOString(),
            modified_at: jsonResult.project.modified_at ?? new Date().toISOString(),
            file_path: jsonResult.project.file_path ?? null,
            next_line_id: jsonResult.project.next_line_id
              ?? (linesMeta.length + 1),
            next_closure_id: jsonResult.project.next_closure_id ?? 1,
            lines: linesMeta,
            station_merges: jsonResult.project.station_merges ?? [],
            zero_datums: jsonResult.project.zero_datums ?? [],
            loop_closures: jsonResult.project.loop_closures ?? [],
            station_offsets: [],
            station_comments_map: [],
            imported_file_hashes: jsonResult.project.imported_file_hashes ?? [],
            imported_line_hashes: jsonResult.project.imported_line_hashes ?? [],
            validation: jsonResult.project.validation ?? {
              warn_shot_length_min: 0.3,
              warn_shot_length_max: 50.0,
              warn_depth_change_per_shot_max: 10.0,
              warn_azimuth_deviation_max: 30.0,
              azimuth_diff_threshold: 20.0,
              pitch_diff_threshold: 10.0,
              inclination_depth_diff_threshold: 15.0,
            },
            surface_elevation: jsonResult.project.surface_elevation ?? null,
            default_azimuth_reference:
              jsonResult.project.default_azimuth_reference ?? null,
            credit_people: creditPeople,
            credits: projectCredits,
            cave_sections: jsonResult.project.cave_sections ?? [],
            next_cave_section_id: jsonResult.project.next_cave_section_id ?? 0,
          },
          shot_count: totalShots,
          shots_floats: shotsFloats,
          shots_uints: shotsUints,
          shots_flags: shotsFlags,
          shot_comments: shotComments,
          shots_credit: shotsCredit,
          station_count: totalStations,
          stations_floats: stationsFloats,
          stations_uints: stationsUints,
          stations_flags: stationsFlags,
          station_gps: stationGps,
          station_merged_with: stationMergedWith,
          station_closures_with: stationClosuresWith,
          station_comments: stationCommentsArr,
          station_names: stationNamesArr,
          stations_ids: stationsIds,
          station_archived: stationArchivedArr,
          station_shown: stationShownArr,
          stats: jsonResult.stats,
          warnings: jsonResult.warnings,
          display_settings: jsonResult.displaySettings,
          frozen_shots: jsonResult.frozen_shots ?? [],
        };

        const MessagePack = (window as unknown as {
          MessagePack?: { encode: (v: unknown) => Uint8Array };
        }).MessagePack;
        if (!MessagePack) {
          throw new Error(
            'load_project_full_binary mock: window.MessagePack missing - setupTauriMocks must inject the msgpack UMD',
          );
        }
        // Mock closures store `id`/`closure_id` as JS BigInts while Rust's
        // rmp_serde writes u64 as standard msgpack integers; convert BigInts
        // to Numbers before encoding so @msgpack/msgpack never throws on them.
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
        return Array.from(MessagePack.encode(sanitizeBigInts(envelope)));
      };

      return function mockCommand(
        cmd: string,
        args?: Record<string, unknown>
      ): unknown {
        // Skip logging for push_frontend_log to avoid infinite loop with console capture
        if (cmd !== 'push_frontend_log') {
          console.log(`[Mock IPC] Command: ${cmd}`, args);
        }

        // The exit-prompt / sign-out specs assert WHICH of these ran, with what, and in
        // what order - recorded before the override map so an overridden reply (an
        // upload that "fails", a release that throws) is still on the record.
        if (EXIT_RECORDED_COMMANDS.has(cmd)) {
          const win = window as unknown as Record<string, unknown>;
          const log = (win.__MOCK_EXIT_CALLS__ as Array<{ cmd: string; args: unknown }> | undefined) ?? [];
          log.push({ cmd, args: args ?? null });
          win.__MOCK_EXIT_CALLS__ = log;
        }

        const overrideMap = (window as unknown as Record<string, unknown>).__MOCK_IPC_OVERRIDES__ as
          | Record<string, unknown>
          | undefined;
        if (overrideMap && Object.prototype.hasOwnProperty.call(overrideMap, cmd)) {
          const override = overrideMap[cmd];
          if (override && typeof override === 'object' && '__throw' in override) {
            throw new Error(String((override as { __throw?: unknown }).__throw ?? 'Mock error'));
          }
          return override as unknown;
        }

        switch (cmd) {
          case 'update_project_settings': {
            // Per-project settings (#57): name + validation thresholds.
            console.log('[Mock IPC] update_project_settings');
            if (currentProject) {
              if (typeof args?.name === 'string') currentProject.name = args.name;
              if (args?.validation) {
                (currentProject as Record<string, unknown>).validation = args.validation;
              }
            }
            return { success: true, line_ids: [], project: currentProject };
          }

          case 'set_surface_elevation': {
            // Entrance elevation (#465): set or (given null/undefined) clear.
            // Real command returns a plain CommandResult (no `project` payload) -
            // the frontend re-fetches via get_project_state's own round trip.
            if (!currentProject) {
              return { success: false, error: 'No project open' };
            }
            // Mirrors the backend's guard_mutation: a remote project without the
            // write lock rejects with the EDIT_DISABLED coded failure. The mock
            // has no held-lock state, so `projectIsRemote` (set via
            // __MOCK_SET_PROJECT_IS_REMOTE__) is the closest read-only proxy -
            // exercised by the elevation read-only-gate spec.
            if (projectIsRemote) {
              return {
                success: false,
                error: 'EDIT_DISABLED: Set entrance elevation is disabled: this SpeleoDB project is open read-only. Acquire the lock to edit.',
              };
            }
            const elevation = args?.elevation;
            if (elevation !== null && elevation !== undefined && typeof elevation !== 'number') {
              return { success: false, error: 'Elevation must be a finite number' };
            }
            if (typeof elevation === 'number' && !Number.isFinite(elevation)) {
              return { success: false, error: 'Elevation must be a finite number' };
            }
            (currentProject as Record<string, unknown>).surface_elevation =
              typeof elevation === 'number' ? elevation : null;
            return { success: true, line_ids: [] };
          }

          case 'create_project_full': {
            // Consolidated create_project_full command for loading progress feature
            const name = (args?.name as string) ?? 'Untitled Project';
            const projectLocation = (args?.projectLocation as string | null | undefined) ?? null;
            const savePathArg = (args?.savePath as string | undefined) ?? undefined;
            const saveDirectoryArg = (args?.saveDirectory as string | undefined) ?? undefined;
            const now = new Date().toISOString();
            lineCounter = 0;
            const sanitizedName = name.replace(/[^a-zA-Z0-9]/g, '_');
            const resolvedPath = savePathArg
              ?? (saveDirectoryArg
                ? `${saveDirectoryArg}/${sanitizedName}.stalx`
                : `/mock/Documents/stalagmight/${sanitizedName}.stalx`);
            projectPath = resolvedPath;
            mockBackendDirty = false;

            currentProject = {
              id: 1,
              name,
              location: projectLocation,
              created_at: now,
              modified_at: now,
              file_path: projectPath,
              lines: [],
              station_merges: [],
              zero_datums: [],
              loop_closures: [],
            };

            // Return CreateProjectFullResult format
            return {
              loadingId: Date.now(),
              project: currentProject,
              displaySettings: {
                showStations: true,
                showLineNames: true,
                showStationLabels: false,
                showStationNames: false,
                showShotData: false,
                showShotErrors: false,
                showReferenceShots: true,
                showZeroDatum: true,
                showGrid: false,
                showScaleBar: true,
                // Mirrors the backend's DisplaySettings default (loading.rs);
                // satellite ships on.
                showSatellite: true,
                showDepthGradient: false,
                gridSpacing: 10,
                // A new project hides no Section (#327).
                hiddenSections: [],
              },
            };
          }

          case 'load_project_full': {
            // Consolidated load_project_full command for loading progress feature
            projectPath = (args?.path as string) ?? null;
            mockBackendDirty = false;
            const now = new Date().toISOString();
            lineCounter = 0;

            // Generate a consistent loadingId for this load operation
            const loadingId = Date.now();

            // Emit progress events (these are received by useLoadingProgress hook)
            // Phase 1: opening the project file
            emitEvent('loading-progress', {
              loadingId,
              phase: 'opening_file',
              phaseIndex: 0,
              phaseCount: 8,
              current: null,
              total: null,
              overallPercent: 5,
              isIndeterminate: true,
            });

            // Create a project with lines for testing
            const defaultLines = [
              {
                id: ++lineCounter,
                name: 'Mock Tunnel A',
                surveyor: 'Test Surveyor',
                date: now.split('T')[0],
                color: '#4ECDC4',
                shots: [
                  { id: mockShotId(lineCounter, 0), azimuth_in: 45, azimuth_out: 50, length: 10, depth_in: 0, depth_out: -2, kind: 'Normal' },
                  { id: mockShotId(lineCounter, 1), azimuth_in: 90, azimuth_out: 95, length: 15, depth_in: -2, depth_out: -5, kind: 'Normal' },
                ],
              },
            ];

            currentProject = {
              id: 1,
              name: 'Test Project',
              location: null,
              created_at: now,
              modified_at: now,
              file_path: projectPath,
              lines: defaultLines,
              station_merges: [],
              zero_datums: [],
              loop_closures: [],
            };

            // Phase 2: Loading project data
            emitEvent('loading-progress', {
              loadingId,
              phase: 'loading_project_data',
              phaseIndex: 1,
              phaseCount: 8,
              current: 1,
              total: 1,
              overallPercent: 20,
              isIndeterminate: false,
            });

            // Generate mock stations from lines
            const mockStations: Array<{
              station_ref: { line_id: number; station_index: number };
              coordinates: { x: number; y: number; z: number };
              is_zero_datum: boolean;
              gps_coordinates: { latitude: number; longitude: number; depth_reference: number } | null;
              merged_with: Array<{ line_id: number; station_index: number }>;
              // Optional, exactly like the generated `Station` type: the backend
              // omits `closures_with` when empty (#441), so the mock must too -
              // a present-but-empty array is a wire shape the app never sees.
              closures_with?: Array<{
                closure_id: bigint;
                station_ref: { line_id: number; station_index: number };
                via_station: { line_id: number; station_index: number } | null;
                is_transitive: boolean;
              }>;
              id: number;
              name: string;
              archived?: Array<{ id: number; name: string; comment?: string; lines: number[] }>;
              shown?: { id: number; home_line?: number; foreign: boolean; loop_end: boolean; loop_closure?: bigint };
            }> = [];

            const currentMerges = (currentProject.station_merges ?? []) as Array<{
              station_a: { line_id: number; station_index: number };
              station_b: { line_id: number; station_index: number };
            }>;
            const loadJunctions = mockJunctions(
              currentProject.lines as Array<{ id: number }>,
              currentMerges,
            );
            const currentClosures = (currentProject.loop_closures ?? []) as Array<{
              id: bigint;
              station_a: { line_id: number; station_index: number };
              station_b: { line_id: number; station_index: number };
              archived?: { end: 'a' | 'b' };
            }>;
            const loadClosureRefs = mockClosureRefs(loadJunctions, currentClosures);

            // Build zero_datums lookup for deriving is_zero_datum and gps_coordinates
            const loadDatums = (currentProject.zero_datums ?? []) as Array<{
              station_ref: { line_id: number; station_index: number };
              gps: { latitude: number; longitude: number; depth_reference: number };
            }>;

            for (const line of currentProject.lines as Array<{ id: number; shots: Array<{ depth_in?: number; depth_out?: number }> }>) {
              const shots = line.shots ?? [];
              const depths: number[] = [];
              if (shots.length > 0) {
                const firstDepth = shots[0]?.depth_in ?? 0;
                depths.push(firstDepth);
                for (const shot of shots) {
                  depths.push(shot.depth_out ?? depths[depths.length - 1] ?? 0);
                }
              } else {
                depths.push(0);
              }

              for (let i = 0; i < depths.length; i++) {
                const stationRef = { line_id: line.id, station_index: i };
                const identity = mockSlotIdentity(loadJunctions, stationRef, currentClosures);

                // Derive is_zero_datum and gps_coordinates from project zero_datums
                const loadDatum = loadDatums.find(
                  (d) => d.station_ref.line_id === line.id && d.station_ref.station_index === i
                );
                const closuresWith = loadClosureRefs.get(mockSlotKey(stationRef)) ?? [];

                mockStations.push({
                  station_ref: stationRef,
                  coordinates: { x: i * 10, y: 0, z: depths[i] ?? 0 },
                  is_zero_datum: !!loadDatum,
                  gps_coordinates: loadDatum ? loadDatum.gps : null,
                  merged_with: identity.merged_with,
                  ...(closuresWith.length > 0 ? { closures_with: closuresWith } : {}),
                  ...(identity.comment !== undefined ? { comment: identity.comment } : {}),
                  // Station identity: a junction's slots share one Station ID;
                  // each shows the name its own line knows it by (the station
                  // graph's wire, plan 9.2 and 5.3 per line).
                  id: identity.id,
                  name: identity.name,
                  ...(identity.archived !== undefined ? { archived: identity.archived } : {}),
                  ...(identity.shown !== undefined ? { shown: identity.shown } : {}),
                });
              }
            }

            // Phase 3-7: Computing stations, validating, etc.
            emitEvent('loading-progress', {
              loadingId,
              phase: 'computing_stations',
              phaseIndex: 3,
              phaseCount: 8,
              current: mockStations.length,
              total: mockStations.length,
              overallPercent: 60,
              isIndeterminate: false,
            });

            // Phase 8: Finalizing
            emitEvent('loading-progress', {
              loadingId,
              phase: 'finalizing',
              phaseIndex: 7,
              phaseCount: 8,
              current: null,
              total: null,
              overallPercent: 95,
              isIndeterminate: true,
            });

            // Surveyed length leaves out Reference shots, as the backend does (#689).
            const shotLengths = defaultLines.flatMap((line) =>
              (line.shots ?? [])
                .filter((shot: { kind?: string }) => shot.kind !== 'Reference')
                .map((shot: { length?: number }) => shot.length ?? 0)
            );
            const totalLength = shotLengths.reduce((sum, length) => sum + length, 0);
            // Absolute station z, as the backend fills it (#481) - not the raw
            // shot depths.
            const depthValues = mockStations.map((station) => station.coordinates.z);
            const minDepth = depthValues.length > 0 ? Math.min(...depthValues) : 0;
            const maxDepth = depthValues.length > 0 ? Math.max(...depthValues) : 0;
            const shotCount = defaultLines.reduce((count, line) => count + (line.shots?.length ?? 0), 0);

            // Return LoadProjectFullResult format
            return {
              loadingId,
              project: withWireMerges(withShotCredit(currentProject)),
              stations: mockStations,
              stats: {
                line_count: currentProject.lines.length,
                shot_count: shotCount,
                total_length: totalLength,
                min_depth: minDepth,
                max_depth: maxDepth,
                station_count: mockStations.length,
                junction_count: 0,
                loop_count: 0,
                penetration_distance: totalLength,
              },
              warnings: [],
              displaySettings: {
                showStations: true,
                showLineNames: true,
                showStationLabels: false,
                showStationNames: false,
                showShotData: false,
                showShotErrors: false,
                showReferenceShots: true,
                showZeroDatum: true,
                showGrid: false,
                showScaleBar: true,
                // Mirrors the backend's DisplaySettings default (loading.rs);
                // satellite ships on.
                showSatellite: true,
                showDepthGradient: false,
                gridSpacing: 10,
                // The Sections hidden on the map (#327), as save_display_setting stored them.
                hiddenSections: mockHiddenSections(),
              },
            };
          }

          case 'load_project_full_binary': {
            const jsonResult = mockHandler('load_project_full', args) as MockBinaryPackInput;
            return packBinaryEnvelope(jsonResult);
          }

          case 'get_project_state_binary': {
            const state = mockHandler('get_project_state', args) as {
              project?: MockBinaryPackInput['project'] | null;
              stations?: MockBinaryPackInput['stations'];
              stats?: Record<string, unknown>;
              frozen_shots?: unknown[];
            } | null;
            if (!state || !state.project) {
              return [];
            }
            const warnings = (mockHandler('get_project_warnings', undefined) as unknown[]) ?? [];
            return packBinaryEnvelope({
              loadingId: 0,
              project: state.project,
              stations: state.stations ?? [],
              stats: state.stats ?? {},
              warnings,
              displaySettings: {},
              frozen_shots: state.frozen_shots ?? [],
            });
          }

          case 'get_adjusted_stations_binary': {
            const adjusted = (mockHandler('get_adjusted_stations', args) as Array<{
              coordinates?: { x: number; y: number; z: number };
            }>) ?? [];
            const buf = new Uint8Array(adjusted.length * 24);
            const view = new DataView(buf.buffer);
            adjusted.forEach((station, idx) => {
              const off = idx * 24;
              view.setFloat64(off + 0, station.coordinates?.x ?? 0, true);
              view.setFloat64(off + 8, station.coordinates?.y ?? 0, true);
              view.setFloat64(off + 16, station.coordinates?.z ?? 0, true);
            });
            return Array.from(buf);
          }

          case 'save_project':
          case 'save_project_overwriting': {
            mockSaveCalls.push({ command: cmd, path: (args?.path as string | null | undefined) ?? null });
            // A file made with a newer Stalagmight, or an older one waiting
            // for its upgrade, never takes a body save, Overwrite or not.
            if (mockReadOnlyText() !== null) {
              return {
                success: false,
                error: `READ_ONLY_FILE: ${mockReadOnlyClause()}; it is open read-only and cannot be saved`,
                warnings: [],
                line_ids: [],
              };
            }
            // The external-modification guard (plan 6.5): a save to the OPEN
            // file is refused while another program's change is on disk; an
            // explicit Save As destination and the Overwrite answer write.
            const toOpenFile = !args?.path || args.path === projectPath;
            if (cmd === 'save_project' && mockExternallyModified && toOpenFile) {
              return {
                success: false,
                error: mockExternallyModified === 'missing'
                  ? `EXTERNALLY_MODIFIED: FILE_MISSING: ${projectPath ?? 'the project file'} was moved or deleted by another program since it was opened`
                  : mockExternallyModified === 'exists'
                    ? `EXTERNALLY_MODIFIED: FILE_EXISTS: ${projectPath ?? 'the project file'} already exists`
                    : `EXTERNALLY_MODIFIED: ${projectPath ?? 'the project file'} was changed by another program since it was opened`,
                warnings: [],
                line_ids: [],
              };
            }
            if (cmd === 'save_project_overwriting' || !toOpenFile) mockExternallyModified = false;
            mockBackendDirty = false;
            // Mirror the backend's Save-a-Copy contract: an EXPLICIT destination
            // on a SpeleoDB-managed project writes a detached unlinked copy - the
            // session does NOT move (projectPath/file_path untouched) and the
            // result carries unlinked_copy_path instead of saved_path.
            if (projectIsRemote && args?.path) {
              return {
                success: true,
                unlinked_copy_path: args.path as string,
                error: null,
                warnings: [],
                line_ids: [],
              };
            }
            projectPath = (args?.path as string) ?? projectPath;
            if (currentProject && projectPath) {
              currentProject.file_path = projectPath;
            }
            const legacyConverted = mockLegacyOrigin ? (toOpenFile ? 'saved' : 'saved_as_new_file') : undefined;
            mockLegacyOrigin = false;
            return {
              success: true,
              saved_path: projectPath,
              error: null,
              warnings: [],
              line_ids: [],
              ...(legacyConverted ? { legacy_converted: legacyConverted } : {}),
            };
          }

          case 'close_project': {
            currentProject = null;
            projectPath = null;
            mockBackendDirty = false;
            return { success: true, line_ids: [] };
          }

          // A project switch / quit hands the open project's lock back first. Nothing
          // is held in a mocked run, so nothing is released (no `lock_release`); specs
          // that drive a failed release override this reply.
          case 'speleodb_settle_open_lock':
            return { success: true, warnings: [], error: null, line_ids: [] };

          case 'cancel_loading': {
            // Idempotent - does nothing but shouldn't error
            return undefined;
          }

          case 'get_recent_logs':
            // DebugDialog expects string[] log lines prefixed with a level.
            return ['INFO [mock] app started', 'DEBUG [mock] project loaded'];

          case 'get_project_state': {
            // Generate mock stations from lines with merged_with data
            const mockStations: Array<{
              station_ref: { line_id: number; station_index: number };
              coordinates: { x: number; y: number; z: number };
              is_zero_datum: boolean;
              gps_coordinates: { latitude: number; longitude: number; depth_reference: number } | null;
              merged_with: Array<{ line_id: number; station_index: number }>;
              // Optional, exactly like the generated `Station` type: the backend
              // omits `closures_with` when empty (#441), so the mock must too -
              // a present-but-empty array is a wire shape the app never sees.
              closures_with?: Array<{
                closure_id: bigint;
                station_ref: { line_id: number; station_index: number };
                via_station: { line_id: number; station_index: number } | null;
                is_transitive: boolean;
              }>;
              comment?: string;
              id: number;
              name: string;
              archived?: Array<{ id: number; name: string; comment?: string; lines: number[] }>;
              shown?: { id: number; home_line?: number; foreign: boolean; loop_end: boolean; loop_closure?: bigint };
            }> = [];

            const stateMerges = (currentProject?.station_merges ?? []) as Array<{
              station_a: { line_id: number; station_index: number };
              station_b: { line_id: number; station_index: number };
            }>;
            const stateJunctions = mockJunctions(
              (currentProject?.lines ?? []) as Array<{ id: number }>,
              stateMerges,
            );
            const stateClosures = (currentProject?.loop_closures ?? []) as Array<{
              id: bigint;
              station_a: { line_id: number; station_index: number };
              station_b: { line_id: number; station_index: number };
              archived?: { end: 'a' | 'b' };
            }>;
            const stateClosureRefs = mockClosureRefs(stateJunctions, stateClosures);

            // Build zero_datums lookup for deriving is_zero_datum and gps_coordinates
            const zeroDatums = (currentProject?.zero_datums ?? []) as Array<{
              station_ref: { line_id: number; station_index: number };
              gps: { latitude: number; longitude: number; depth_reference: number };
            }>;

            if (currentProject?.lines) {
              for (const line of currentProject.lines as Array<{ id: number; shots: unknown[] }>) {
                // Each line gets (shots.length + 1) stations
                const shotCount = line.shots?.length ?? 0;

                for (let i = 0; i <= shotCount; i++) {
                  const stationRef = { line_id: line.id, station_index: i };
                  const identity = mockSlotIdentity(stateJunctions, stationRef, stateClosures);

                  // Derive is_zero_datum and gps_coordinates from project zero_datums
                  const matchingDatum = zeroDatums.find(
                    (d) => d.station_ref.line_id === line.id && d.station_ref.station_index === i
                  );
                  const closuresWith = stateClosureRefs.get(mockSlotKey(stationRef)) ?? [];

                  mockStations.push({
                    station_ref: stationRef,
                    coordinates: { x: i * 10, y: 0, z: 0 },
                    is_zero_datum: !!matchingDatum,
                    gps_coordinates: matchingDatum ? matchingDatum.gps : null,
                    merged_with: identity.merged_with,
                    ...(closuresWith.length > 0 ? { closures_with: closuresWith } : {}),
                    ...(identity.comment !== undefined ? { comment: identity.comment } : {}),
                    id: identity.id,
                    name: identity.name,
                    ...(identity.archived !== undefined ? { archived: identity.archived } : {}),
                  ...(identity.shown !== undefined ? { shown: identity.shown } : {}),
                  });
                }
              }
            }

            const depthValues = mockStations.map((station) => station.coordinates.z);
            const minDepth = depthValues.length > 0 ? Math.min(...depthValues) : 0;
            const maxDepth = depthValues.length > 0 ? Math.max(...depthValues) : 0;
            const shotCount =
              currentProject?.lines.reduce(
                (count: number, line) =>
                  count + ((line as { shots?: Array<{ length?: number }> }).shots?.length ?? 0),
                0
              ) ?? 0;
            // Surveyed length leaves out Reference shots, as the backend does (#689).
            const totalLength =
              currentProject?.lines.reduce((total: number, line) => {
                const shots = (line as { shots?: Array<{ length?: number; kind?: string }> }).shots ?? [];
                return (
                  total +
                  shots.reduce((sum, shot) => (shot.kind === 'Reference' ? sum : sum + (shot.length ?? 0)), 0)
                );
              }, 0) ?? 0;

            return {
              // Return a FRESH (deep-cloned) project each call, mirroring the real Tauri
              // IPC: the backend returns `project.clone()` serialized over IPC, so the
              // project AND every nested array (lines, zero_datums, loop_closures, …)
              // gets a new identity per call. The mock mutates those arrays in place
              // (e.g. lines.push in create_line, datums.push in set_zero_datum),
              // so returning the same reference froze #160's reference-keyed memos -
              // `useMemo([lines])` left the SectionsPanel empty even as fresh `stats`
              // showed the populated count. A deep clone keeps every consumer's
              // ref-identity check honest, not just the lines one. (Caused ~50
              // full-suite failures; smoke seeds once, so it never hit this.)
              project: currentProject ? withWireMerges(withDatumRoles(withShotCredit(structuredClone(currentProject)))) : currentProject,
              stations: mockStations,
              stats: {
                line_count: currentProject?.lines.length ?? 0,
                shot_count: shotCount,
                total_length: totalLength,
                min_depth: minDepth,
                max_depth: maxDepth,
                station_count: mockStations.length,
                junction_count: 0,
                loop_count: 0,
                penetration_distance: totalLength,
              },
              frozen_shots: [],
            };
          }

          case 'get_adjusted_stations': {
            // Closure-adjusted geometry view. The mock has no real least-squares
            // solver, so the adjusted geometry is identical to measured: reuse the
            // station array get_project_state builds.
            const state = mockHandler('get_project_state', args) as
              | { stations?: unknown[] }
              | null;
            return state?.stations ?? [];
          }

          case 'get_adjustment_report': {
            // What the closure-adjusted view left out (#737). The mock solves
            // nothing, so it skips nothing and nothing fails - unless a spec
            // plants a report on window.__MOCK_ADJUSTMENT_REPORT__.
            // A planted report may predate `far_gps_fixes` (#741); default it.
            const planted = (window as unknown as Record<string, unknown>).__MOCK_ADJUSTMENT_REPORT__;
            const empty = { skipped_closures: [], failures: [], far_gps_fixes: [] };
            return planted ? { ...empty, ...(planted as object) } : empty;
          }

          case 'get_surface_estimate':
            // The mock solves nothing: a spec plants the estimate it needs.
            return (window as unknown as Record<string, unknown>).__MOCK_SURFACE_ESTIMATE__ ?? { kind: 'no_gps' };

          case 'get_station_distances_from': {
            // Distance-gradient field (#34). No real graph in the mock - synthesize
            // distances from each station's mock x-coordinate (origin at x=0) so the
            // overlay + legend have finite values to render. `from` is ignored.
            const state = mockHandler('get_project_state', args) as
              | {
                  stations?: Array<{
                    station_ref: { line_id: number; station_index: number };
                    coordinates: { x: number; y: number; z: number };
                  }>;
                }
              | null;
            const stations = state?.stations ?? [];
            let max = 0;
            const distances = stations.map((s) => {
              const d = Math.abs(s.coordinates.x);
              if (d > max) max = d;
              return d;
            });
            return {
              distances,
              station_refs: stations.map((s) => s.station_ref),
              max_reachable: max,
            };
          }

          // Dive-plan persistence (#244). An in-memory mirror of the .plnx store.
          case 'list_dive_plans':
            return mockDivePlans.map((p) => ({
              id: p.id,
              name: p.name,
              created_at: p.created_at,
              updated_at: p.updated_at,
            }));
          case 'load_dive_plan': {
            const found = mockDivePlans.find((p) => p.id === args?.id);
            if (!found) throw new Error('That dive plan no longer exists.');
            // #310: this mock keeps a plan's refs POSITIONAL (unlike the real `.plnx`, which
            // canonicalizes to shot-uuid anchors on save), so the anchors below are derived
            // fresh at load time against the CURRENT survey - exactly what a real load would
            // hand back for a plan whose refs happen to still be current.
            const snap = (found.snapshot ?? {}) as {
              origin?: MockPlanRefLite | null;
              endpoint?: MockPlanRefLite | null;
              waypoints?: MockPlanRefLite[];
              marked_points?: Array<{ station: MockPlanRefLite; label?: string | null }>;
              stage_drop_overrides?: Array<MockPlanRefLite | null>;
            };
            return {
              meta: {
                id: found.id,
                name: found.name,
                created_at: found.created_at,
                updated_at: found.updated_at,
              },
              snapshot: found.snapshot,
              stale_ref_count: 0,
              anchors: {
                origin: refToAnchor(snap.origin ?? null),
                endpoint: refToAnchor(snap.endpoint ?? null),
                waypoints: (snap.waypoints ?? []).map((w) => refToAnchor(w)),
                marked_points: (snap.marked_points ?? []).map((m) => refToAnchor(m.station)),
                stage_drop_overrides: (snap.stage_drop_overrides ?? []).map((r) =>
                  refToAnchor(r ?? null),
                ),
              },
            };
          }
          case 'save_dive_plan': {
            const id = (args?.id ?? null) as number | null;
            const name = args?.name as string;
            const snapshot = args?.snapshot;
            const stamp = nextDivePlanStamp();
            if (id === null) {
              const plan = {
                id: mockDivePlanNextId,
                name,
                created_at: stamp,
                updated_at: stamp,
                snapshot,
              };
              mockDivePlanNextId += 1;
              mockDivePlans.push(plan);
              return {
                id: plan.id,
                name: plan.name,
                created_at: plan.created_at,
                updated_at: plan.updated_at,
              };
            }
            const existing = mockDivePlans.find((p) => p.id === id);
            if (!existing) throw new Error('That dive plan no longer exists.');
            existing.name = name;
            existing.updated_at = stamp;
            existing.snapshot = snapshot;
            return {
              id: existing.id,
              name: existing.name,
              created_at: existing.created_at,
              updated_at: existing.updated_at,
            };
          }
          case 'delete_dive_plan': {
            const before = mockDivePlans.length;
            mockDivePlans = mockDivePlans.filter((p) => p.id !== args?.id);
            if (mockDivePlans.length === before) {
              throw new Error('That dive plan no longer exists.');
            }
            return null;
          }

          // #310: anchor / re-resolve live plan pins across a survey edit. Recorded together in
          // one call log (both commands round-trip the same opaque anchor shape).
          case 'plan_anchors_for_refs': {
            const refs = (args?.refs ?? []) as Array<MockPlanRefLite | null>;
            const anchors = refs.map((ref) => refToAnchor(ref));
            const win = window as unknown as Record<string, unknown>;
            const calls = (win.__MOCK_ANCHOR_CALLS__ as unknown[]) ?? [];
            calls.push({ cmd: 'plan_anchors_for_refs', refs, anchors });
            win.__MOCK_ANCHOR_CALLS__ = calls;
            return anchors;
          }
          case 'plan_refs_for_anchors': {
            const anchors = (args?.anchors ?? []) as Array<MockPlanAnchor | null>;
            const refs = anchors.map((a) => anchorToRef(a));
            const win = window as unknown as Record<string, unknown>;
            const calls = (win.__MOCK_ANCHOR_CALLS__ as unknown[]) ?? [];
            calls.push({ cmd: 'plan_refs_for_anchors', anchors, refs });
            win.__MOCK_ANCHOR_CALLS__ = calls;
            return refs;
          }
          case 'compute_gas_reach_field': {
            // Record every call's inputs so drag e2e can assert the dragged station was sent as a
            // per-stage override (#246). Keyed on the camelCase arg the frontend actually invokes with.
            {
              const win = window as unknown as Record<string, unknown>;
              const calls = (win.__MOCK_GAS_REACH_CALLS__ as unknown[]) ?? [];
              calls.push({
                stageDropOverrides: args?.stageDropOverrides ?? [],
                endpoint: args?.endpoint ?? null,
                origin: args?.origin ?? null,
                // #298: the ordered way points, so an e2e can assert the pick reached the engine
                // and in what order.
                waypoints: args?.waypoints ?? [],
                // #317: the per-span speed + propulsion, so an e2e can assert a segment edit
                // reached the engine rather than only re-rendering the table.
                segments: args?.segments ?? [],
                // #317: the rig itself, so disabling it can be proven at the REQUEST - the
                // readout that gates on it also gates on the client-side `hasDpvRig` flag, which
                // flips a render tick before any recompute round-trips.
                dpv: (args?.gasConfig as { dpv?: unknown } | undefined)?.dpv ?? null,
              });
              win.__MOCK_GAS_REACH_CALLS__ = calls;
            }
            // Gas reachable-frontier field (#38). No real graph in the mock -
            // synthesize a field from each station's mock x-coordinate (origin at
            // x=0) so the overlay + legend + turn markers have finite values to
            // render. Diver/cylinders/gasConfig inputs are ignored; the budget is a
            // fixed plausible value so far-enough stations fall outside it.
            const state = mockHandler('get_project_state', args) as
              | {
                  stations?: Array<{
                    station_ref: { line_id: number; station_index: number };
                    coordinates: { x: number; y: number; z: number };
                  }>;
                }
              | null;
            const stations = state?.stations ?? [];
            const budget_litres = 1500;
            const gas_to_reach: (number | null)[] = stations.map((s) => Math.abs(s.coordinates.x) * 20);
            // #395: keep the LAST station genuinely UNCONNECTED (gas_to_reach null)
            // BEFORE computing `reachable` - mirrors the real backend invariant
            // (src-tauri/src/models/project/gas.rs: reachable requires g.is_finite())
            // so a null gas_to_reach can never pair with reachable:true. Specs can
            // then assert the three-way split: grey (unconnected, reachable:false,
            // gas_to_reach:null) vs dimmed-but-colored (beyond gas range,
            // reachable:false, gas_to_reach:non-null) vs reachable.
            if (gas_to_reach.length > 0) {
              gas_to_reach[gas_to_reach.length - 1] = null;
            }
            const reachable = gas_to_reach.map((g) => g !== null && g <= budget_litres);
            let max_reachable_gas = 0;
            for (let i = 0; i < gas_to_reach.length; i += 1) {
              const g = gas_to_reach[i];
              if (reachable[i] && g !== null && g !== undefined && g > max_reachable_gas) {
                max_reachable_gas = g;
              }
            }
            // Turn frontier: a reachable station whose next (by array order) is not
            // reachable - enough for the marker layer to render in the smoke test.
            const turn_frontier = stations
              .filter((_s, i) => reachable[i] && i + 1 < stations.length && !reachable[i + 1])
              .map((s) => s.station_ref);
            // Staged-strategy drops + the readout gauges (Half-Minus). Mirror the backend: only the
            // staged strategies carry drops, and only when the rig actually has enough Stage
            // cylinders (else it falls back to All-thirds). The endpoint, when given + reachable, is
            // the route target (else the deepest reachable station). Exact math is unit-tested in
            // Rust; the mock just produces plausible, shape-correct values for the UI wiring.
            const gasConfig = (args?.gasConfig ?? {}) as {
              default_reserve?: string;
              reserve_profile?: { stage_reserve_bar?: number; all_thirds_safety_margin_bar?: number };
              conservative_tank_gas?: boolean;
              swim_speed_m_per_min?: number;
              survey_speed_m_per_min?: number | null;
              dpv?: {
                primary?: { speed_m_per_min?: number; burn_minutes?: number };
                backup?: { speed_m_per_min?: number; burn_minutes?: number };
                range_reserve_fraction?: number;
              } | null;
            };
            const cylinders = (args?.cylinders ?? []) as Array<{
              role?: string;
              fill_bar?: number;
              water_volume_l?: number;
              rated_pressure_bar?: number;
              enabled?: boolean;
              usable_gas_bar?: number;
            }>;
            const requested = gasConfig.default_reserve ?? 'all_thirds';
            // Disabled tanks (#245) are excluded from the gauges/drops, mirroring the engine.
            const stageCyls = cylinders.filter((c) => c.role === 'stage' && c.enabled !== false);
            const required = requested === 'two_stage' ? 2 : requested === 'one_stage' ? 1 : 0;
            const effective = stageCyls.length >= required ? requested : 'all_thirds';
            const dropCount = effective === 'two_stage' ? 2 : effective === 'one_stage' ? 1 : 0;
            const reserve = gasConfig.reserve_profile?.stage_reserve_bar ?? 30;

            const reachableRefs = stations
              .filter((_s, i) => reachable[i])
              .map((s) => s.station_ref);
            let deepestIdx = -1;
            let deepestGas = -1;
            for (let i = 0; i < gas_to_reach.length; i += 1) {
              const g = gas_to_reach[i];
              if (reachable[i] && g !== null && g !== undefined && g > deepestGas) {
                deepestGas = g;
                deepestIdx = i;
              }
            }
            const endpoint = (args?.endpoint ?? null) as {
              line_id: number;
              station_index: number;
            } | null;
            const endpointReachable =
              endpoint != null &&
              reachableRefs.some(
                (r) =>
                  r.line_id === endpoint.line_id && r.station_index === endpoint.station_index,
              );
            const targetRef = endpointReachable
              ? endpoint
              : deepestIdx >= 0
                ? stations[deepestIdx].station_ref
                : null;
            const final_turn_ref = targetRef;
            // Mirrors the engine's own flag: true when the endpoint IS the target, false for the
            // deepest-in-budget fallback (no endpoint set, or one that cannot be used). The mock has
            // no partial walk toward an out-of-reach endpoint, so those two cases are all it can
            // distinguish - enough to keep the panel's two messages apart.
            const turn_toward_endpoint = endpointReachable && endpoint != null;
            // Drop stages: staged presets drop their first `dropCount` enabled stages; Free drops
            // every enabled stage with a positive usable (no cap). Each gets a ref, clamped to the
            // turnaround when the route is shorter - mirroring the engine so refs/bars/distances align.
            const dropSourceStages =
              effective === 'free'
                ? stageCyls.filter((c) => (c.usable_gas_bar ?? 0) > 0)
                : stageCyls.slice(0, dropCount);
            const stage_drop_refs = reachableRefs.length
              ? dropSourceStages.map(
                  (_c, i) => reachableRefs[Math.min(i + 1, reachableRefs.length - 1)],
                )
              : [];
            // Apply per-stage drop overrides (#246): pin a drop to its dragged station and flag it
            // over-reserve when that station sits DEEPER (more gas-to-reach) than the strategy drop.
            // ⚠ This is a DELIBERATELY simplified stand-in, NOT the engine's rule: the engine flags
            // over-reserve on `contribution > safe_in_litres` (with a pin-to-default no-op) and folds
            // the budget/turn/reach; the mock only moves the ref + sets a station-depth flag and keeps
            // the budget fixed. So the e2e asserts UI WIRING (colour, reset, warning) only; the flag
            // semantics + the recompute math are covered by the Rust unit tests, which are the source
            // of truth. A pin-to-default is a no-op here too (same station ⇒ not deeper ⇒ not flagged).
            const stageOverrides = (args?.stageDropOverrides ?? []) as Array<{
              line_id: number;
              station_index: number;
            } | null>;
            const gasAtRef = (r: { line_id: number; station_index: number }) => {
              const idx = stations.findIndex(
                (s) =>
                  s.station_ref.line_id === r.line_id &&
                  s.station_ref.station_index === r.station_index,
              );
              return idx >= 0 ? (gas_to_reach[idx] ?? 0) : 0;
            };
            const stage_drop_over_reserve = stage_drop_refs.map((defRef, i) => {
              const ov = stageOverrides[i];
              if (ov == null || defRef == null) return false;
              const over = gasAtRef(ov) > gasAtRef(defRef);
              stage_drop_refs[i] = ov;
              return over;
            });
            // Route legs to the target (consecutive reachable stations; the real graph path is
            // exercised in Rust). is_jump stays false - the seeded e2e lines carry no jumps.
            const route =
              targetRef != null
                ? reachableRefs
                    .slice(0, -1)
                    .map((from, i) => ({ from, to: reachableRefs[i + 1], is_jump: false }))
                : [];

            // Route physical metrics (#236) over the route's stations, in order (origin→turnaround),
            // derived from the route legs the mock returns - so it mirrors the backend's route_refs
            // CHAIN, not the full reachable set. NOTE: the seeded e2e cave is a single linear line
            // with no merge/closure ties, so this is an approximation for the linear seed, not a
            // re-implementation of the backend's tie-aware shortest path (exact math is Rust-tested).
            const coordByRef = new Map(
              stations.map((s) => [
                `${s.station_ref.line_id}:${s.station_ref.station_index}`,
                s.coordinates,
              ]),
            );
            const routeRefsOrdered =
              route.length > 0
                ? [route[0].from, ...route.map((leg) => leg.to)]
                : targetRef != null
                  ? [targetRef]
                  : [];
            const routePts = routeRefsOrdered
              .map((r) => coordByRef.get(`${r.line_id}:${r.station_index}`))
              .filter((c): c is { x: number; y: number; z: number } => c != null);
            let route_line_length_m = 0;
            let route_max_depth_m: number | null = null;
            let route_avg_depth_m: number | null = null;
            if (routePts.length > 0) {
              route_max_depth_m = Math.max(...routePts.map((c) => c.z));
              let depthLenSum = 0;
              for (let i = 1; i < routePts.length; i += 1) {
                const a = routePts[i - 1];
                const b = routePts[i];
                const seg = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
                route_line_length_m += seg;
                depthLenSum += seg * 0.5 * (a.z + b.z);
              }
              route_avg_depth_m =
                route_line_length_m > 0 ? depthLenSum / route_line_length_m : routePts[0].z;
            }

            const margin = gasConfig.reserve_profile?.all_thirds_safety_margin_bar ?? 0;
            const backCyls = cylinders.filter((c) => c.role === 'back_gas' && c.enabled !== false);
            const sumWv = backCyls.reduce((s, c) => s + (c.water_volume_l ?? 0), 0);
            const frac = effective === 'two_stage' ? 1 / 6 : effective === 'one_stage' ? 1 / 4 : 1 / 3;
            const avgStart =
              sumWv > 0
                ? backCyls.reduce((s, c) => s + (c.fill_bar ?? 0) * (c.water_volume_l ?? 0), 0) / sumWv
                : 0;
            // All-thirds turn rises by the safety margin (mock ignores Z: turn = avgStart·(1-⅓)+margin).
            const backgas_turn_bar =
              sumWv > 0
                ? Math.max(0, avgStart * (1 - frac) + (effective === 'all_thirds' ? margin : 0))
                : null;
            const stage_drop_bars = dropSourceStages.map((c) => {
              const fill = c.fill_bar ?? 0;
              const rated = c.rated_pressure_bar ?? fill;
              const basis = gasConfig.conservative_tank_gas !== false ? Math.min(fill, rated) : fill;
              if (effective === 'free') {
                const u = Math.max(0, Math.min(c.usable_gas_bar ?? 0, basis));
                return Math.max(0, fill - u);
              }
              return Math.min(basis, 0.5 * (basis + reserve));
            });
            // Cumulative swum distance to each drop ref along the route (aligned with stage_drop_refs).
            const cumDist: number[] = [];
            {
              let acc = 0;
              for (let i = 0; i < routePts.length; i += 1) {
                if (i > 0) {
                  const a = routePts[i - 1];
                  const b = routePts[i];
                  acc += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
                }
                cumDist.push(acc);
              }
            }
            const stage_drop_distances_m = stage_drop_refs.map((d) => {
              const j = routeRefsOrdered.findIndex(
                (r) => r.line_id === d.line_id && r.station_index === d.station_index,
              );
              return j >= 0 ? (cumDist[j] ?? 0) : 0;
            });
            // Per-row usable bar (#245), aligned 1:1 with INPUT cylinders (disabled/non-budget = 0).
            // The mock ignores the Z derate, so deliverable/water-vol ≈ fill. Rust unit tests pin
            // the exact math; this just gives the table shape-correct values.
            const isBudget = (r?: string) => r === 'back_gas' || r === 'stage';
            let enabledStageI = 0;
            const cylinder_usable_bars = cylinders.map((c) => {
              if (c.enabled === false) return 0;
              const fill = c.fill_bar ?? 0;
              const rated = c.rated_pressure_bar ?? fill;
              const basis = gasConfig.conservative_tank_gas !== false ? Math.min(fill, rated) : fill;
              if (effective === 'free') {
                // Clamp to `basis` (min(fill, rated) under conservative), matching the engine's
                // free_usable_bar - not raw fill - so the mock doesn't diverge on overfilled tanks.
                return isBudget(c.role) ? Math.max(0, Math.min(c.usable_gas_bar ?? 0, basis)) : 0;
              }
              if (effective === 'all_thirds') {
                // ⅓ less the safety margin (mock ignores Z), clamped ≥ 0 - mirrors the engine.
                return isBudget(c.role) ? Math.max(0, fill / 3 - margin) : 0;
              }
              if (c.role === 'back_gas') return frac * fill;
              if (c.role === 'stage') {
                const counted = enabledStageI < required;
                enabledStageI += 1;
                return counted ? Math.max(0, 0.5 * (basis - reserve)) : 0;
              }
              return 0;
            });
            // Cumulative gas at each way point (#298). Like the drop math above this is a
            // shape-correct stand-in, not the engine's multi-leg walk: it reports each way point's
            // own gas-to-reach (null when the station is not in the field at all, which is what
            // the panel's "unreachable" warning keys off) rather than accumulating the legs. The
            // real accumulation is unit-tested in Rust; the e2e asserts UI wiring only.
            const waypointArgs = (args?.waypoints ?? []) as Array<{
              line_id: number;
              station_index: number;
            }>;
            const waypoint_gas_litres = waypointArgs.map((w) => {
              const idx = stations.findIndex(
                (s) =>
                  s.station_ref.line_id === w.line_id &&
                  s.station_ref.station_index === w.station_index,
              );
              return idx >= 0 ? gas_to_reach[idx] : null;
            });
            // Round-trip dive profile (#299). Same standing as the metrics above: a shape-correct
            // stand-in over the linear e2e seed, not the engine's tie-aware, asymmetrically-priced
            // walk. It does honour the one property the UI is asserted on - the exit leg is swum at
            // `swim_speed_m_per_min` while the way in uses the survey speed when one is set - so a
            // spec can tell the two axes apart. The real engine additionally rides a SCOOTERED span
            // out at the span's own pace (#317); no spec asserts the exit half's numbers, so this
            // stand-in does not model that. The exact math is pinned by the Rust tests.
            const inSpeed = gasConfig.survey_speed_m_per_min ?? gasConfig.swim_speed_m_per_min ?? 10;
            const outSpeed = gasConfig.swim_speed_m_per_min ?? 10;
            const routeGasAt = (r: { line_id: number; station_index: number }) => {
              const idx = stations.findIndex(
                (s) =>
                  s.station_ref.line_id === r.line_id &&
                  s.station_ref.station_index === r.station_index,
              );
              return idx >= 0 ? (gas_to_reach[idx] ?? 0) : 0;
            };
            const outboundProfile = routeRefsOrdered.map((r, i) => ({
              route_index: i,
              station_ref: r,
              distance_m: cumDist[i] ?? 0,
              depth_m: routePts[i]?.z ?? 0,
              gas_l: routeGasAt(r),
              elapsed_min: (cumDist[i] ?? 0) / inSpeed,
              outbound: true,
            }));
            const turnPoint = outboundProfile[outboundProfile.length - 1];
            const totalOut = turnPoint?.distance_m ?? 0;
            const route_profile = [...outboundProfile];
            if (turnPoint) {
              let gas = turnPoint.gas_l;
              let elapsed = turnPoint.elapsed_min;
              for (let i = outboundProfile.length - 2; i >= 0; i -= 1) {
                const seg = outboundProfile[i + 1].distance_m - outboundProfile[i].distance_m;
                elapsed += seg / outSpeed;
                // Re-swim the leg's outbound cost, scaled by the speed ratio: faster out means less
                // time at depth, hence less gas. Enough for the UI, not the engine's real pricing.
                gas +=
                  (outboundProfile[i + 1].gas_l - outboundProfile[i].gas_l) * (inSpeed / outSpeed);
                route_profile.push({
                  ...outboundProfile[i],
                  distance_m: totalOut + (totalOut - outboundProfile[i].distance_m),
                  gas_l: gas,
                  elapsed_min: elapsed,
                  outbound: false,
                });
              }
            }
            // ⚠ Mock-only shortcut: a REF lookup, which is exactly the ambiguity the real engine's
            // route indices exist to remove (a way-point route revisits stations, and `findIndex`
            // matches the first pass). Adequate here because the seeded e2e cave is linear, so no
            // station appears twice - but do not read this as a model of the backend.
            // NOT filtered: the real engine maps `drop_indices` straight through, so this array is
            // always the same length as `stage_drop_refs` / `stage_drop_over_reserve`, and the
            // consumer indexes all three positionally. Dropping a miss would shift every later
            // entry and silently pin an over-reserve flag to the wrong stage. A miss surfaces as a
            // visibly wrong -1 instead, which is the direction a mock should fail in.
            const stage_drop_route_indices = stage_drop_refs.map((d) =>
              routeRefsOrdered.findIndex(
                (r) => r.line_id === d.line_id && r.station_index === d.station_index,
              ),
            );
            const waypoint_route_indices = waypointArgs.map((w) => {
              const j = routeRefsOrdered.findIndex(
                (r) => r.line_id === w.line_id && r.station_index === w.station_index,
              );
              return j >= 0 ? j : null;
            });
            // Scooter + per-segment readouts (#317). Same standing caveat as the drop math above:
            // a shape-correct stand-in for UI wiring, NOT the engine's rule. In particular the mock
            // does NOT enforce the range cap on `reachable` / `turn_frontier` - the engine ANDs it
            // into both masks, and the Rust unit tests are the source of truth for that. So an e2e
            // here may assert that the readout rows render the numbers it was handed; it may NOT
            // assert which stations grey out under a rig.
            //
            // With no rig (`dpv: null`, which is what both mock config blocks ship) every value
            // below is inert, so the 31 existing gas specs - all calibrated against the fixed
            // 1500 L budget and `|x| * 20` field - are untouched.
            const segmentArgs = (args?.segments ?? []) as Array<{
              speed_m_per_min?: number | null;
              on_scooter?: boolean;
            }>;
            const rig = gasConfig.dpv ?? null;
            const unitRange = (u?: { speed_m_per_min?: number; burn_minutes?: number }) =>
              (u?.speed_m_per_min ?? 0) * (u?.burn_minutes ?? 0);
            // Twin of `MAX_DPV_RANGE_RESERVE_FRACTION` (src-tauri/src/config/gas.rs) and its
            // frontend mirror (`MAX_DPV_RANGE_RESERVE_FRACTION` in GasSettings.tsx) - both clamp
            // the reserve fraction to [0, 0.9] before applying it.
            const clampedReserveFraction = Math.min(
              0.9,
              Math.max(0, rig?.range_reserve_fraction ?? 0),
            );
            const scooter_range_limit_m = rig
              ? Math.max(
                  0,
                  Math.min(unitRange(rig.primary), unitRange(rig.backup)) *
                    (1 - clampedReserveFraction),
                )
              : null;
            // Which segment each route leg belongs to: way points split the route, so leg j sits in
            // the segment named by how many way points the route has already passed at that point.
            const routeIndexOf = (r: { line_id: number; station_index: number }) =>
              routeRefsOrdered.findIndex(
                (x) => x.line_id === r.line_id && x.station_index === r.station_index,
              );
            const waypointRouteIdx = waypointArgs.map(routeIndexOf).filter((i) => i >= 0);
            const segmentAtLeg = (legIdx: number) =>
              waypointRouteIdx.filter((wi) => wi <= legIdx).length;
            // Twin of `MIN_SEGMENT_SPEED_M_PER_MIN`/`MAX_SEGMENT_SPEED_M_PER_MIN` in gas/scooter.rs
            // ([0.1, 1000] m/min) - the engine falls back to the plan speed outside this range
            // rather than accepting whatever was stored, and the mock must refuse the same values
            // or an e2e asserting an out-of-range speed's effect could pass against the mock while
            // diverging from the backend.
            const isSegmentSpeedInRange = (v: number | null | undefined): v is number =>
              typeof v === 'number' && v >= 0.1 && v <= 1000;
            let scooter_distance_m = 0;
            let route_runtime_min: number | null = null;
            if (routePts.length > 1) {
              let minutes = 0;
              for (let i = 1; i < routePts.length; i += 1) {
                const a = routePts[i - 1];
                const b = routePts[i];
                const seg = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
                const s = segmentArgs[segmentAtLeg(i - 1)];
                // A span with no speed of its own is flown at the PLAN's speed, not a hardcoded
                // one - mirroring `resolve_segments` (gas/scooter.rs). Getting this wrong is how
                // the real engine once stopped honouring the configured swim speed entirely.
                const speed = isSegmentSpeedInRange(s?.speed_m_per_min) ? s.speed_m_per_min : inSpeed;
                minutes += seg / speed;
                if (rig && s?.on_scooter) scooter_distance_m += seg;
              }
              route_runtime_min = minutes;
            }
            // The park point is DERIVED, never placed: the boundary after the last scootered
            // segment. Null when nothing is scootered, and when the units are carried all the way
            // to the turnaround (the last segment is scootered, so its boundary is the turn).
            let scooter_drop_ref: { line_id: number; station_index: number } | null = null;
            if (rig) {
              let lastOn = -1;
              for (let i = 0; i < segmentArgs.length; i += 1) {
                if (segmentArgs[i]?.on_scooter) lastOn = i;
              }
              if (lastOn >= 0 && lastOn + 1 < segmentArgs.length) {
                scooter_drop_ref = waypointArgs[lastOn] ?? null;
              }
            }
            // NOT `scooter_distance_m > scooter_range_limit_m` - that is verbatim the naive
            // per-route comparison `GasReachField::turn_on_scooter_range`'s own doc
            // (models/project/gas/model.rs) says the UI must not re-derive: the route already
            // stops at whichever cap bound first, so the two read as merely equal in exactly
            // the case being asked about. No spec asserts this value; hardcoded false rather
            // than guess at the real (cave-scoped) rule.
            const turn_on_scooter_range = false;
            return {
              station_refs: stations.map((s) => s.station_ref),
              gas_to_reach,
              reachable,
              turn_frontier,
              max_reachable_gas,
              budget_litres,
              route,
              stage_drop_refs,
              final_turn_ref,
              turn_toward_endpoint,
              backgas_turn_bar,
              stage_drop_bars,
              stage_drop_over_reserve,
              stage_drop_distances_m,
              cylinder_usable_bars,
              route_line_length_m,
              route_max_depth_m,
              route_avg_depth_m,
              waypoint_gas_litres,
              route_profile,
              stage_drop_route_indices,
              waypoint_route_indices,
              scooter_distance_m,
              scooter_range_limit_m,
              scooter_drop_ref,
              route_runtime_min,
              turn_on_scooter_range,
            };
          }

          case 'get_along_line_distance': {
            // Ruler along-line distance (#26). No real survey graph in the mock -
            // return a deterministic distance and draw the first couple of shots
            // of endpoint `a`'s line so the readout + path have something to show.
            const endpointA = (args?.a ?? null) as { line_id?: number } | null;
            const lines = (currentProject?.lines ?? []) as Array<{ id: number; shots: Array<{ id: number }> }>;
            const sec = lines.find((s) => s.id === endpointA?.line_id) ?? lines[0];
            const path_shots = sec
              ? (sec.shots ?? []).slice(0, 2).map((sh, i) => ({
                  line_id: sec.id, shot_id: sh.id, t_start: 0, t_end: 1, from_a_start: i * 6.17, from_a_end: (i + 1) * 6.17,
                }))
              : [];
            // Stations bounding those shots (one more than the shot count).
            const path_stations = sec
              ? Array.from({ length: path_shots.length + 1 }, (_, i) => ({ line_id: sec.id, station_index: i }))
              : [];
            return { along_line: 12.34, path_shots, path_stations };
          }

          // create_line_and_merge (#327): create_line plus the merge of the new
          // line's station onto an existing one, and the optional Section, as
          // ONE undo step (the structural snapshot `undo` restores).
          case 'create_line':
          case 'create_line_and_merge': {
            if (cmd === 'create_line_and_merge' && currentProject) {
              structuralUndo.push(structuredClone({ project: currentProject, joins: colocatedJoins }));
            }
            lineCounter++;
            // What reached the backend, so a spec can prove that a drop on open
            // space is ONE command with its `placement` (#920), and which
            // station a line was joined to.
            {
              const win = window as unknown as Record<string, unknown>;
              const calls = (win.__MOCK_CREATE_LINE_CALLS__ as unknown[]) ?? [];
              calls.push(structuredClone({ command: cmd, args: args ?? null }));
              win.__MOCK_CREATE_LINE_CALLS__ = calls;
            }
            const rawShots = Array.isArray(args?.shots) ? (args?.shots as Array<Record<string, unknown>>) : [];
            const shots = rawShots.map((shot, index) => ({
              id: mockShotId(lineCounter, index),
              // #310: a deterministic, stable uuid per shot - the neighbour-pair anchors above
              // key off this, exactly as the real backend keys off `Shot.uuid`.
              uuid: `mock-shot-uuid-${mockShotId(lineCounter, index)}`,
              azimuth_in: (shot.azimuth_in as number) ?? 0,
              azimuth_out: (shot.azimuth_out as number) ?? 0,
              length: (shot.length as number) ?? 0,
              depth_in: (shot.depth_in as number) ?? 0,
              depth_out: (shot.depth_out as number) ?? 0,
              pitch_in: (shot.pitch_in as number | null | undefined) ?? null,
              pitch_out: (shot.pitch_out as number | null | undefined) ?? null,
              left: (shot.left as number | null | undefined) ?? null,
              right: (shot.right as number | null | undefined) ?? null,
              up: (shot.up as number | null | undefined) ?? null,
              down: (shot.down as number | null | undefined) ?? null,
              comment: (shot.comment as string | null | undefined) ?? null,
              kind: (shot.kind as string | undefined) ?? 'Normal',
              marker_index: (shot.marker_index as number | null | undefined) ?? null,
              temperature: (shot.temperature as number | null | undefined) ?? null,
              // Per-shot credit (New Line puts its pills on every shot).
              ...(shot.credit ? { credit: structuredClone(shot.credit) } : {}),
            }));
            // `LineData.surveyor/date` are the backend's legacy TEMPLATE for
            // shots with no credit of their own; honour what the caller sent
            // (New Line sends null), defaulting only when the key is absent.
            const line = {
              id: lineCounter,
              name: (args?.name as string) ?? `Line ${lineCounter}`,
              surveyor: args && 'surveyor' in args ? ((args.surveyor as string | null) ?? null) : 'Test Surveyor',
              date: args && 'date' in args ? ((args.date as string | null) ?? null) : new Date().toISOString().split('T')[0],
              color: '#3b82f6',
              direction: args?.direction === 'out' ? 'out' : 'in',
              shots,
            };
            // #327: an optional target Section, as the backend's create_line takes it.
            const targetSection = args?.caveSectionId as number | null | undefined;
            if (targetSection !== null && targetSection !== undefined) {
              Object.assign(line, { cave_section_id: targetSection });
            }
            currentProject?.lines.push(line);
            if (cmd === 'create_line_and_merge' && currentProject) {
              const stationA = { line_id: lineCounter, station_index: (args?.importStationIndex as number) ?? 0 };
              const stationB = args?.targetStation as { line_id: number; station_index: number } | undefined;
              if (stationB) {
                mergeStationCalls.push({ stationA, stationB });
                (currentProject.station_merges as Array<{
                  station_a: { line_id: number; station_index: number };
                  station_b: { line_id: number; station_index: number };
                }>).push({ station_a: stationA, station_b: stationB });
              }
            }
            return { success: true, line, line_id: lineCounter, line_ids: [], warnings: [], error: null };
          }

          // Sections (#327): named groupings of lines, kept on the mock project
          // the way the backend keeps them (`cave_sections`, `cave_section_id`).
          case 'create_cave_section': {
            if (!currentProject) return { success: false, warnings: [], error: 'No project open', line_ids: [] };
            const sections = (currentProject.cave_sections ??= []);
            const name = String(args?.name ?? '').trim();
            if (!name) return { success: false, warnings: [], error: 'A section needs a name', line_ids: [] };
            if (sections.some((s) => s.name === name)) {
              return { success: false, warnings: [], error: `There is already a section named "${name}"`, line_ids: [] };
            }
            // One undo step, like the backend's (the structural snapshot `undo` restores).
            structuralUndo.push(structuredClone({ project: currentProject, joins: colocatedJoins }));
            const id = currentProject.next_cave_section_id ?? 0;
            currentProject.next_cave_section_id = id + 1;
            sections.push({ id, name, color: String(args?.color ?? '#4ecdc4') });
            const members = (args?.lineIds as number[] | undefined) ?? [];
            for (const line of currentProject.lines as Array<{ id: number; cave_section_id?: number }>) {
              if (members.includes(line.id)) line.cave_section_id = id;
            }
            return { success: true, warnings: [], error: null, line_ids: [], cave_section_id: id };
          }

          case 'update_cave_section': {
            const section = currentProject?.cave_sections?.find((s) => s.id === args?.caveSectionId);
            if (!section) return { success: false, warnings: [], error: 'Section not found', line_ids: [] };
            if (typeof args?.name === 'string') {
              const name = args.name.trim();
              if (!name) return { success: false, warnings: [], error: 'A section needs a name', line_ids: [] };
              if (currentProject?.cave_sections?.some((s) => s.id !== section.id && s.name === name)) {
                return { success: false, warnings: [], error: `There is already a section named "${name}"`, line_ids: [] };
              }
            }
            structuralUndo.push(structuredClone({ project: currentProject, joins: colocatedJoins }));
            if (typeof args?.name === 'string') section.name = args.name.trim();
            if (typeof args?.color === 'string') section.color = args.color;
            return { success: true, warnings: [], error: null, line_ids: [] };
          }

          case 'delete_cave_section': {
            if (currentProject?.cave_sections) {
              structuralUndo.push(structuredClone({ project: currentProject, joins: colocatedJoins }));
              currentProject.cave_sections = currentProject.cave_sections.filter((s) => s.id !== args?.caveSectionId);
              for (const line of currentProject.lines as Array<{ cave_section_id?: number }>) {
                if (line.cave_section_id === args?.caveSectionId) delete line.cave_section_id;
              }
            }
            return { success: true, warnings: [], error: null, line_ids: [] };
          }

          case 'move_lines_to_cave_section': {
            const target = args?.caveSectionId as number | null | undefined;
            const ids = (args?.lineIds as number[] | undefined) ?? [];
            if (currentProject) structuralUndo.push(structuredClone({ project: currentProject, joins: colocatedJoins }));
            for (const line of (currentProject?.lines ?? []) as Array<{ id: number; cave_section_id?: number }>) {
              if (!ids.includes(line.id)) continue;
              if (target === null || target === undefined) delete line.cave_section_id;
              else line.cave_section_id = target;
            }
            return { success: true, warnings: [], error: null, line_ids: [] };
          }

          case 'apply_cave_section_color': {
            const section = currentProject?.cave_sections?.find((s) => s.id === args?.caveSectionId);
            if (!section) {
              return { success: false, warnings: [], error: 'Section not found', line_ids: [] };
            }
            const lines = (currentProject?.lines ?? []) as Array<{ cave_section_id?: number; color?: string }>;
            const changed = lines.some((l) => l.cave_section_id === section.id && l.color !== section.color);
            if (!changed) {
              return { success: true, warnings: [], error: null, line_ids: [], no_change: true };
            }
            structuralUndo.push(structuredClone({ project: currentProject, joins: colocatedJoins }));
            for (const line of lines) {
              if (line.cave_section_id === section.id) line.color = section.color;
            }
            return { success: true, warnings: [], error: null, line_ids: [] };
          }

          case 'import_lines': {
            console.log('[Mock IPC] import_lines called with:', args);
            const rawLines = Array.isArray(args?.lines) ? (args?.lines as Array<Record<string, unknown>>) : [];
            if (rawLines.length === 0) {
              // Mirrors the real backend's `lines.is_empty()` early return
              // (execute_import_lines, command_import.rs): no receipt when
              // nothing was imported.
              return { success: true, warnings: [], error: null, line_ids: [] };
            }
            if (!currentProject) {
              const now = new Date().toISOString();
              lineCounter = 0;
              currentProject = {
                id: 1,
                name: 'Imported Project',
                location: null,
                created_at: now,
                modified_at: now,
                file_path: null,
                lines: [],
                station_merges: [],
                zero_datums: [],
                loop_closures: [],
              };
            }
            const importedLines = rawLines.map((lineData) => {
              lineCounter++;
              const rawShots = Array.isArray(lineData.shots) ? (lineData.shots as Array<Record<string, unknown>>) : [];
              // The backend's import overrides (`command_import.rs`): the dialog's
              // Surveyors / Explorers / date, when sent, REPLACE what each shot's
              // own credit said; otherwise the shot keeps the credit it arrived with.
              const setSurveyors = Array.isArray(lineData.surveyors)
                ? mockDedupe(lineData.surveyors as MockPerson[])
                : undefined;
              const setExplorers = Array.isArray(lineData.explorers)
                ? mockDedupe(lineData.explorers as MockPerson[])
                : undefined;
              const overrideDate = typeof lineData.override_date === 'string' ? lineData.override_date : undefined;
              const importedCredit = (shot: Record<string, unknown>): { credit?: MockCredit } => {
                const own = (shot.credit as MockCredit | undefined) ?? { surveyors: [], explorers: [], date: null };
                const credit: MockCredit = {
                  surveyors: setSurveyors ?? own.surveyors,
                  explorers: setExplorers ?? own.explorers,
                  date: overrideDate ?? own.date,
                };
                const empty = credit.surveyors.length === 0 && credit.explorers.length === 0 && credit.date === null;
                return empty ? {} : { credit: structuredClone(credit) };
              };
              const shots = rawShots.map((shot, index) => ({
                ...importedCredit(shot),
                id: mockShotId(lineCounter, index),
                azimuth_in: (shot.azimuth_in as number) ?? 0,
                azimuth_out: (shot.azimuth_out as number) ?? 0,
                length: (shot.length as number) ?? 0,
                depth_in: (shot.depth_in as number) ?? 0,
                depth_out: (shot.depth_out as number) ?? 0,
                pitch_in: (shot.pitch_in as number | null | undefined) ?? null,
                pitch_out: (shot.pitch_out as number | null | undefined) ?? null,
                left: (shot.left as number | null | undefined) ?? null,
                right: (shot.right as number | null | undefined) ?? null,
                up: (shot.up as number | null | undefined) ?? null,
                down: (shot.down as number | null | undefined) ?? null,
                comment: (shot.comment as string | null | undefined) ?? null,
                kind: (shot.kind as string | undefined) ?? 'Normal',
                marker_index: (shot.marker_index as number | null | undefined) ?? null,
                temperature: (shot.temperature as number | null | undefined) ?? null,
              }));
              const line = {
                id: lineCounter,
                name: (lineData.name as string) ?? `Line ${lineCounter}`,
                // The legacy template for uncredited shots. An explicit null (every
                // import dialog now sends one) means none; only a config built
                // without the key gets the fixture default.
                surveyor: lineData.surveyor === undefined ? 'Test Surveyor' : (lineData.surveyor as string | null),
                date: (lineData.date as string) ?? new Date().toISOString().split('T')[0],
                color: (lineData.color as string) ?? '#3b82f6',
                direction: (lineData.direction as string) ?? 'in',
                shots,
              };
              currentProject?.lines.push(line);
              const stationNames = Array.isArray(lineData.station_names)
                ? (lineData.station_names as Array<[number, string]>)
                : [];
              for (const [stationIndex, name] of stationNames) {
                if (stationIndex <= shots.length) mockStationNames[`${line.id}:${stationIndex}`] = name;
              }
              return line;
            });
            const lineIds = importedLines.map((line) => line.id as number);
            const importedShotCount = importedLines.reduce(
              (sum, line) => sum + (line.shots as unknown[]).length,
              0
            );
            const sourceLabel = (args?.sourceLabel as string | null | undefined) ?? null;
            const sourceFileName = (args?.sourceFileName as string | null | undefined) ?? null;
            const linesFoundArg = (args?.linesFound as number | null | undefined) ?? null;
            return {
              success: true,
              warnings: [],
              error: null,
              line_ids: lineIds,
              ...(lineIds[0] != null ? { line_id: lineIds[0] } : {}),
              lines: importedLines,
              import_receipt: {
                source_format: sourceLabel ?? 'MNemo DMP',
                file_name: sourceFileName ?? '',
                lines_found: linesFoundArg ?? lineIds.length,
                lines_imported: lineIds.length,
                shot_count: importedShotCount,
                closures_requested: 0,
                closures_created: 0,
                unit_conversion: null,
                warnings: [],
                info: [],
              },
            };
          }

          case 'execute_walls_import': {
            // Record the import args (selectedSurveys, includeSplays, …) for
            // assertions, then return a one-line success so the dialog runs
            // its "imported" exit path (not the "nothing imported" branch).
            wallsImportCalls.push({ ...(args ?? {}) });
            const wallsPath = (args?.path as string | undefined) ?? '';
            const wallsFileName = wallsPath.split('/').pop() ?? wallsPath;
            return {
              success: true,
              warnings: [],
              error: null,
              line_ids: [1],
              line_id: 1,
              import_receipt: {
                source_format: 'Walls',
                file_name: wallsFileName,
                lines_found: 1,
                lines_imported: 1,
                shot_count: 0,
                closures_requested: 0,
                closures_created: 0,
                unit_conversion: null,
                warnings: [],
                info: [],
              },
            };
          }

          // File hash tracking for duplicate detection
          case 'calculate_file_hash':
            // Return a mock SHA256 hash based on path for consistency
            return `mock_hash_${(args?.path as string)?.split('/').pop() ?? 'unknown'}`;

          case 'check_duplicate_import':
            // Configurable via __MOCK_SET_CHECK_DUPLICATE_RESULT__
            return mockCheckDuplicateResult;

          case 'parse_gpx': {
            return buildMockGpxFile(args?.path as string | undefined);
          }

          case 'execute_gpx_import': {
            const importWaypoints = (args?.importWaypoints as boolean | undefined) ?? false;
            const importTracks = (args?.importTracks as boolean | undefined) ?? false;
            const importRoutes = (args?.importRoutes as boolean | undefined) ?? false;
            const depthInverted = (args?.depthInverted as boolean | undefined) ?? false;
            const filePath = (args?.path as string | undefined) ?? null;
            const linePlacements = (Array.isArray(args?.linePlacements) ? args?.linePlacements : []) as Array<{
              line_index?: number;
              placement?: {
                type?: string;
                station_index?: number;
                coordinates?: { latitude: number; longitude: number; depth_reference: number };
              };
              name?: string | null;
              color?: string;
            }>;

            if (!currentProject) {
              const now = new Date().toISOString();
              lineCounter = 0;
              currentProject = {
                id: 1,
                name: 'Imported Project',
                location: null,
                created_at: now,
                modified_at: now,
                file_path: null,
                lines: [],
                station_merges: [],
                zero_datums: [],
                loop_closures: [],
              };
            }

            const gpxFile = buildMockGpxFile(filePath);
            const placementMap = new Map<number, typeof linePlacements[number]>();
            for (const placement of linePlacements) {
              const lineIndex = placement.line_index;
              if (typeof lineIndex === 'number' && !placementMap.has(lineIndex)) {
                placementMap.set(lineIndex, placement);
              }
            }

            const takenNames = new Set<string>(
              ((currentProject?.lines as Array<{ name?: unknown }> | undefined) ?? [])
                .map((l) => (typeof l.name === 'string' ? l.name.trim() : ''))
                .filter((n) => n.length > 0),
            );
            let nextAutoLineNumber = 1;
            const claimLineName = (raw: string | null): string => {
              const trimmed = raw?.trim() ?? '';
              if (!trimmed) {
                while (takenNames.has(`Line ${nextAutoLineNumber}`)) {
                  nextAutoLineNumber += 1;
                }
                const generated = `Line ${nextAutoLineNumber}`;
                nextAutoLineNumber += 1;
                takenNames.add(generated);
                return generated;
              }
              if (!takenNames.has(trimmed)) {
                takenNames.add(trimmed);
                return trimmed;
              }
              let suffix = 2;
              while (takenNames.has(`${trimmed} (${suffix})`)) {
                suffix += 1;
              }
              const deduped = `${trimmed} (${suffix})`;
              takenNames.add(deduped);
              return deduped;
            };

            const createdLineIds: number[] = [];
            let backendLineIndex = 0;
            let gpxShotCount = 0;

            const appendLine = (
              name: string,
              shots: Array<Record<string, unknown>>,
              color: string,
              datum:
                | {
                    stationIndex: number;
                    gps: { latitude: number; longitude: number; depth_reference: number };
                  }
                | null
            ) => {
              lineCounter += 1;
              const lineId = lineCounter;
              // toShot() numbers shots 1..n before the destination line is
              // known; re-key them onto this line's band so GPX-imported
              // lines carry the same line-encoded ids as every other path.
              const encodedShots = shots.map((shot, idx) => ({
                ...shot,
                id: mockShotId(lineId, idx),
              }));
              const line = {
                id: lineId,
                name,
                surveyor: 'GPX Import',
                date: new Date().toISOString().split('T')[0] ?? '',
                color,
                direction: 'in',
                shots: encodedShots,
              };
              currentProject?.lines.push(line);
              createdLineIds.push(lineId);
              gpxShotCount += encodedShots.length;
              if (datum) {
                (currentProject?.zero_datums as Array<{
                  station_ref: { line_id: number; station_index: number };
                  gps: { latitude: number; longitude: number; depth_reference: number };
                }>).push({
                  station_ref: { line_id: lineId, station_index: datum.stationIndex },
                  gps: datum.gps,
                });
              }
            };

            if (importWaypoints) {
              gpxFile.waypoints.forEach((wpt) => {
                appendLine(
                  claimLineName(wpt.name),
                  [],
                  '#4a90d9',
                  {
                    stationIndex: 0,
                    gps: {
                      latitude: wpt.latitude,
                      longitude: wpt.longitude,
                      depth_reference: 0,
                    },
                  }
                );
                backendLineIndex += 1;
              });
            }

            if (importTracks) {
              gpxFile.tracks.forEach((track) => {
                const trimmedTrackName = track.name?.trim() || null;
                track.segments.forEach((segment, segmentIndex) => {
                  if (segment.points.length < 2) {
                    backendLineIndex += 1;
                    return;
                  }
                  const shots = segment.points.slice(1).map((point, idx) =>
                    toShot(segment.points[idx]!, point, idx + 1, depthInverted)
                  );
                  const placement = placementMap.get(backendLineIndex);
                  const placementDatum =
                    placement?.placement?.type === 'zero_datum' && placement.placement.coordinates
                      ? {
                          stationIndex: placement.placement.station_index ?? 0,
                          gps: placement.placement.coordinates,
                        }
                      : segment.points[0]
                        ? {
                            stationIndex: 0,
                            gps: {
                              latitude: segment.points[0].latitude,
                              longitude: segment.points[0].longitude,
                              depth_reference: 0,
                            },
                          }
                        : null;

                  const overrideName = placement?.name?.trim() || null;
                  const defaultName =
                    track.segments.length === 1
                      ? trimmedTrackName
                      : `${trimmedTrackName ?? 'Track'} seg ${segmentIndex + 1}`;
                  appendLine(
                    claimLineName(overrideName ?? defaultName),
                    shots,
                    placement?.color ?? '#3b82f6',
                    placementDatum
                  );
                  backendLineIndex += 1;
                });
              });
            }

            if (importRoutes) {
              gpxFile.routes.forEach((route) => {
                if (route.points.length < 2) {
                  backendLineIndex += 1;
                  return;
                }
                const shots = route.points.slice(1).map((point, idx) =>
                  toShot(route.points[idx]!, point, idx + 1, depthInverted)
                );
                const placement = placementMap.get(backendLineIndex);
                const placementDatum =
                  placement?.placement?.type === 'zero_datum' && placement.placement.coordinates
                    ? {
                        stationIndex: placement.placement.station_index ?? 0,
                        gps: placement.placement.coordinates,
                      }
                    : route.points[0]
                      ? {
                          stationIndex: 0,
                          gps: {
                            latitude: route.points[0].latitude,
                            longitude: route.points[0].longitude,
                            depth_reference: 0,
                          },
                        }
                      : null;

                const overrideName = placement?.name?.trim() || null;
                const defaultName = route.name?.trim() || null;
                appendLine(
                  claimLineName(overrideName ?? defaultName),
                  shots,
                  placement?.color ?? '#22c55e',
                  placementDatum
                );
                backendLineIndex += 1;
              });
            }

            if (currentProject) {
              currentProject.modified_at = new Date().toISOString();
            }

            const gpxFileName = (filePath ?? '').split('/').pop() ?? filePath ?? '';
            return {
              success: true,
              warnings: [],
              error: null,
              line_ids: createdLineIds,
              ...(createdLineIds[0] != null ? { line_id: createdLineIds[0] } : {}),
              import_receipt: {
                source_format: 'GPX',
                file_name: gpxFileName,
                lines_found: createdLineIds.length,
                lines_imported: createdLineIds.length,
                shot_count: gpxShotCount,
                closures_requested: 0,
                closures_created: 0,
                unit_conversion: null,
                warnings: [],
                info: [],
              },
            };
          }

          case 'parse_tml':
            return buildMockTmlFile(args?.path as string | undefined);

          case 'execute_tml_import': {
            tmlImportCalls.push({ ...(args ?? {}) });
            const tmlPath = (args?.path as string | undefined) ?? '';
            const includeExcluded = (args?.includeExcluded as boolean | undefined) ?? false;
            const virtualShotMode = (args?.virtualShotMode as string | null | undefined) ?? null;
            const tmlFile = buildMockTmlFile(tmlPath);

            if (!currentProject) {
              const now = new Date().toISOString();
              lineCounter = 0;
              currentProject = {
                id: 1,
                name: 'Imported Project',
                location: null,
                created_at: now,
                modified_at: now,
                file_path: null,
                lines: [],
                station_merges: [],
                zero_datums: [],
                loop_closures: [],
              };
            }

            const commentsOnStations = (args?.commentsOnStations as boolean | undefined) ?? true;

            // Import-space station index per shot ID, mirroring the real
            // converter's id_to_import_loc (parsers/tml.rs): Closure rows and
            // (by default) excluded shots never enter the map; the shot at kept
            // index i ends at station i+1. Placements and closures below both
            // resolve through this, so exclusion renumbering behaves like the
            // real import.
            // #425: `null` selects every line; a list selects those indices.
            // Deselected lines contribute nothing to `idToImportLoc` either,
            // mirroring `build_selection_index` - which is what makes a
            // dependent line fall back to the origin instead of pointing at
            // a line that was never created.
            const rawSelection = args?.selectedLines as number[] | null | undefined;
            const selectedLines = rawSelection ? new Set(rawSelection) : null;
            const isLineSelected = (i: number) =>
              selectedLines === null || selectedLines.has(i);
            const keptByLine: Array<{ tmlIndex: number; shots: typeof tmlFile.lines[number]['shots'] }> = [];
            const idToImportLoc = new Map<number, [number, number]>();
            tmlFile.lines.forEach((tmlSection, tmlIndex) => {
              if (!isLineSelected(tmlIndex)) return;
              const kept = tmlSection.shots.filter(
                (shot) => shot.shot_type !== 'Closure' && (includeExcluded || !shot.excluded)
              );
              keptByLine.push({ tmlIndex, shots: kept });
              kept.forEach((shot, keptIdx) => idToImportLoc.set(shot.id, [tmlIndex, keptIdx + 1]));
            });

            // ZWSP marker split (core/comment_split.rs): lines prefixed with
            // U+200B are shot-comment lines (marker stripped); unmarked lines
            // are station comments routed to the shot's "to" station. A bare
            // Ariane comment has no markers, so it peels entirely to the
            // station when commentsOnStations is on.
            const splitComment = (raw: string | null): { shot: string | null; station: string | null } => {
              if (!raw) return { shot: null, station: null };
              const shotLines: string[] = [];
              const stationLines: string[] = [];
              for (const textLine of raw.split('\n')) {
                if (textLine.startsWith('\u200B')) shotLines.push(textLine.slice(1));
                else stationLines.push(textLine);
              }
              return {
                shot: shotLines.length ? shotLines.join('\n') : null,
                station: stationLines.length ? stationLines.join('\n') : null,
              };
            };

            const createdIdByTmlIndex = new Map<number, number>();
            const tmlSectionIds: number[] = [];
            let tmlShotCount = 0;
            for (const { tmlIndex, shots: keptShots } of keptByLine) {
              if (keptShots.length === 0) continue;
              const tmlSection = tmlFile.lines[tmlIndex];
              lineCounter += 1;
              const lineId = lineCounter;
              currentProject?.lines.push({
                id: lineId,
                name: tmlSection.name,
                surveyor: tmlSection.surveyor,
                date: tmlSection.date,
                color: tmlSection.color,
                direction: 'in',
                shots: keptShots.map((shot, index) => {
                  const split = commentsOnStations
                    ? splitComment(shot.comment)
                    : { shot: shot.comment, station: null };
                  if (split.station) {
                    // Station comments live in the mock's station-comment
                    // store, same as set_station_comment writes - the project
                    // state derives stations per refresh and threads these in.
                    mockStationComments[`${lineId}:${index + 1}`] = split.station;
                  }
                  return {
                    id: mockShotId(lineId, index),
                    // Same stable-uuid idiom as create_line above: the real
                    // backend never produces a uuid-less shot.
                    uuid: `mock-shot-uuid-${mockShotId(lineId, index)}`,
                    azimuth_in: shot.azimuth,
                    azimuth_out: shot.azimuth,
                    length: shot.length,
                    // Depths pass through UNCHANGED: the real converter stores
                    // the parsed positive-down absolute depths verbatim in
                    // ShotData (normalize_tml_shot in parsers/tml.rs) - no
                    // sign flip, no rebasing.
                    depth_in: shot.depth_in,
                    depth_out: shot.depth,
                    // inclination_to_pitch (parsers/tml.rs): pitch is +down,
                    // Ariane inclination negates unless exactly zero; always
                    // Some(...) on the real path, so never null here.
                    pitch_in: shot.inclination === 0 ? 0 : -shot.inclination,
                    pitch_out: null,
                    left: shot.left,
                    right: shot.right,
                    up: shot.up,
                    down: shot.down,
                    comment: split.shot,
                    // DELIBERATELY UNMODELED: the real backend's Auto mode runs
                    // the #27 chain rule (classify_virtual_shots in
                    // src-tauri/src/models/project/classify.rs) over the merged
                    // station graph; this mock reduces it to a ternary, so under
                    // 'Auto' the kind below can DISAGREE with the real backend.
                    // Specs must not assert virtual-shot kinds under Auto - only
                    // under the unconditional overrides (AllJumps/AllReferences),
                    // which bypass the chain rule in the real backend too. Also
                    // unmodeled: the effective_start_id fallback and the
                    // topological re-sort of forward references (this fixture
                    // never produces either).
                    kind:
                      shot.shot_type === 'Virtual'
                        ? virtualShotMode === 'AllReferences'
                          ? 'Reference'
                          : 'Jump'
                        : 'Normal',
                    marker_index: null,
                    temperature: null,
                  };
                }),
              });
              createdIdByTmlIndex.set(tmlIndex, lineId);
              tmlSectionIds.push(lineId);
              tmlShotCount += keptShots.length;
            }

            // Placement, as determine_placement + FromImporting do it: line
            // 0 sits at the origin (no GPS in this fixture); every later
            // line resolves its start_ariane_id through id_to_import_loc
            // and, when the target lives in another line, station 0 of the
            // new line merges with the target station
            // (command_import.rs, ImportPlacement::FromImporting ->
            // merge_stations).
            for (const { tmlIndex } of keptByLine) {
              if (tmlIndex === 0) continue;
              const lineId = createdIdByTmlIndex.get(tmlIndex);
              if (lineId == null) continue;
              const startId = tmlFile.lines[tmlIndex].start_ariane_id;
              const target = startId >= 0 ? idToImportLoc.get(startId) : undefined;
              if (!target || target[0] === tmlIndex) continue;
              const targetLineId = createdIdByTmlIndex.get(target[0]);
              if (targetLineId == null) continue;
              (currentProject?.station_merges as Array<{
                station_a: { line_id: number; station_index: number };
                station_b: { line_id: number; station_index: number };
              }>).push({
                station_a: { line_id: lineId, station_index: 0 },
                station_b: { line_id: targetLineId, station_index: target[1] },
              });
            }

            // Loop closures, as the real import scan does it (parsers/tml.rs
            // closure extraction over id_to_import_loc): every Closure row
            // whose from_id AND closure_to_id both resolve to kept shots
            // becomes a loop closure; either endpoint filtered means the
            // closure is dropped. closures_requested mirrors the converter's
            // already-filtered list length, so requested == created here.
            let closuresCreated = 0;
            const loopClosures = (currentProject?.loop_closures ?? []) as Array<{
              id: bigint;
              station_a: { line_id: number; station_index: number };
              station_b: { line_id: number; station_index: number };
              path_length: number;
              misclosure_distance: number;
              error_percentage: number;
              horizontal_misclosure: number;
              vertical_misclosure: number;
              strategy: string;
              is_aligned: boolean;
            }>;
            for (const tmlSection of tmlFile.lines) {
              for (const shot of tmlSection.shots) {
                if (shot.shot_type !== 'Closure' || shot.closure_to_id < 0) continue;
                const from = idToImportLoc.get(shot.from_id);
                const to = idToImportLoc.get(shot.closure_to_id);
                if (!from || !to) continue;
                const fromLineId = createdIdByTmlIndex.get(from[0]);
                const toLineId = createdIdByTmlIndex.get(to[0]);
                if (fromLineId == null || toLineId == null) continue;
                const maxExistingId = loopClosures.reduce(
                  (maxId, closure) => (closure.id > maxId ? closure.id : maxId),
                  0n
                );
                loopClosures.push({
                  id: maxExistingId + 1n,
                  station_a: { line_id: fromLineId, station_index: from[1] },
                  station_b: { line_id: toLineId, station_index: to[1] },
                  path_length: 0,
                  misclosure_distance: 0,
                  error_percentage: 0,
                  horizontal_misclosure: 0,
                  vertical_misclosure: 0,
                  strategy: 'Batch',
                  is_aligned: false,
                });
                closuresCreated += 1;
              }
            }

            if (currentProject) {
              currentProject.modified_at = new Date().toISOString();
            }

            return {
              success: true,
              warnings: [],
              error: null,
              line_ids: tmlSectionIds,
              ...(tmlSectionIds[0] != null ? { line_id: tmlSectionIds[0] } : {}),
              import_receipt: {
                source_format: 'Ariane TML',
                file_name: tmlPath.split('/').pop() ?? tmlPath,
                lines_found: tmlFile.lines.length,
                lines_imported: tmlSectionIds.length,
                shot_count: tmlShotCount,
                closures_requested: closuresCreated,
                closures_created: closuresCreated,
                unit_conversion:
                  tmlFile.unit === 'Imperial' ? 'Lengths converted from feet to meters' : null,
                warnings: [],
              },
            };
          }

          case 'import_dmp': {
            return {
              version: 5,
              lines: [
                {
                  name: 'Main Passage',
                  direction: 'in',
                  date: new Date().toISOString().split('T')[0],
                  shots: [
                    {
                      shot_type: 'Standard',
                      heading_in: 45,
                      heading_out: 50, // both forward readings
                      length: 10.5,
                      depth_in: -2.0,
                      depth_out: -2.5,
                      pitch_in: 0,
                      pitch_out: 0,
                      left: 1.5,
                      right: 2.3,
                      up: 3.0,
                      down: 0.8,
                      temperature: 18.5,
                      hour: 10,
                      minute: 30,
                      second: 0,
                      marker_index: 0,
                      comment: 'Entrance point with good visibility',
                    },
                    {
                      shot_type: 'Standard',
                      heading_in: 90,
                      heading_out: 95, // both forward readings
                      length: 15.2,
                      depth_in: -2.5,
                      depth_out: -5.0,
                      pitch_in: 5,
                      pitch_out: 5,
                      left: 0.5,
                      right: 0.7,
                      up: 1.2,
                      down: 1.5,
                      temperature: 18.3,
                      hour: 10,
                      minute: 35,
                      second: 0,
                      marker_index: 1,
                      // No comment - testing undefined case
                    },
                    {
                      shot_type: 'Standard',
                      heading_in: 135,
                      heading_out: 140, // both forward readings
                      length: 8.0,
                      depth_in: -5.0,
                      depth_out: -3.0,
                      pitch_in: -10,
                      pitch_out: -10,
                      left: 4.2,
                      right: 3.8,
                      up: 5.0,
                      down: 2.0,
                      temperature: 18.0,
                      hour: 10,
                      minute: 40,
                      second: 0,
                      marker_index: 2,
                      comment: 'Large chamber with stalactites on ceiling, white formations visible on right wall',
                    },
                  ],
                },
                {
                  name: 'Side Tunnel',
                  direction: 'out',
                  date: new Date().toISOString().split('T')[0],
                  shots: [
                    {
                      shot_type: 'Standard',
                      heading_in: 270,
                      heading_out: 275, // both forward readings
                      length: 5.0,
                      depth_in: -3.0,
                      depth_out: -4.0,
                      pitch_in: 0,
                      pitch_out: 0,
                      left: 0,
                      right: 0,
                      up: 0,
                      down: 0,
                      temperature: 17.5,
                      hour: 11,
                      minute: 0,
                      second: 0,
                      marker_index: 0,
                      comment: 'Narrow restriction',
                    },
                    {
                      shot_type: 'Standard',
                      heading_in: 280,
                      heading_out: 285, // both forward readings
                      length: 7.5,
                      depth_in: -4.0,
                      depth_out: -6.0,
                      pitch_in: 0,
                      pitch_out: 0,
                      left: 0,
                      right: 0,
                      up: 0,
                      down: 0,
                      temperature: 17.2,
                      hour: 11,
                      minute: 5,
                      second: 0,
                      marker_index: 1,
                      // No comment
                    },
                  ],
                },
                {
                  name: 'Mixed LRUD Line',
                  direction: 'in',
                  date: new Date().toISOString().split('T')[0],
                  shots: [
                    {
                      shot_type: 'Standard',
                      heading_in: 180,
                      heading_out: 185, // both forward readings
                      length: 12.0,
                      depth_in: -1.0,
                      depth_out: -2.0,
                      pitch_in: 8.0,
                      pitch_out: 0,
                      left: 2.5,
                      right: 0,
                      up: 4.0,
                      down: 0,
                      temperature: 19.0,
                      hour: 12,
                      minute: 0,
                      second: 0,
                      marker_index: 0,
                    },
                    {
                      shot_type: 'Standard',
                      heading_in: 190,
                      heading_out: 195, // both forward readings
                      length: 9.0,
                      depth_in: -2.0,
                      depth_out: -3.0,
                      pitch_in: 0,
                      pitch_out: 12.0,
                      left: 0,
                      right: 1.8,
                      up: 0,
                      down: 3.2,
                      temperature: 18.8,
                      hour: 12,
                      minute: 5,
                      second: 0,
                      marker_index: 1,
                    },
                    {
                      shot_type: 'Standard',
                      heading_in: 200,
                      heading_out: 205, // both forward readings
                      length: 50.5,
                      depth_in: -3.0,
                      depth_out: -8.0,
                      pitch_in: 6.0,
                      pitch_out: 10.0,
                      left: 10.5,
                      right: 15.2,
                      up: 20.0,
                      down: 8.5,
                      temperature: 18.5,
                      hour: 12,
                      minute: 10,
                      second: 0,
                      marker_index: 2,
                    },
                  ],
                },
                {
                  name: 'Undefined LRUD Line',
                  direction: 'in',
                  date: new Date().toISOString().split('T')[0],
                  shots: [
                    {
                      shot_type: 'Standard',
                      heading_in: 90,
                      heading_out: 95, // both forward readings
                      length: 6.0,
                      depth_in: -2.0,
                      depth_out: -3.0,
                      pitch_in: 0,
                      pitch_out: 0,
                      // LRUD fields completely omitted (undefined)
                      temperature: 18.0,
                      hour: 14,
                      minute: 0,
                      second: 0,
                      marker_index: 0,
                    },
                    {
                      shot_type: 'Standard',
                      heading_in: 100,
                      heading_out: 105, // both forward readings
                      length: 8.0,
                      depth_in: -3.0,
                      depth_out: -4.0,
                      pitch_in: 0,
                      pitch_out: 0,
                      // Partial LRUD - only left and up defined
                      left: 1.2,
                      up: 2.5,
                      // right and down are undefined
                      temperature: 17.8,
                      hour: 14,
                      minute: 5,
                      second: 0,
                      marker_index: 1,
                    },
                  ],
                },
                {
                  name: 'Empty Line',
                  direction: 'in',
                  date: new Date().toISOString().split('T')[0],
                  shots: [],
                },
                {
                  name: 'Validation Test Line',
                  direction: 'in',
                  date: new Date().toISOString().split('T')[0],
                  shots: [
                    {
                      // Shot with warning: length exceeds max (50.0m)
                      shot_type: 'Standard',
                      heading_in: 45,
                      heading_out: 46,
                      length: 55.0,
                      depth_in: -1.0,
                      depth_out: -2.0,
                      pitch_in: 0,
                      pitch_out: 0,
                      left: 1.0,
                      right: 1.0,
                      up: 1.0,
                      down: 1.0,
                      temperature: 18.0,
                      hour: 15,
                      minute: 0,
                      second: 0,
                      marker_index: 0,
                      comment: 'Long shot - exceeds max length',
                    },
                    {
                      // Shot with error: azimuth out of range
                      shot_type: 'Standard',
                      heading_in: 400,
                      heading_out: 45,
                      length: 10.0,
                      depth_in: -2.0,
                      depth_out: -3.0,
                      pitch_in: 0,
                      pitch_out: 0,
                      left: 1.0,
                      right: 1.0,
                      up: 1.0,
                      down: 1.0,
                      temperature: 18.0,
                      hour: 15,
                      minute: 5,
                      second: 0,
                      marker_index: 1,
                      comment: 'Invalid azimuth - out of range',
                    },
                    {
                      // Shot with warning: excessive depth change
                      shot_type: 'Standard',
                      heading_in: 90,
                      heading_out: 91,
                      length: 8.0,
                      depth_in: -3.0,
                      depth_out: -15.0,
                      pitch_in: 0,
                      pitch_out: 0,
                      left: 1.0,
                      right: 1.0,
                      up: 1.0,
                      down: 1.0,
                      temperature: 18.0,
                      hour: 15,
                      minute: 10,
                      second: 0,
                      marker_index: 2,
                      comment: 'Excessive depth change',
                    },
                    {
                      // Shot with warning: LRUD exceeds max
                      shot_type: 'Standard',
                      heading_in: 120,
                      heading_out: 121,
                      length: 6.0,
                      depth_in: -15.0,
                      depth_out: -16.0,
                      pitch_in: 0,
                      pitch_out: 0,
                      left: 60.0,
                      right: 1.0,
                      up: 1.0,
                      down: 1.0,
                      temperature: 18.0,
                      hour: 15,
                      minute: 15,
                      second: 0,
                      marker_index: 3,
                      comment: 'Large LRUD value',
                    },
                  ],
                },
              ],
            };
          }

          case 'merge_stations': {
            console.log('[Mock IPC] merge_stations called with:', args);
            const stationA = (args?.stationA ?? args?.station_a) as
              | { line_id: number; station_index: number }
              | undefined;
            const stationB = (args?.stationB ?? args?.station_b) as
              | { line_id: number; station_index: number }
              | undefined;
            if (stationA && stationB) {
              mergeStationCalls.push({ stationA, stationB });
              if (currentProject) {
                // RS 4.1: `keep` (a Station ID) names the station every line
                // shows; absent, the first slot in line order is kept.
                const keep = args?.keep;
                // Renames must answer every collision the keep's preview
                // lists (NameTaken otherwise, as the backend refuses).
                if (Array.isArray(args?.renames)) {
                  const preview = mockMergePreview(stationA, stationB);
                  const keepId = typeof keep === 'number' ? keep : preview.default_keep;
                  const option = preview.keeps.find((k) => k.keep === keepId);
                  const unanswered = option ? mockUnanswered(option.collisions, args.renames) : null;
                  if (unanswered) return { success: false, error: unanswered };
                }
                const lines = currentProject.lines as Array<{ id: number }>;
                const merges = currentProject.station_merges as Array<{
                  station_a: MockStationRef;
                  station_b: MockStationRef;
                }>;
                const before = mockJunctions(lines, merges);
                const juncA = before.get(mockSlotKey(stationA)) ?? [stationA];
                const juncB = before.get(mockSlotKey(stationB)) ?? [stationB];
                const keptA = mockKeptOf(before, stationA);
                const keptB = mockKeptOf(before, stationB);
                const keptSlot =
                  typeof keep === 'number' ? mockSlotOfId(before, [stationA, stationB], keep) : undefined;
                if (keptSlot) {
                  for (const m of [
                    ...(before.get(mockSlotKey(stationA)) ?? [stationA]),
                    ...(before.get(mockSlotKey(stationB)) ?? [stationB]),
                  ]) {
                    mockKeptSlots.delete(mockSlotKey(m));
                  }
                  mockKeptSlots.add(mockSlotKey(keptSlot));
                }
                merges.push({
                  station_a: stationA,
                  station_b: stationB,
                });
                // RS-FX4: the junction not kept is archived whole: its
                // members archived under its kept station are now archived
                // under that station (their `into`).
                const after = mockJunctions(lines, merges);
                const keptNow = mockSlotKey(mockKeptOf(after, stationA));
                const [retired, retiredKept] = juncA.some((m) => mockSlotKey(m) === keptNow)
                  ? [juncB, keptB]
                  : [juncA, keptA];
                for (const m of retired) {
                  const key = mockSlotKey(m);
                  if (key !== mockSlotKey(retiredKept) && !mockRecordOwner.has(key)) {
                    mockRecordOwner.set(key, mockSlotKey(retiredKept));
                  }
                }
                mockApplyRenames(args?.renames);
              }
            }
            return { success: true, line_ids: [] };
          }

          case 'execute_batch': {
            // Mock execute batch - track calls for assertions and return success
            console.log('[Mock IPC] execute_batch called with:', args);
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_EXECUTE_BATCH_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args?.commands ?? null);
            win.__MOCK_EXECUTE_BATCH_CALLS__ = calls;
            // Apply contained update_shot commands to currentProject (reusing
            // the update_shot mutation) so a multi-cell paste/fill survives
            // the store's post-command refresh. Nested batch payloads bypass
            // Tauri's top-level camelCase conversion and stay snake_case.
            const commands = (Array.isArray(args?.commands) ? args?.commands : []) as Array<
              Record<string, unknown>
            >;
            // The real execute_batch is all-or-nothing: it snapshots the WHOLE
            // project (`capture_project_snapshot`) and restores on any
            // sub-command failure. Snapshot the whole thing here too - a
            // lines-only snapshot would leave the station
            // refs and the comment map half-mirrored after a failed multi-line
            // reverse (#24), i.e. exactly the half-applied state the batching
            // exists to prevent, in the mock that is supposed to pin it.
            // Closure IDs are BigInts. Keep them intact through rollback and undo.
            const projectBefore = structuredClone(currentProject);
            const joinsBefore = structuredClone(colocatedJoins);
            const commentsBefore = { ...mockStationComments };
            const namesBefore = { ...mockStationNames };
            const nameSteps = mockNameUndo.length;
            let createdShotId: number | undefined;
            // #24: entries accumulate ACROSS sub-commands, in step order and with repeats -
            // each carries the shot count in force at its own step, which is what lets the
            // frontend compose rather than replay. A batch reversing the same line twice
            // must therefore emit two entries, not one.
            const reversedLines: Array<{ line_id: number; shot_count: number }> = [];
            const creditStep: MockCreditStep = [];
            mockCreditBatchStep = creditStep;
            for (const command of commands) {
              let result:
                | {
                    success?: boolean;
                    error?: string;
                    // Always present on a real CommandResult (#441), unlike
                    // `reversed_lines` which the wire genuinely omits.
                    line_ids?: number[];
                    reversed_lines?: Array<{ line_id: number; shot_count: number }>;
                  }
                | undefined;
              if (command?.type === 'update_shot') {
                result = mockHandler('update_shot', {
                  lineId: command.line_id,
                  shotId: command.shot_id,
                  updates: command.updates,
                }) as typeof result;
              } else if (command?.type === 'create_shot') {
                // A data-table paste past a line's last shot appends the rest.
                const created = mockHandler('create_shot', {
                  lineId: command.line_id,
                  shot: command.shot,
                  afterShotId: command.after_shot_id ?? null,
                  beforeShotId: command.before_shot_id ?? null,
                }) as typeof result & { shot_id?: number };
                createdShotId = created?.shot_id ?? createdShotId;
                result = created;
              } else if (command?.type === 'set_station_name') {
                result = mockHandler('set_station_name', { stationRef: command.station_ref, name: command.name }) as typeof result;
              } else if (command?.type === 'set_station_comment') {
                result = mockHandler('set_station_comment', { stationRef: command.station_ref, comment: command.comment }) as typeof result;
              } else if (command?.type === 'untrack_import') {
                // Rides the withdrawal batch (#394) so a re-import of the same
                // file is not reported as a duplicate. This mock does not keep
                // hash SETS (`check_line_hashes` answers false for everything
                // and `check_duplicate_import` reads one configurable flag), so
                // the faithful replay is to clear that flag.
                mockCheckDuplicateResult = false;
                result = { success: true, line_ids: [] };
              } else if (command?.type === 'delete_line') {
                // Withdrawing an abandoned import (#394) removes N lines in
                // ONE batch, so the batch has to replay it or a cancelled DMP
                // import would look like it kept everything.
                result = mockHandler('delete_line', {
                  lineId: command.line_id,
                }) as typeof result;
              } else if (command?.type === 'update_line_metadata') {
                // Edit Line's Save: a rename beside the credit edit, one step.
                result = mockHandler('update_line', {
                  lineId: command.line_id,
                  updates: command.updates,
                }) as typeof result;
              } else if (command?.type === 'edit_shot_credit') {
                // Data-table paste / fill of the credit columns (one per shot).
                result = mockHandler('edit_shot_credit', {
                  targets: command.targets,
                  edit: command.edit,
                }) as typeof result;
              } else if (command?.type === 'reverse_line') {
                // Multi-line reverse (#24) is batched so it is atomic and
                // costs one undo, so the batch has to replay it too.
                result = mockHandler('reverse_line', {
                  lineId: command.line_id,
                  swapLeftRight: command.swap_left_right,
                }) as typeof result;
                if (result?.reversed_lines) {
                  reversedLines.push(...result.reversed_lines);
                }
              }
              if (result && result.success === false) {
                mockCreditBatchStep = null;
                colocatedJoins = joinsBefore;
                if (currentProject && projectBefore) {
                  Object.assign(currentProject, projectBefore);
                }
                for (const key of Object.keys(mockStationComments)) {
                  delete mockStationComments[key];
                }
                Object.assign(mockStationComments, commentsBefore);
                for (const key of Object.keys(mockStationNames)) delete mockStationNames[key];
                Object.assign(mockStationNames, namesBefore);
                mockNameUndo.length = nameSteps;
                return result;
              }
            }
            mockCreditBatchStep = null;
            // Shot and comment handlers capture individual snapshots when called
            // directly. A batch has one pre-edit snapshot for the whole range.
            if (commands.some(c => c.type === 'update_shot' || c.type === 'create_shot' || (c.type === 'set_station_comment' && win.__E2E_MOCK_UNDO_EDITS__))) {
              structuralUndo.push({ project: projectBefore, joins: joinsBefore, comments: commentsBefore, names: namesBefore });
              mockNameUndo.length = nameSteps;
            }
            if (creditStep.length > 0) {
              mockCreditUndo.push(creditStep);
              mockCreditRedo.length = 0;
            }
            return {
              success: true,
              line_ids: [],
              ...(createdShotId !== undefined ? { shot_id: createdShotId } : {}),
              ...(reversedLines.length > 0 ? { reversed_lines: reversedLines } : {}),
            };
          }

          case 'check_merge_connectivity': {
            // Mock connectivity check
            // Default: not connected but merge allowed (opens merge dialog)
            // Tests can override via __MOCK_CONNECTIVITY_RESULT__
            console.log('[Mock IPC] check_merge_connectivity called with:', args);
            const mockConnectivity = (window as unknown as Record<string, unknown>).__MOCK_CONNECTIVITY_RESULT__ as {
              connected: boolean;
              preview: unknown | null;
            } | undefined;
            if (mockConnectivity) {
              return mockConnectivity;
            }
            const mergeA = (args?.stationA ?? args?.station_a) as MockStationRef | undefined;
            const mergeB = (args?.stationB ?? args?.station_b) as MockStationRef | undefined;
            return {
              connected: false,
              preview: null,
              can_merge: true,
              reason: null,
              ...(mergeA && mergeB && currentProject ? { merge_preview: mockMergePreview(mergeA, mergeB) } : {}),
            };
          }

          case 'create_loop_closure': {
            console.log('[Mock IPC] create_loop_closure called with:', args);
            const stationA = (args?.stationA ?? args?.station_a) as
              | { line_id: number; station_index: number }
              | undefined;
            const stationB = (args?.stationB ?? args?.station_b) as
              | { line_id: number; station_index: number }
              | undefined;
            const closureStrategy = (args?.closureStrategy ?? args?.closure_strategy) as string | undefined;
            if (!stationA || !stationB) {
              return { success: false, error: 'Missing closure stations' };
            }
            // RS 5.2: `keep` (a Station ID) names the end kept; the other end
            // is archived (it shows the kept end). Absent: keep both names.
            const keep = args?.keep;

            if (currentProject) {
              const loopClosures = currentProject.loop_closures as Array<{
                id: bigint;
                station_a: { line_id: number; station_index: number };
                station_b: { line_id: number; station_index: number };
                path_length: number;
                misclosure_distance: number;
                error_percentage: number;
                horizontal_misclosure: number;
                vertical_misclosure: number;
                strategy: string;
                is_aligned: boolean;
                archived?: unknown;
              }>;

              const alreadyExists = loopClosures.some((closure) => {
                const direct =
                  closure.station_a.line_id === stationA.line_id &&
                  closure.station_a.station_index === stationA.station_index &&
                  closure.station_b.line_id === stationB.line_id &&
                  closure.station_b.station_index === stationB.station_index;
                const reverse =
                  closure.station_a.line_id === stationB.line_id &&
                  closure.station_a.station_index === stationB.station_index &&
                  closure.station_b.line_id === stationA.line_id &&
                  closure.station_b.station_index === stationA.station_index;
                return direct || reverse;
              });
              if (alreadyExists) {
                return { success: false, error: 'A loop closure already exists between these stations.' };
              }
              // RS 5.2: a keep C1 or C2 forbids refuses (InvalidKeep). A
              // closure makes loop ends only, which repeat no name (RS-FX5),
              // so there is no collision to answer.
              if (typeof keep === 'number') {
                const naming = mockClosureNaming(stationA, stationB);
                if (!naming.allowed.includes(keep)) {
                  return { success: false, error: `Station ${keep} is not one this can keep` };
                }
              }

              const maxExistingId = loopClosures.reduce(
                (maxId, closure) => (closure.id > maxId ? closure.id : maxId),
                0n
              );
              const nextId = maxExistingId + 1n;

              const junctions = mockJunctions(
                currentProject.lines as Array<{ id: number }>,
                (currentProject.station_merges ?? []) as Array<{ station_a: MockStationRef; station_b: MockStationRef }>,
              );
              const idOf = (ref: MockStationRef) => mockNodeIdentity(junctions, ref);
              const archivedEnd =
                typeof keep !== 'number'
                  ? undefined
                  : idOf(stationB).id === keep
                    ? ('a' as const)
                    : idOf(stationA).id === keep
                      ? ('b' as const)
                      : undefined;
              const archive = (end: 'a' | 'b') => {
                const hidden = idOf(end === 'a' ? stationA : stationB);
                const kept = idOf(end === 'a' ? stationB : stationA);
                return {
                  end,
                  station: { id: hidden.id, name: hidden.name, home_line: hidden.kept.line_id },
                  shown_as: { id: kept.id, name: kept.name, home_line: kept.kept.line_id },
                };
              };
              loopClosures.push({
                id: nextId,
                station_a: stationA,
                station_b: stationB,
                path_length: 0,
                misclosure_distance: 0,
                error_percentage: 0,
                horizontal_misclosure: 0,
                vertical_misclosure: 0,
                strategy: closureStrategy ?? 'Batch',
                is_aligned: false,
                ...(archivedEnd !== undefined ? { archived: archive(archivedEnd) } : {}),
              });
              mockApplyRenames(args?.renames);
            }

            return { success: true, line_ids: [] };
          }

          case 'remove_loop_closure': {
            console.log('[Mock IPC] remove_loop_closure called with:', args);
            const closureIdRaw = args?.closureId ?? args?.closure_id;
            if (closureIdRaw === undefined || closureIdRaw === null) {
              return { success: false, error: 'Missing closure ID' };
            }
            const closureId =
              typeof closureIdRaw === 'bigint'
                ? closureIdRaw
                : typeof closureIdRaw === 'number'
                  ? BigInt(closureIdRaw)
                  : typeof closureIdRaw === 'string'
                    ? BigInt(closureIdRaw)
                    : null;
            if (closureId === null) {
              return { success: false, error: 'Invalid closure ID' };
            }

            if (!currentProject) {
              return { success: false, error: 'No project open' };
            }

            const loopClosures = currentProject.loop_closures as Array<Parameters<typeof mockRemovalNaming>[0]>;
            const closureIndex = loopClosures.findIndex((closure) => closure.id === closureId);
            if (closureIndex < 0) {
              return { success: false, error: 'Loop closure not found' };
            }
            // Renames must answer what comes back's collisions (NameTaken).
            const removalUnanswered = mockUnanswered(
              mockRemovalNaming(loopClosures[closureIndex]!).collisions,
              args?.renames,
            );
            if (removalUnanswered) return { success: false, error: removalUnanswered };

            loopClosures.splice(closureIndex, 1);
            mockApplyRenames(args?.renames);
            return { success: true, line_ids: [] };
          }

          case 'preview_remove_loop_closure': {
            const closureIdRaw = args?.closureId ?? args?.closure_id;
            const closures = (currentProject?.loop_closures ?? []) as Array<Parameters<typeof mockRemovalNaming>[0]>;
            const closure = closures.find((c) => String(c.id) === String(closureIdRaw));
            if (!closure) return { success: false, error: 'Loop closure not found' };
            return mockRemovalNaming(closure);
          }

          case 'preview_loop_closure': {
            const stationA = (args?.stationA ?? args?.station_a) as MockStationRef | undefined;
            const stationB = (args?.stationB ?? args?.station_b) as MockStationRef | undefined;
            if (!stationA || !stationB || !currentProject) {
              return { success: false, error: 'Missing closure stations' };
            }
            return mockClosureNaming(stationA, stationB);
          }

          case 'preview_station_identity': {
            // RS 5.4: whose station the slot shows, and what a rename or a
            // comment edit through it changes.
            const stationRef = (args?.stationRef ?? args?.station_ref) as MockStationRef | undefined;
            if (!stationRef || !currentProject) return { success: false, error: 'Station not found' };
            const lines = currentProject.lines as Array<{ id: number }>;
            const junctions = mockJunctions(
              lines,
              (currentProject.station_merges ?? []) as Array<{ station_a: MockStationRef; station_b: MockStationRef }>,
            );
            const closures = (currentProject.loop_closures ?? []) as Array<{
              id: bigint;
              station_a: MockStationRef;
              station_b: MockStationRef;
              archived?: { end: 'a' | 'b' };
            }>;
            const identity = mockSlotIdentity(junctions, stationRef, closures);
            const node = mockNodeIdentity(junctions, stationRef);
            // The station a Detach of the line gives back (RS-FX4): the
            // record naming it, or the one it was archived under.
            let own = identity.archived?.find((r) => r.lines.includes(stationRef.line_id));
            for (let hops = 0; own?.into !== undefined && hops < (identity.archived?.length ?? 0); hops++) {
              const owner: MockRecord | undefined = identity.archived?.find((r) => r.id === own?.into);
              if (!owner) break;
              own = owner;
            }
            const shownLines = new Set((junctions.get(mockSlotKey(stationRef)) ?? [stationRef]).map((m) => m.line_id));
            return {
              station: stationRef,
              node: node.id,
              shown: {
                id: identity.shown?.id ?? identity.id,
                name: identity.name,
                ...(identity.comment !== undefined ? { comment: identity.comment } : {}),
                home_line: identity.shown?.home_line ?? node.kept.line_id,
              },
              lines: lines.map((l) => l.id).filter((id) => shownLines.has(id)),
              foreign: identity.shown?.foreign ?? false,
              ...(identity.shown?.loop_closure !== undefined ? { loop_closure: identity.shown.loop_closure } : {}),
              ...(own ? { own_station: { id: own.id, name: own.name, home_line: own.lines[0] ?? stationRef.line_id } } : {}),
            };
          }

          case 'unmerge_stations': {
            // Detach the slot's line from the station it shares with other
            // lines (plan 5.2): the slot gets a station of its own, the other
            // lines stay joined. A slot on no junction is a no-op (E6).
            console.log('[Mock IPC] unmerge_stations called with:', args);
            const stationRef = (args?.stationRef ?? args?.station_ref) as MockStationRef | undefined;
            const restKeep = args?.restKeep ?? args?.rest_keep;
            if (stationRef) {
              // The dialog's answers must answer the collisions the preview
              // lists (NameTaken otherwise), and `restKeep` picks the record.
              const preview = mockDetachPreview(stationRef, stationRef.line_id, restKeep);
              const unanswered = 'collisions' in preview ? mockUnanswered(preview.collisions, args?.renames) : null;
              if (unanswered) return { success: false, error: unanswered };
              const refused = mockDetachSlot(stationRef, restKeep);
              if (refused) return { success: false, error: refused };
            }
            mockApplyRenames(args?.renames);
            return { success: true, line_ids: [] };
          }

          case 'preview_detach_line': {
            console.log('[Mock IPC] preview_detach_line called with:', args);
            return mockDetachPreview(
              (args?.stationRef ?? args?.station_ref) as MockStationRef | undefined,
              Number(args?.lineId ?? args?.line_id),
              args?.restKeep ?? args?.rest_keep,
            );
          }

          case 'unmerge_station_pair': {
            console.log('[Mock IPC] unmerge_station_pair called with:', args);
            const stationA = (args?.stationA ?? args?.station_a) as { line_id: number; station_index: number } | undefined;
            const stationB = (args?.stationB ?? args?.station_b) as { line_id: number; station_index: number } | undefined;
            if (!stationA || !stationB) {
              return { success: false, error: 'Missing station pair' };
            }

            unmergeStationPairCalls.push({ stationA, stationB });

            // Any two slots of one station are a pair (E6); the pair form
            // detaches the PARTNER's line, stationB's (plan 9.3).
            const sameStation =
              mockSlotKey(stationA) !== mockSlotKey(stationB) &&
              mockJunctionSlots(stationA).some((m) => mockSlotKey(m) === mockSlotKey(stationB));
            if (!currentProject || !sameStation) {
              return { success: false, error: 'Stations are not directly merged' };
            }
            const restKeep = args?.restKeep ?? args?.rest_keep;
            const preview = mockDetachPreview(stationB, stationB.line_id, restKeep);
            const unanswered = 'collisions' in preview ? mockUnanswered(preview.collisions, args?.renames) : null;
            if (unanswered) return { success: false, error: unanswered };
            const refused = mockDetachSlot(stationB, restKeep);
            if (refused) return { success: false, error: refused };
            mockApplyRenames(args?.renames);
            return { success: true, line_ids: [] };
          }

          case 'move_segment': {
            // Record the dispatched offset for commit-assertion tests. These handlers
            // don't mutate currentProject (refreshProjectState refetches generated
            // coords), so tests assert on the committed offset, not a coord read-back.
            console.log('[Mock IPC] move_segment called with:', args);
            const win = window as unknown as Record<string, unknown>;
            const calls = (win.__MOCK_MOVE_CALLS__ as unknown[]) ?? [];
            calls.push({ command: 'move_segment', args: args ?? null });
            win.__MOCK_MOVE_CALLS__ = calls;
            return { success: true, line_ids: [] };
          }

          case 'move_line': {
            // Record the dispatched offset (mirrors move_segment/move_station) so
            // commit-assertion tests can check the offset that reached the backend.
            console.log('[Mock IPC] move_line called with:', args);
            const win = window as unknown as Record<string, unknown>;
            const calls = (win.__MOCK_MOVE_CALLS__ as unknown[]) ?? [];
            calls.push({ command: 'move_line', args: args ?? null });
            win.__MOCK_MOVE_CALLS__ = calls;
            return { success: true, line_ids: [] };
          }

          case 'move_station': {
            console.log('[Mock IPC] move_station called with:', args);
            // The station to move is a slot the backend resolves to its
            // station (one move per station, plan 9.3); without it the real
            // command fails to deserialize.
            if (!args?.stationRef) {
              return { success: false, error: 'invalid args `stationRef` for command `move_station`' };
            }
            const win = window as unknown as Record<string, unknown>;
            const calls = (win.__MOCK_MOVE_CALLS__ as unknown[]) ?? [];
            calls.push({ command: 'move_station', args: args ?? null });
            win.__MOCK_MOVE_CALLS__ = calls;
            return { success: true };
          }

          case 'get_anchored_line_ids':
            // Return line IDs that have zero datums
            console.log('[Mock IPC] get_anchored_line_ids called');
            if (currentProject) {
              const datums = (currentProject.zero_datums ?? []) as Array<{
                station_ref: { line_id: number; station_index: number };
              }>;
              const anchoredIds = [...new Set(datums.map(d => d.station_ref.line_id))];
              anchoredIds.sort((a, b) => a - b);
              return anchoredIds;
            }
            return [];

          case 'set_zero_datum': {
            console.log('[Mock IPC] set_zero_datum called with:', args);
            {
              const win = window as unknown as Record<string, unknown>;
              const calls = (win.__MOCK_SET_ZERO_DATUM_CALLS__ as unknown[]) ?? [];
              calls.push(args ?? null);
              win.__MOCK_SET_ZERO_DATUM_CALLS__ = calls;
            }
            // Update currentProject's zero_datums to reflect the change. Like the
            // backend (#741), a second datum in a connected survey is accepted: it
            // becomes a GPS fix. The role is derived on read (withDatumRoles).
            if (currentProject && args) {
              const stationRef = args.stationRef as { line_id: number; station_index: number };
              const coordinates = args.coordinates as { latitude: number; longitude: number; depth_reference: number };
              // Optional accuracy in metres; absent means the backend default.
              const accuracyM = typeof args.accuracyM === 'number' ? args.accuracyM : undefined;
              // Optional entrance answer; absent keeps the stored one (#741).
              const entrance = typeof args.entrance === 'boolean' ? args.entrance : undefined;
              const datums = currentProject.zero_datums as Array<{
                station_ref: { line_id: number; station_index: number };
                gps: { latitude: number; longitude: number; depth_reference: number };
                accuracy_m?: number;
                entrance?: boolean;
              }>;
              // Update in-place if exists, otherwise push
              const existing = datums.find(
                (d) =>
                  d.station_ref.line_id === stationRef.line_id &&
                  d.station_ref.station_index === stationRef.station_index
              );
              if (existing) {
                existing.gps = coordinates;
                if (accuracyM === undefined) delete existing.accuracy_m;
                else existing.accuracy_m = accuracyM;
                if (entrance !== undefined) existing.entrance = entrance;
              } else {
                // In-place mutation (same array identity) is load-bearing for the
                // deep-clone reactivity guard: datum-closure-reactivity.spec.ts only
                // catches a shallow-clone regression because the fresh array identity
                // comes from get_project_state's structuredClone, NOT from this write.
                // If this is ever changed to fresh-copy zero_datums, update that spec.
                datums.push({
                  station_ref: stationRef,
                  gps: coordinates,
                  ...(accuracyM === undefined ? {} : { accuracy_m: accuracyM }),
                  ...(entrance === undefined ? {} : { entrance }),
                });
              }
            }
            return { success: true, line_ids: [] };
          }

          case 'preview_zero_datum': {
            // #741: read-only. The role comes from the same derivation as the wire
            // roles, and a GPS fix gets the same canned gap (mockDatumGap).
            const win = window as unknown as Record<string, unknown>;
            const calls = (win.__MOCK_PREVIEW_ZERO_DATUM_CALLS__ as unknown[]) ?? [];
            calls.push(args ?? null);
            win.__MOCK_PREVIEW_ZERO_DATUM_CALLS__ = calls;
            if (!currentProject || !args) return null;
            const stationRef = args.stationRef as MockStationRef;
            const line = (currentProject.lines as Array<{ id: number; shots?: unknown[] }>).find(
              (s) => s.id === stationRef.line_id
            );
            if (!line || stationRef.station_index > (line.shots?.length ?? 0)) return null;
            const role = mockDatumRole(currentProject, stationRef);
            const stored = (currentProject.zero_datums as Array<{ station_ref: MockStationRef; entrance?: boolean }>).find(
              (d) =>
                d.station_ref.line_id === stationRef.line_id &&
                d.station_ref.station_index === stationRef.station_index
            );
            const is_entrance = mockDatumIsEntrance(currentProject, stationRef, role, stored?.entrance);
            if (role === 'Placement') return { role, is_entrance };
            return { role, gap: mockDatumGap(), is_entrance };
          }

          case 'remove_zero_datum': {
            console.log('[Mock IPC] remove_zero_datum called with:', args);
            // Remove datum from currentProject's zero_datums
            if (currentProject && args) {
              const stationRef = args.stationRef as { line_id: number; station_index: number };
              const datums = currentProject.zero_datums as Array<{
                station_ref: { line_id: number; station_index: number };
              }>;
              const idx = datums.findIndex(
                (d) =>
                  d.station_ref.line_id === stationRef.line_id &&
                  d.station_ref.station_index === stationRef.station_index
              );
              if (idx >= 0) {
                datums.splice(idx, 1);
              }
            }
            return { success: true, line_ids: [] };
          }

          case 'set_station_comment': {
            if (!mockCreditBatchStep && (window as unknown as Record<string, unknown>).__E2E_MOCK_UNDO_EDITS__) {
              structuralUndo.push(structuredClone({ project: currentProject, joins: colocatedJoins, comments: mockStationComments }));
            }
            console.log('[Mock IPC] set_station_comment called with:', args);
            const stationRef = args?.stationRef as { line_id: number; station_index: number };
            const comment = (args?.comment as string | null | undefined) ?? null;
            // A junction's slots share one comment (plan 9.2): it is stored on
            // the junction's representative slot, and a clear clears them all.
            const slots = mockJunctionSlots(stationRef);
            for (const slot of slots) delete mockStationComments[mockSlotKey(slot)];
            if (comment !== null && comment !== '') {
              mockStationComments[mockSlotKey(slots[0]!)] = comment;
            }
            return { success: true, line_ids: [] };
          }

          case 'move_comment': {
            console.log('[Mock IPC] move_comment called with:', args);
            type Holder =
              | { type: 'station'; station_ref: { line_id: number; station_index: number } }
              | { type: 'shot'; line_id: number; shot_id: number };
            const source = args?.source as Holder | undefined;
            const target = args?.target as Holder | undefined;
            const swap = Boolean(args?.swap);
            if (!source || !target) return { success: false, error: 'Missing source or target' };

            const readHolder = (h: Holder): string | null => {
              if (h.type === 'station') {
                const slots = mockJunctionSlots(h.station_ref);
                for (const s of slots) {
                  const text = mockStationComments[mockSlotKey(s)];
                  if (text) return text;
                }
                return null;
              }
              const lines = (currentProject?.lines ?? []) as Array<{
                id: number;
                shots: Array<{ id: number; comment?: string | null }>;
              }>;
              const line = lines.find((l) => l.id === h.line_id);
              const shot = line?.shots.find((s) => s.id === h.shot_id);
              return shot?.comment || null;
            };

            const writeHolder = (h: Holder, text: string | null): void => {
              const normalized = text && text.length > 0 ? text : null;
              if (h.type === 'station') {
                const slots = mockJunctionSlots(h.station_ref);
                for (const s of slots) delete mockStationComments[mockSlotKey(s)];
                if (normalized !== null) mockStationComments[mockSlotKey(slots[0]!)] = normalized;
                return;
              }
              const lines = (currentProject?.lines ?? []) as Array<{
                id: number;
                shots: Array<{ id: number; comment?: string | null }>;
              }>;
              const line = lines.find((l) => l.id === h.line_id);
              const shot = line?.shots.find((s) => s.id === h.shot_id);
              if (shot) shot.comment = normalized;
            };

            const sameHolder = (a: Holder, b: Holder): boolean => {
              if (a.type !== b.type) return false;
              if (a.type === 'shot' && b.type === 'shot') {
                return a.line_id === b.line_id && a.shot_id === b.shot_id;
              }
              if (a.type === 'station' && b.type === 'station') {
                const slots = mockJunctionSlots(a.station_ref);
                return slots.some((s) => mockSlotKey(s) === mockSlotKey(b.station_ref));
              }
              return false;
            };

            const moved = readHolder(source);
            if (!moved) return { success: false, error: 'Source has no comment to move' };
            if (sameHolder(source, target)) return { success: true, line_ids: [] };
            const replaced = readHolder(target);
            writeHolder(target, moved);
            writeHolder(source, swap ? replaced : null);
            return { success: true, line_ids: [] };
          }

          case 'set_station_name': {
            const stationRef = args?.stationRef as { line_id: number; station_index: number };
            const name = String(args?.name ?? '').trim();
            if (name === '') {
              return { success: false, error: 'A station name cannot be empty', line_ids: [] };
            }
            const lines = (currentProject?.lines ?? []) as Array<{ id: number; name?: string | null; shots: unknown[] }>;
            if (!lines.some((l) => l.id === stationRef.line_id)) {
              return { success: false, error: `Line ${stationRef.line_id} not found`, line_ids: [] };
            }
            // A rename addresses the identity the slot shows (RS 5.4): a
            // junction's kept station, or a loop end's closure's kept end.
            // N8 counts native slots only (RS-FX5), so the rename is checked
            // on the lines the identity is native on, against the native
            // slots there that show other identities.
            const junctions = mockJunctions(
              lines,
              (currentProject?.station_merges ?? []) as Array<{ station_a: MockStationRef; station_b: MockStationRef }>,
            );
            const closures = (currentProject?.loop_closures ?? []) as MockArchivedClosure[];
            const target = mockSlotIdentity(junctions, stationRef, closures);
            const targetId = target.shown?.id ?? target.id;
            // The identity a native slot shows (its node's), or undefined for a
            // foreign slot or a loop end.
            const nativeIdentity = (ref: MockStationRef) => {
              const slot = mockSlotIdentity(junctions, ref, closures);
              return slot.shown === undefined ? slot : undefined;
            };
            const nativeLines = new Set<number>();
            for (const l of lines) {
              for (let i = 0; i <= l.shots.length; i++) {
                if (nativeIdentity({ line_id: l.id, station_index: i })?.id === targetId) nativeLines.add(l.id);
              }
            }
            for (const l of lines.filter((x) => nativeLines.has(x.id))) {
              for (let i = 0; i <= l.shots.length; i++) {
                const other = nativeIdentity({ line_id: l.id, station_index: i });
                if (other === undefined || other.id === targetId) continue;
                if (other.name === name) {
                  return {
                    success: false,
                    error: `Line "${l.name ?? ''}" already has a station named "${name}"`,
                    line_ids: [],
                  };
                }
              }
            }
            // The kept slot of the shown identity holds its name.
            let owner = mockKeptOf(junctions, stationRef);
            for (const closure of closures) {
              const end = closure.archived?.end;
              if (end === undefined) continue;
              const archivedEnd = end === 'a' ? closure.station_a : closure.station_b;
              if (mockKeptOf(junctions, archivedEnd) === owner || mockSlotKey(mockKeptOf(junctions, archivedEnd)) === mockSlotKey(owner)) {
                owner = mockKeptOf(junctions, end === 'a' ? closure.station_b : closure.station_a);
                break;
              }
            }
            const nameKey = mockSlotKey(owner);
            mockNameUndo.push({ key: nameKey, before: mockStationNames[nameKey], after: name });
            mockNameRedo.length = 0;
            mockStationNames[nameKey] = name;
            return { success: true, line_ids: [] };
          }

          case 'check_line_hashes': {
            const hashes = (Array.isArray(args?.hashes) ? args?.hashes : []) as string[];
            return hashes.map(() => false);
          }

          case 'suggest_all_import_placements':
            return [...mockImportPlacementSuggestions];

          case 'suggest_orphan_placements':
            return [...mockOrphanPlacementSuggestions];

          case 'count_unanchored_lines':
            return 0;

          case 'get_segment_geometry':
            return {
              lines: [
                {
                  line_id: (args?.lineId as number | undefined) ?? 1,
                  color: '#4a90d9',
                  shot_lines: [[[0, 0], [10, 0]]],
                },
              ],
            };

          case 'undo':
          case 'redo': {
            undoRedoCalls.push(cmd);
            // Split/combine record whole-project snapshots; credit edits record
            // per-shot steps. The specs never interleave the two, so a pending
            // structural step is undone first.
            if (structuralUndo.length !== structuralRedoDepth) structuralRedo.length = 0;
            const snapshot = (cmd === 'undo' ? structuralUndo : structuralRedo).pop();
            if (snapshot && currentProject) {
              const current = structuredClone({ project: currentProject, joins: colocatedJoins, comments: mockStationComments });
              (cmd === 'undo' ? structuralRedo : structuralUndo).push(current);
              structuralRedoDepth = structuralUndo.length;
              // structuredClone, not JSON: loop closure ids are BigInts.
              const restored = structuredClone(snapshot) as { project: typeof currentProject; joins: typeof colocatedJoins };
              if (snapshot.comments) {
                for (const key of Object.keys(mockStationComments)) delete mockStationComments[key];
                Object.assign(mockStationComments, snapshot.comments);
              }
              if (snapshot.names) {
                for (const key of Object.keys(mockStationNames)) delete mockStationNames[key];
                Object.assign(mockStationNames, snapshot.names);
              }
              currentProject = restored.project;
              colocatedJoins = restored.joins;
              return { success: true, line_ids: [] };
            }
            const nameStep = (cmd === 'undo' ? mockNameUndo : mockNameRedo).pop();
            if (nameStep) {
              const value = cmd === 'undo' ? nameStep.before : nameStep.after;
              if (value === undefined) delete mockStationNames[nameStep.key];
              else mockStationNames[nameStep.key] = value;
              (cmd === 'undo' ? mockNameRedo : mockNameUndo).push(nameStep);
              return { success: true, line_ids: [] };
            }
            const from = cmd === 'undo' ? mockCreditUndo : mockCreditRedo;
            const to = cmd === 'undo' ? mockCreditRedo : mockCreditUndo;
            const step = from.pop();
            if (step) {
              for (const entry of step) mockRestoreCredit(entry.shot, cmd === 'undo' ? entry.before : entry.after);
              to.push(step);
            }
            return { success: true, line_ids: [] };
          }

          case 'can_undo':
            return mockCreditUndo.length > 0 || structuralUndo.length > 0 || mockNameUndo.length > 0;

          case 'can_redo':
            return (
              mockCreditRedo.length > 0 ||
              mockNameRedo.length > 0 ||
              (structuralRedo.length > 0 && structuralUndo.length === structuralRedoDepth)
            );

          case 'get_config':
            // Return saved config if available (for testing persistence),
            // overlaying any view state stored via update_data_table_view and any
            // `[gas]` block stored via update_gas_config.
            if (savedConfig) {
              return {
                ...savedConfig,
                panels: {
                  ...((savedConfig.panels as Record<string, unknown> | undefined) ?? {}),
                  ...mockDataTableView,
                  ...mockNewLineView,
                  ...mockEditLineView,
                ...mockDataWorkspaceView,
                  ...mockImportShotsView,
                ...mockImportShotsView,
                },
                ...(mockGasConfig ? { gas: mockGasConfig } : {}),
                ...(mockMapPalette ? { map_palette: mockMapPalette } : {}),
                people: { recent: mockRecentPeople() },
              };
            }
            return {
              general: {
                auto_save: true,
                auto_save_interval_seconds: 30,
                recent_projects_max: 20,
                recent_projects: [],
                undo_history_limit: 100,
                undo_persist_limit: 20,
                shortcut_feedback: 'non_obvious',
                locale: 'system',
                number_format: 'locale',
                date_format: 'locale',
                splash_screen: false,
                // The real defaults (#631: the opt-out gates the background
                // download, so leaving it unset silently reads as "off").
                update_check_enabled: true,
                update_track: 'stable',
                // Keep onboarding disabled in E2E to avoid overlay interception.
                onboarding_enabled: false,
                onboarding_completed_flows: [],
              },
              units: {
                length: 'meters',
                depth: 'meters',
                angle: 'degrees',
                decimal_precision: { length: 1, coordinates: 2, depth: 1, azimuth: 1, inclination: 1, gps: 6 },
              },
              gas: {
                units: 'metric',
                default_reserve: 'all_thirds',
                reserve_profile: {
                  stage_reserve_bar: 30,
                  all_thirds_safety_margin_bar: 0,
                  recalc_hold_stage2_bar: 100,
                  recalc_hold_stage1_bar: 70,
                },
                swim_speed_m_per_min: 10,
                survey_speed_m_per_min: null,
                survey_rmv_multiplier: 1,
                stressed_rmv_multiplier: 1.5,
                jump_rmv_multiplier: 1.5,
                conservative_tank_gas: true,
                dpv: null,
              },
              display: {
                grid_color: '#333366',
                grid_spacing: 10,
                font_size: 12,
                font_color: '#f5f5f5',
              },
              line_colors: {
                palette: ['#4ecdc4', '#ff6b6b', '#95e1d3', '#f38181', '#aa96da', '#fcbad3', '#a8d8ea', '#ffcb77'],
              },
              map: {
                satellite_provider: 'esri',
                custom_providers: [],
                satellite_enabled: false,
                satellite_gps_origin: {
                  latitude: 24.55,
                  longitude: -81.78,
                },
                zoom_default: 15,
                zoom_min: 1,
                zoom_max: 22,
                zoom_step: 1.0,
                controls: {
                  pan_speed: 1.0,
                  zoom_speed: 0.55,
                  invert_scroll: false,
                  show_navigation_tools: mockShowNavigationTools,
                },
                station: {
                  radius: 4.0,
                  hit_area: 10.0,
                  hover_radius: 6.0,
                  selection_radius: 5.0,
                },
                shot: {
                  width: 2.0,
                  hit_area: 8.0,
                  hover_width: 4.0,
                  selection_width: 5.0,
                  defaults_revision: 1,
                },
                snap: {
                  threshold: 10.0,
                  enabled_draw: true,
                  enabled_merge: true,
                  enabled_measure: true,
                },
                animation: {
                  enabled: true,
                  duration: 300,
                  point_zoom: 18,
                },
              },
              validation: {
                warn_shot_length_min: 0.1,
                warn_shot_length_max: 50.0,
                warn_depth_change_per_shot_max: 10.0,
                warn_azimuth_deviation_max: 30.0,
                azimuth_diff_threshold: 20.0,
                pitch_diff_threshold: 5.0,
              },
              closure_adjustment: {
                base_sigma_length_m: 0.05,
                base_sigma_azimuth_deg: 1.0,
                base_sigma_depth_m: 0.05,
                transit_vertical_mode: 'ignore',
                sequential_distribution_default: 'ProportionalByLength',
              },
              export: {
                default_image_format: 'png',
                default_dpi: 300,
                default_include_labels: true,
              },
              logging: {
                level: 'info',
                max_directory_size_mb: 128,
              },
              shortcuts: {
                // File
                import_dmp: ['Ctrl+I'],
                export: ['Ctrl+E'],
                new_file: ['Ctrl+N'],
                open_file: ['Ctrl+O'],
                save: ['Ctrl+S'],
                save_as: ['Ctrl+Shift+S'],
                // Tools
                select: ['S'],
                pan: ['P'],
                zoom: ['Z'],
                merge: ['M'],
                measure: ['R'],
                move_segment: ['V'],
                move_shot: ['G'],
                move_station: ['T'],
                // Edit
                undo: ['Ctrl+Z'],
                redo: ['Ctrl+Y', 'Ctrl+Shift+Z'],
                // View
                toggle_depth_gradient: ['Shift+D'],
                toggle_grid: ['Shift+G'],
                toggle_satellite: ['B'],
                toggle_station_labels: ['L'],
                toggle_shot_labels: ['Shift+L'],
                toggle_line_labels: ['Ctrl+L'],
                fit_to_bounds: ['F'],
                zoom_in: ['Equal', 'Plus'],
                zoom_out: ['Minus'],
                // Panels (tests use Ctrl+ prefix)
                toggle_sections_panel: ['Ctrl+1'],
                toggle_detail_panel: ['Ctrl+2'],
                toggle_data_table: ['Ctrl+3'],
              },
              panels: {
                sections_panel_width: 250,
                detail_panel_width: 300,
                data_table_height: 200,
                wizard_map_panel_width: 480,
                data_table_shot_column_order: [],
                data_table_shot_hidden_columns: ['line_id', 'shot_id', 'surveyors', 'explorers', 'survey_date'],
                data_table_shot_columns_seen: ['surveyors', 'explorers', 'survey_date'],
                data_table_shot_column_widths: {},
                data_table_azimuth_mode: 'avg',
                data_table_inclination_mode: 'off',
                data_table_station_column_order: [],
                data_table_station_hidden_columns: ['_x', '_y', '_lat', '_long', 'name'],
                data_table_station_columns_seen: ['name'],
                data_table_station_column_widths: {},
                // The new-line dialog's grid layout. Present (not omitted) for
                // the same reason as the reveal state below: get_config on a real
                // backend always serializes these, and the dialog treats an ABSENT
                // hidden list as "never stored, use the built-in defaults" but a
                // present empty one as "the user unhid everything".
                new_line_column_order: [],
                new_line_hidden_columns: [
                  'azimuth_in',
                  'azimuth_out',
                  '_pitch_avg',
                  'pitch_in',
                  'pitch_out',
                  'left',
                  'right',
                  'up',
                  'down',
                ],
                new_line_column_widths: {},
                edit_line_column_order: [],
                edit_line_hidden_columns: [
                  'azimuth_in',
                  'azimuth_out',
                  '_pitch_avg',
                  'pitch_in',
                  'pitch_out',
                ],
                import_shots_column_order: [],
                import_shots_hidden_columns: [
                  'azimuth_in',
                  'azimuth_out',
                  '_pitch_avg',
                  'pitch_in',
                  'pitch_out',
                ],
                import_shots_column_widths: {},
                edit_line_column_widths: {},
                // Concrete reveal state so initPanels never falls back to its
                // defaults. Deliberately NOT the shipped default any more: a fresh
                // install opens the data table, but most specs want the map
                // unobstructed, so the fixture keeps it closed and the specs that
                // care about it open it themselves. The shipped default is pinned
                // in Rust (config::tests) and in uiStore.initPanels.test.ts.
                sections_panel_open: true,
                sections_panel_mode: 'pin',
                detail_panel_open: true,
                detail_panel_mode: 'pin',
                data_table_open: false,
                data_table_mode: 'pin',
                ...mockDataTableView,
                ...mockNewLineView,
                ...mockEditLineView,
                ...mockDataWorkspaceView,
                ...mockImportShotsView,
              },
              cache: {
                tile_cache_enabled: true,
                tile_cache_max_mb: 500,
                tile_ttl_days: 30,
              },
              debug: {
                map: {
                  show_hitboxes: false,
                  log_hit_detection: false,
                },
              },
              global_view: {
                fps_threshold: 30,
                tolerance: 0.5,
                throttle_tolerance: 1.0,
              },
              appearance: {
                theme: 'dark',
                day_color_theme: 'light',
                night_color_theme: 'cave',
              },
              syntactic_highlighting: {
                level: 'full',
                preset: 'default',
                overrides: {},
              },
              // The real get_config always sends these lines (Rust Config::default,
              // mirrored in src/types/ipc/defaultConfig.ts). Without them, Settings
              // fills them in on the first edit and reports them as changed.
              import: {
                overlap_mode: 'import_data',
              },
              placement_suggestion: {
                azimuth_sigma: 18.0,
                length_sigma: 0.8,
                depth_sigma: 0.35,
                azimuth_weight: 0.35,
                length_weight: 0.25,
                depth_in_weight: 0.2,
                depth_out_weight: 0.2,
                min_shot_score: 0.15,
                min_aggregate_score: 0.45,
                max_reference_shots: 5,
                max_suggestions: 10,
                min_partial_ratio: 0.15,
                short_shot_threshold: 0.5,
                single_shot_penalty: 0.6,
                max_azimuth_error_full: 25.0,
                max_azimuth_error_partial: 35.0,
                max_depth_error: 0.3,
                max_length_error_fraction: 0.03,
                max_length_error_floor: 0.4,
              },
              // SpeleoDB config block: the real get_config always returns this
              // (Rust SpeleoDbConfig::default); Settings reads it directly.
              speleodb: {
                endpoint: null,
                email: null,
                insecure_http: false,
              },
              // Spread LAST so a stored `[gas]` block wins over the literal's own.
              ...(mockGasConfig ? { gas: mockGasConfig } : {}),
              ...(mockMapPalette ? { map_palette: mockMapPalette } : {}),
              people: { recent: mockRecentPeople() },
            };

          case 'update_config':
            console.log('[Mock IPC] update_config called with:', args);
            savedConfig = args?.config as Record<string, unknown> | undefined ?? null;
            return null;

          case 'update_gas_config': {
            // Partial update of the `[gas]` block only, mirroring the Rust impl.
            // Overlaid in get_config the same way mockDataTableView is, rather
            // than written into savedConfig: savedConfig is null until something
            // posts a whole Config, and assigning a lone `{ gas }` to it would
            // make get_config return a config with no general/display/panels at
            // all. Keeping the two separate is also what lets a test assert that
            // a gas write left the OTHER fields untouched (#357 item 2).
            console.log('[Mock IPC] update_gas_config called with:', args);
            const gas = args?.gas as Record<string, unknown> | undefined;
            if (gas) mockGasConfig = gas;
            return null;
          }

          case 'remember_people': {
            // Partial `[people].recent` write, mirroring `PeopleConfig::remember`:
            // the given people move to the front in order (a known identity takes
            // the new spelling), then dedupe + cap. Empty input writes nothing.
            console.log('[Mock IPC] remember_people called with:', args);
            const rawPeople = args?.people;
            const given = Array.isArray(rawPeople) ? (rawPeople as MockPerson[]) : [];
            const fresh = mockDedupe(
              given
                .filter((p) => typeof p?.name === 'string')
                .map((p) => {
                  const email = typeof p.email === 'string' ? p.email.trim() : '';
                  return email ? { name: p.name.trim(), email } : { name: p.name.trim() };
                })
                .filter((p) => p.name !== ''),
            );
            if (fresh.length > 0) {
              const freshKeys = new Set(fresh.map(mockPersonKey));
              mockRecentPeopleWritten = mockDedupe([
                ...fresh,
                ...mockRecentPeople().filter((p) => !freshKeys.has(mockPersonKey(p))),
              ]).slice(0, MOCK_MAX_RECENT_PEOPLE);
            }
            const win = window as unknown as Record<string, unknown>;
            const calls = (win.__MOCK_REMEMBER_PEOPLE_CALLS__ as unknown[] | undefined) ?? [];
            calls.push(given);
            win.__MOCK_REMEMBER_PEOPLE_CALLS__ = calls;
            return mockRecentPeople();
          }

          case 'update_map_palette': {
            // Partial update of `[map_palette]` only, mirroring the Rust impl;
            // overlaid in get_config like update_gas_config (see there).
            console.log('[Mock IPC] update_map_palette called with:', args);
            const palette = args?.palette as Record<string, unknown> | undefined;
            if (palette) mockMapPalette = palette;
            const win = window as unknown as Record<string, unknown>;
            const calls = (win.__MOCK_MAP_PALETTE_CALLS__ as unknown[] | undefined) ?? [];
            calls.push(palette ?? null);
            win.__MOCK_MAP_PALETTE_CALLS__ = calls;
            return null;
          }

          case 'update_data_table_view': {
            console.log('[Mock IPC] update_data_table_view called with:', args);
            // Record calls for assertions (debounced view-persistence payloads).
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_DATA_TABLE_VIEW_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args ?? null);
            win.__MOCK_DATA_TABLE_VIEW_CALLS__ = calls;
            // Mirror the Rust impl's partial-update semantics: only provided
            // fields overwrite the stored view state (merged into get_config's
            // panels above).
            const columnOrder = (args?.columnOrder ?? args?.column_order) as string[] | undefined;
            if (columnOrder != null) mockDataTableView.data_table_shot_column_order = columnOrder;
            const hiddenColumns = (args?.hiddenColumns ?? args?.hidden_columns) as string[] | undefined;
            if (hiddenColumns != null) mockDataTableView.data_table_shot_hidden_columns = hiddenColumns;
            const azimuthMode = (args?.azimuthMode ?? args?.azimuth_mode) as string | undefined;
            if (azimuthMode != null) mockDataTableView.data_table_azimuth_mode = azimuthMode;
            const inclinationMode = (args?.inclinationMode ?? args?.inclination_mode) as string | undefined;
            if (inclinationMode != null) mockDataTableView.data_table_inclination_mode = inclinationMode;
            const stationColumnOrder = (args?.stationColumnOrder ?? args?.station_column_order) as string[] | undefined;
            if (stationColumnOrder != null) mockDataTableView.data_table_station_column_order = stationColumnOrder;
            const stationHiddenColumns = (args?.stationHiddenColumns ?? args?.station_hidden_columns) as string[] | undefined;
            if (stationHiddenColumns != null) mockDataTableView.data_table_station_hidden_columns = stationHiddenColumns;
            const columnWidths = (args?.columnWidths ?? args?.column_widths) as
              | Record<string, number>
              | undefined;
            if (columnWidths != null) mockDataTableView.data_table_shot_column_widths = columnWidths;
            const stationColumnWidths = (args?.stationColumnWidths ?? args?.station_column_widths) as
              | Record<string, number>
              | undefined;
            if (stationColumnWidths != null) {
              mockDataTableView.data_table_station_column_widths = stationColumnWidths;
            }
            return null; // Tauri serializes () as null
          }

          case 'update_new_line_view': {
            console.log('[Mock IPC] update_new_line_view called with:', args);
            // Record calls for assertions, same shape as the data-table one.
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_NEW_LINE_VIEW_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args ?? null);
            win.__MOCK_NEW_LINE_VIEW_CALLS__ = calls;
            // Partial-update semantics, mirroring update_new_line_view_impl:
            // only provided fields overwrite the stored layout.
            const columnOrder = (args?.columnOrder ?? args?.column_order) as string[] | undefined;
            if (columnOrder != null) mockNewLineView.new_line_column_order = columnOrder;
            const hiddenColumns = (args?.hiddenColumns ?? args?.hidden_columns) as
              | string[]
              | undefined;
            if (hiddenColumns != null) mockNewLineView.new_line_hidden_columns = hiddenColumns;
            const columnWidths = (args?.columnWidths ?? args?.column_widths) as
              | Record<string, number>
              | undefined;
            if (columnWidths != null) mockNewLineView.new_line_column_widths = columnWidths;
            return null; // Tauri serializes () as null
          }

          case 'update_data_workspace_view': {
            console.log('[Mock IPC] update_data_workspace_view called with:', args);
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_DATA_WORKSPACE_VIEW_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args ?? null);
            win.__MOCK_DATA_WORKSPACE_VIEW_CALLS__ = calls;
            // Mirrors the Rust door: an unknown tint is refused and nothing in
            // the call is written; the pane width is clamped to 360-4000.
            const tintMode = args?.tintMode as string | undefined;
            if (
              tintMode != null &&
              !['none', 'line', 'issues', 'depth', 'distance', 'type'].includes(tintMode)
            ) {
              throw new Error(`Invalid Data workspace tint mode '${tintMode}'`);
            }
            const view = mockDataWorkspaceView;
            if (args?.columnOrder != null) view.data_workspace_column_order = args.columnOrder;
            if (args?.hiddenColumns != null) view.data_workspace_hidden_columns = args.hiddenColumns;
            if (args?.columnWidths != null) view.data_workspace_column_widths = args.columnWidths;
            if (tintMode != null) view.data_workspace_tint_mode = tintMode;
            if (args?.mapPaneOpen != null) view.data_workspace_map_pane_open = args.mapPaneOpen;
            if (typeof args?.mapPaneWidth === 'number') {
              view.data_workspace_map_pane_width = Math.min(4000, Math.max(360, args.mapPaneWidth));
            }
            if (args?.lineHeaders != null) view.data_workspace_line_headers = args.lineHeaders;
            return null; // Tauri serializes () as null
          }

          case 'update_edit_line_view': {
            console.log('[Mock IPC] update_edit_line_view called with:', args);
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_EDIT_LINE_VIEW_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args ?? null);
            win.__MOCK_EDIT_LINE_VIEW_CALLS__ = calls;
            const columnOrder = (args?.columnOrder ?? args?.column_order) as string[] | undefined;
            if (columnOrder != null) mockEditLineView.edit_line_column_order = columnOrder;
            const hiddenColumns = (args?.hiddenColumns ?? args?.hidden_columns) as
              | string[]
              | undefined;
            if (hiddenColumns != null) {
              mockEditLineView.edit_line_hidden_columns = hiddenColumns;
            }
            const columnWidths = (args?.columnWidths ?? args?.column_widths) as
              | Record<string, number>
              | undefined;
            if (columnWidths != null) mockEditLineView.edit_line_column_widths = columnWidths;
            return null; // Tauri serializes () as null
          }
          case 'update_import_shots_view': {
            console.log('[Mock IPC] update_import_shots_view called with:', args);
            const win = window as unknown as Record<string, unknown>;
            // Its OWN call list. Recording import saves under the edit-line key
            // made an import-grid save indistinguishable from an edit-line one,
            // so no spec could assert that either slice wrote only its own fields -
            // which is the whole point of the separate `import_shots_*` config.
            const existing = win.__MOCK_IMPORT_SHOTS_VIEW_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args ?? null);
            win.__MOCK_IMPORT_SHOTS_VIEW_CALLS__ = calls;
            const columnOrder = (args?.columnOrder ?? args?.column_order) as string[] | undefined;
            if (columnOrder != null) mockImportShotsView.import_shots_column_order = columnOrder;
            const hiddenColumns = (args?.hiddenColumns ?? args?.hidden_columns) as
              | string[]
              | undefined;
            if (hiddenColumns != null) {
              mockImportShotsView.import_shots_hidden_columns = hiddenColumns;
            }
            const columnWidths = (args?.columnWidths ?? args?.column_widths) as
              | Record<string, number>
              | undefined;
            if (columnWidths != null) mockImportShotsView.import_shots_column_widths = columnWidths;
            return null; // Tauri serializes () as null
          }

          case 'reload_config': {
            // Return saved config if available (for testing persistence),
            // overlaying the same two stores get_config does. Without the
            // overlay, Settings > Advanced "Reload from disk" handed back a
            // config with neither the view state stored via
            // update_data_table_view nor the `[gas]` block stored via
            // update_gas_config - so a reload discarded state the mock
            // otherwise treats as persisted, and a reload-after-save test would
            // have asserted against the wrong baseline.
            if (savedConfig) {
              return [{
                ...savedConfig,
                panels: {
                  ...((savedConfig.panels as Record<string, unknown> | undefined) ?? {}),
                  ...mockDataTableView,
                  ...mockNewLineView,
                  ...mockEditLineView,
                ...mockDataWorkspaceView,
                  ...mockImportShotsView,
                ...mockImportShotsView,
                },
                ...(mockGasConfig ? { gas: mockGasConfig } : {}),
                ...(mockMapPalette ? { map_palette: mockMapPalette } : {}),
                people: { recent: mockRecentPeople() },
              }, false];
            }
            // Return mock config with any test overrides applied
            // This allows tests to modify config values via __MOCK_SET_CONFIG_OVERRIDES__
            const baseConfig = {
              general: {
                auto_save: true,
                auto_save_interval_seconds: 30,
                recent_projects_max: 20,
                recent_projects: [],
                undo_history_limit: 100,
                undo_persist_limit: 20,
                shortcut_feedback: 'non_obvious',
                locale: 'system',
                number_format: 'locale',
                date_format: 'locale',
                splash_screen: false,
                // The real defaults (#631: the opt-out gates the background
                // download, so leaving it unset silently reads as "off").
                update_check_enabled: true,
                update_track: 'stable',
                // Keep onboarding disabled in E2E to avoid overlay interception.
                onboarding_enabled: false,
                onboarding_completed_flows: [],
              },
              units: {
                length: 'meters',
                depth: 'meters',
                angle: 'degrees',
                decimal_precision: { length: 1, coordinates: 2, depth: 1, azimuth: 1, inclination: 1, gps: 6 },
              },
              gas: {
                units: 'metric',
                default_reserve: 'all_thirds',
                reserve_profile: {
                  stage_reserve_bar: 30,
                  all_thirds_safety_margin_bar: 0,
                  recalc_hold_stage2_bar: 100,
                  recalc_hold_stage1_bar: 70,
                },
                swim_speed_m_per_min: 10,
                survey_speed_m_per_min: null,
                survey_rmv_multiplier: 1,
                stressed_rmv_multiplier: 1.5,
                jump_rmv_multiplier: 1.5,
                conservative_tank_gas: true,
                dpv: null,
              },
              display: {
                grid_color: '#333366',
                grid_spacing: 10,
                font_size: 12,
                font_color: '#f5f5f5',
              },
              line_colors: {
                palette: ['#4ecdc4', '#ff6b6b', '#95e1d3', '#f38181', '#aa96da', '#fcbad3', '#a8d8ea', '#ffcb77'],
              },
              map: {
                satellite_provider: 'esri',
                custom_providers: [],
                satellite_enabled: false,
                satellite_gps_origin: {
                  latitude: 24.55,
                  longitude: -81.78,
                },
                zoom_default: 15,
                zoom_min: 1,
                zoom_max: 22,
                zoom_step: 1.0,
                controls: {
                  pan_speed: 1.0,
                  zoom_speed: 0.55,
                  invert_scroll: false,
                  show_navigation_tools: mockShowNavigationTools,
                },
                station: {
                  radius: 4.0,
                  hit_area: mockConfigOverrides.map?.station?.hit_area ?? 10.0,
                  hover_radius: 6.0,
                  selection_radius: 5.0,
                },
                shot: {
                  width: 2.0,
                  hit_area: mockConfigOverrides.map?.shot?.hit_area ?? 8.0,
                  hover_width: 4.0,
                  selection_width: 5.0,
                  defaults_revision: 1,
                },
                snap: {
                  threshold: 10.0,
                  enabled_draw: true,
                  enabled_merge: true,
                  enabled_measure: true,
                },
                animation: {
                  enabled: mockConfigOverrides.map?.animation?.enabled ?? true,
                  duration: mockConfigOverrides.map?.animation?.duration ?? 300,
                  point_zoom: mockConfigOverrides.map?.animation?.point_zoom ?? 18,
                },
              },
              validation: {
                warn_shot_length_min: 0.1,
                warn_shot_length_max: 50.0,
                warn_depth_change_per_shot_max: 10.0,
                warn_azimuth_deviation_max: 30.0,
                azimuth_diff_threshold: 20.0,
                pitch_diff_threshold: 5.0,
              },
              closure_adjustment: {
                base_sigma_length_m: 0.05,
                base_sigma_azimuth_deg: 1.0,
                base_sigma_depth_m: 0.05,
                transit_vertical_mode: 'ignore',
                sequential_distribution_default: 'ProportionalByLength',
              },
              export: {
                default_image_format: 'png',
                default_dpi: 300,
                default_include_labels: true,
              },
              logging: {
                level: 'info',
                max_directory_size_mb: 128,
              },
              shortcuts: {
                // File
                import_dmp: ['Ctrl+I'],
                export: ['Ctrl+E'],
                new_file: ['Ctrl+N'],
                open_file: ['Ctrl+O'],
                save: ['Ctrl+S'],
                save_as: ['Ctrl+Shift+S'],
                // Tools
                select: ['S'],
                pan: ['P'],
                zoom: ['Z'],
                merge: ['M'],
                measure: ['R'],
                move_segment: ['V'],
                move_shot: ['G'],
                move_station: ['T'],
                // Edit
                undo: ['Ctrl+Z'],
                redo: ['Ctrl+Y', 'Ctrl+Shift+Z'],
                // View
                toggle_depth_gradient: ['Shift+D'],
                toggle_grid: ['Shift+G'],
                toggle_satellite: ['B'],
                toggle_station_labels: ['L'],
                toggle_shot_labels: ['Shift+L'],
                toggle_line_labels: ['Ctrl+L'],
                fit_to_bounds: ['F'],
                zoom_in: ['Equal', 'Plus'],
                zoom_out: ['Minus'],
                // Panels (tests use Ctrl+ prefix)
                toggle_sections_panel: ['Ctrl+1'],
                toggle_detail_panel: ['Ctrl+2'],
                toggle_data_table: ['Ctrl+3'],
              },
              panels: {
                sections_panel_width: 250,
                detail_panel_width: 300,
                data_table_height: 200,
                wizard_map_panel_width: 480,
                data_table_shot_column_order: [],
                data_table_shot_hidden_columns: ['line_id', 'shot_id', 'surveyors', 'explorers', 'survey_date'],
                data_table_shot_columns_seen: ['surveyors', 'explorers', 'survey_date'],
                data_table_shot_column_widths: {},
                data_table_azimuth_mode: 'avg',
                data_table_inclination_mode: 'off',
                data_table_station_column_order: [],
                data_table_station_hidden_columns: ['_x', '_y', '_lat', '_long', 'name'],
                data_table_station_columns_seen: ['name'],
                data_table_station_column_widths: {},
                // The new-line dialog's grid layout. Present (not omitted) for
                // the same reason as the reveal state below: get_config on a real
                // backend always serializes these, and the dialog treats an ABSENT
                // hidden list as "never stored, use the built-in defaults" but a
                // present empty one as "the user unhid everything".
                new_line_column_order: [],
                new_line_hidden_columns: [
                  'azimuth_in',
                  'azimuth_out',
                  '_pitch_avg',
                  'pitch_in',
                  'pitch_out',
                  'left',
                  'right',
                  'up',
                  'down',
                ],
                new_line_column_widths: {},
                edit_line_column_order: [],
                edit_line_hidden_columns: [
                  'azimuth_in',
                  'azimuth_out',
                  '_pitch_avg',
                  'pitch_in',
                  'pitch_out',
                ],
                import_shots_column_order: [],
                import_shots_hidden_columns: [
                  'azimuth_in',
                  'azimuth_out',
                  '_pitch_avg',
                  'pitch_in',
                  'pitch_out',
                ],
                import_shots_column_widths: {},
                edit_line_column_widths: {},
                // Concrete reveal state so initPanels never falls back to its
                // defaults. Deliberately NOT the shipped default any more: a fresh
                // install opens the data table, but most specs want the map
                // unobstructed, so the fixture keeps it closed and the specs that
                // care about it open it themselves. The shipped default is pinned
                // in Rust (config::tests) and in uiStore.initPanels.test.ts.
                sections_panel_open: true,
                sections_panel_mode: 'pin',
                detail_panel_open: true,
                detail_panel_mode: 'pin',
                data_table_open: false,
                data_table_mode: 'pin',
                ...mockDataTableView,
                ...mockNewLineView,
                ...mockEditLineView,
                ...mockDataWorkspaceView,
                ...mockImportShotsView,
              },
              cache: {
                tile_cache_enabled: true,
                tile_cache_max_mb: 500,
                tile_ttl_days: 30,
              },
              debug: {
                map: {
                  show_hitboxes: mockConfigOverrides.debug?.map?.show_hitboxes ?? false,
                  log_hit_detection: mockConfigOverrides.debug?.map?.log_hit_detection ?? false,
                },
              },
              global_view: {
                fps_threshold: 30,
                tolerance: 0.5,
                throttle_tolerance: 1.0,
              },
              appearance: {
                theme: 'dark',
                day_color_theme: 'light',
                night_color_theme: 'cave',
              },
              syntactic_highlighting: {
                level: 'full',
                preset: 'default',
                overrides: {},
              },
              // Spread LAST so a stored `[gas]` block wins over the literal's
              // own, exactly as in get_config. (`panels` already picks up
              // mockDataTableView above.)
              ...(mockGasConfig ? { gas: mockGasConfig } : {}),
              ...(mockMapPalette ? { map_palette: mockMapPalette } : {}),
              people: { recent: mockRecentPeople() },
            };
            return [baseConfig, false];
          }

          case 'list_recent_projects':
            return [
              {
                name: 'Cave System Alpha',
                location: 'Yucatan, Mexico',
                file_path: '/projects/cave-alpha.stalx',
                modified_at: new Date().toISOString(),
                line_count: 5,
                total_length: 1250.5,
                gps_center: [-87.4631, 20.2137],
                gps_bounds: {
                  north: 20.2200,
                  south: 20.2074,
                  east: -87.4568,
                  west: -87.4694,
                },
              },
              {
                name: 'Underwater Cave Beta',
                location: 'Florida, USA',
                file_path: '/projects/cave-beta.stalx',
                modified_at: new Date(Date.now() - 86400000).toISOString(),
                line_count: 3,
                total_length: 820.0,
                gps_center: [-82.4584, 29.6516],
                gps_bounds: {
                  north: 29.6550,
                  south: 29.6482,
                  east: -82.4521,
                  west: -82.4647,
                },
              },
              {
                name: 'Deep Cave Gamma',
                location: 'Bahamas',
                file_path: '/projects/cave-gamma.stalx',
                modified_at: new Date(Date.now() - 172800000).toISOString(),
                line_count: 8,
                total_length: 2100.3,
                gps_center: [-77.3963, 25.0343],
                gps_bounds: null,
              },
              {
                name: 'Local Survey (No GPS)',
                location: 'Unknown',
                file_path: '/projects/local-survey.stalx',
                modified_at: new Date(Date.now() - 259200000).toISOString(),
                line_count: 2,
                total_length: 350.0,
                gps_center: null,
                gps_bounds: null,
              },
            ].map((p) =>
              recentNameOverrides[p.file_path]
                ? { ...p, name: recentNameOverrides[p.file_path] }
                : p
            );

          case 'get_project_warnings':
            return [];

          case 'history_discarded':
            // #473: whether the open project's edit history was unreadable and
            // replaced by an empty stack. A peek, not a take - the real command
            // keeps answering the same thing while the project is open, so the
            // mock must too or a re-render would clear the banner.
            mockHistoryDiscardedCalls += 1;
            return mockHistoryDiscarded;

          case 'take_conversion_notice': {
            // Taken once, like the backend's: a second ask answers null.
            const notice = mockConversionNotice;
            mockConversionNotice = null;
            return notice;
          }

          case 'project_read_only_reason': {
            // A peek: the condition lasts as long as the project is open.
            const text = mockReadOnlyText();
            return text === null ? null : { text, awaiting_upgrade: mockAwaitingUpgrade };
          }

          case 'check_format_upgrade': {
            if (mockSpeleoAcceptsV2 && mockAwaitingUpgrade?.held_by_speleodb) {
              mockAwaitingUpgrade = { ...mockAwaitingUpgrade, can_upgrade: true };
            }
            const text = mockReadOnlyText();
            return text === null ? null : { text, awaiting_upgrade: mockAwaitingUpgrade };
          }

          case 'accept_format_upgrade': {
            const acknowledgeMismatch = args?.acknowledgeMismatch === true;
            mockAcceptFormatUpgradeCalls.push({ acknowledgeMismatch });
            const awaiting = mockAwaitingUpgrade;
            if (awaiting === null) {
              throw new Error('UPGRADE_REFUSED: the open project is not waiting for an upgrade');
            }
            if (awaiting.mismatch !== null && !acknowledgeMismatch) {
              throw new Error('UPGRADE_REFUSED: the conversion found differences it cannot explain; the upgrade needs Upgrade anyway');
            }
            if (awaiting.held_by_speleodb && !awaiting.can_upgrade) {
              throw new Error('UPGRADE_REFUSED: the project is linked to SpeleoDB, which has not said it accepts the new format yet');
            }
            mockAwaitingUpgrade = null;
            const name = (projectPath ?? 'project.stalx').split(/[\\/]/).pop() ?? 'project.stalx';
            // The accept saves through the normal save, which converts the file.
            mockSaveCalls.push({ command: 'accept_format_upgrade', path: null });
            const saveError = mockUpgradeSaveError;
            if (saveError === null) mockLegacyOrigin = false;
            return {
              kept_path: `/mock/backups/${name.replace(/\.stalx$/, '')}.mock.pre-v2.stalx`,
              saved:
                saveError === null
                  ? {
                      success: true,
                      saved_path: projectPath,
                      error: null,
                      warnings: [],
                      line_ids: [],
                      legacy_converted: 'saved',
                      legacy_converted_from: 'old_format',
                    }
                  : { success: false, error: saveError, warnings: [], line_ids: [] },
            };
          }

          case 'project_file_is_legacy':
            // A peek: the file on disk stays the 0.6.0 file until a save
            // converts it (the save clears `mockLegacyOrigin`).
            return mockLegacyOrigin;

          case 'resolve_warning':
          case 'unresolve_warning':
            // Mirror AppState::guard_ignore: a newer-format read-only file
            // refuses every ignore change without dirtying the project.
            if (mockReadOnlyText() !== null) {
              throw new Error(
                `READ_ONLY_FILE: warning change is disabled: ${mockReadOnlyClause()} and is open read-only`
              );
            }
            // A warning ignore is survey content on the station graph: it marks
            // the project dirty and rides the next save, with no undo entry
            // (plan 6.5). The mock has no warnings to hide, so only the dirty
            // flag moves.
            mockBackendDirty = true;
            return null;

          case 'has_unsaved_changes':
            // The backend's dirty flag. Only a warning ignore sets it in the
            // mock (every other edit goes through executeCommand, which dirties
            // the frontend itself); a save clears it, and so do a close and an
            // open (the flag belongs to the open project). A survey the open of
            // a 0.6.0 file changed counts until a save converts the file.
            // Nothing counts while it waits for its upgrade: it cannot be saved.
            return mockBackendDirty || (mockConversionUnsaved && mockLegacyOrigin && mockAwaitingUpgrade === null);

          case 'reload_project_full_binary': {
            // "Use the file's version": the open file read again in place of
            // the session, in one operation, and the load's payload back. A
            // file that would not open (moved or deleted,
            // `__MOCK_SET_EXTERNALLY_MODIFIED__('missing')`) refuses with the
            // session and its unsaved changes kept.
            if (!projectPath) {
              throw { code: 'RELOAD_REFUSED', message: 'the project has no file to open again' };
            }
            if (mockExternallyModified === 'missing') {
              throw { code: 'NOT_FOUND', message: `File not found: ${projectPath}` };
            }
            // The session is the file's now, and the guard is on its bytes.
            mockExternallyModified = false;
            return mockHandler('load_project_full_binary', { path: projectPath });
          }

          case 'history_discarded_from_earlier_version':
            // Whether the discarded history was written by an earlier version of the
            // app (the format before compact undo entries) rather than unreadable.
            return mockHistoryDiscardedEarlier;

          case 'remove_from_recent_projects':
            // Mock remove from recent - just return success
            console.log('[Mock IPC] remove_from_recent_projects called with:', args);
            return { success: true, line_ids: [] };

          case 'delete_project':
            // Mock destructive delete - acknowledge success. We don't mutate the
            // hardcoded recents list here (would leak across tests in a worker);
            // the store + Rust tests cover the recents-removal side effect.
            console.log('[Mock IPC] delete_project called with:', args);
            return { success: true, line_ids: [] };

          case 'list_backups': {
            const path = String(args?.path ?? '');
            const stem = fileNameOf(path).replace(/\.[^.]*$/, '');
            const backups: Array<TmlWire<BackupInfo>> = [];
            const restored = restoredAt[path];
            if (restored) {
              backups.push({
                path: path.slice(0, path.length - fileNameOf(path).length) + preRestoreNameOf(path),
                sizeBytes: 4608,
                modifiedAt: restored,
                kind: 'pre_restore',
              });
            }
            backups.push({
              path: `/mock/app-data/backups/${stem}.0123456789ab.20261120T101112.123456789Z.pre-v2.stalx`,
              sizeBytes: 184320,
              modifiedAt: '2026-11-20T12:11:12.123Z',
              kind: 'pre_upgrade',
            });
            return backups;
          }

          case 'restore_from_backup': {
            const projectPath = String(args?.projectPath ?? '');
            const backupPath = String(args?.backupPath ?? '');
            restoreCalls.push({ projectPath, backupPath });
            restoredAt[projectPath] = new Date().toISOString();
            const kept = preRestoreNameOf(projectPath);
            if (fileNameOf(backupPath) === kept) {
              return `Restored ${kept}, the copy the last restore kept. The two files swapped places: ${kept} now holds the file it replaced, so restoring it again switches back.`;
            }
            const from = backupPath.endsWith('.pre-v2.stalx')
              ? 'Restored the original from before the upgrade to the new format.'
              : `Restored from ${fileNameOf(backupPath)}.`;
            return `${from} The file it replaced is kept as ${kept} and is listed with the earlier copies, so you can switch back.`;
          }

          case 'set_project_name_for_path': {
            const p = String(args?.path ?? '');
            const name = String(args?.name ?? '').trim();
            if (!name) return { success: false, warnings: [], error: 'Project name cannot be empty', line_ids: [] };
            recentNameOverrides[p] = name;
            const openPath = currentProject?.file_path ?? null;
            if (!currentProject || openPath !== p) {
              return { success: true, warnings: [], error: null, line_ids: [], no_change: true };
            }
            if (currentProject.name === name) {
              return { success: true, warnings: [], error: null, line_ids: [], no_change: true };
            }
            currentProject.name = name;
            return { success: true, warnings: [], error: null, line_ids: [] };
          }

          // Display settings (per-project) - uses in-memory storage for persistence testing
          case 'save_display_setting': {
            // Persist setting to in-memory storage
            const key = args?.key as string;
            const value = args?.value as string;
            if (key && value !== undefined) {
              // The Line names toggle is stored under its pre-rename row key
              // (src/store/displaySettingKeys.ts); the backend's load reads
              // "showSectionNames" back into the wire field showLineNames.
              mockDisplaySettings[key === 'showSectionNames' ? 'showLineNames' : key] = value;
              console.log(`[Mock IPC] save_display_setting: ${key}=${value}`);
            }
            return undefined;
          }

          // Window plugin commands
          case 'plugin:window|set_title':
          case 'plugin:window|current':
            return { label: 'main' };

          // The real teardown the exit flow ends in (`useBeforeUnload`'s
          // closeWindowNow -> getCurrentWindow().destroy()). Counted, not just
          // swallowed, so a spec can assert that an UNGUARDED close actually
          // PROCEEDED - "no dialog appeared" alone also holds when the close
          // handler silently did nothing.
          case 'plugin:window|destroy':
            windowDestroyCount += 1;
            return null;

          // `performQuit()` asks for a close; the real backend prevents it and
          // re-emits `tauri://close-requested`, which the app turns into the
          // destroy above. Counted for the same reason.
          case 'plugin:window|close':
            windowCloseCount += 1;
            return null;

          // Plugin commands
          case 'plugin:dialog|open':
            // Count picker opens so a spec can prove the read-only-map guard (#243)
            // blocks Import before the picker even opens.
            dialogOpenCount += 1;
            // Return a mock file path for testing
            return '/mock/test-survey.dmp';
          case 'plugin:dialog|save':
            return '/mock/saved-project.stalx';

          // Path plugin: resolve a base directory to an absolute mock path.
          // Used by documentDir()/downloadDir() in the saveDialog() helper.
          case 'plugin:path|resolve_directory': {
            const baseDirs: Record<number, string> = {
              6: '/mock/documents', // BaseDirectory.Document
              7: '/mock/downloads', // BaseDirectory.Download
            };
            const dir = args?.directory as number | undefined;
            return (dir !== undefined && baseDirs[dir]) || '/mock/home';
          }

          case 'plugin:fs|read':
          case 'plugin:fs|readFile':
            return new Uint8Array([]);

          case 'plugin:fs|write':
          case 'plugin:fs|writeFile':
            return null;

          case 'plugin:fs|exists':
            return false;

          // Opener plugin commands
          case 'plugin:opener|reveal_item_in_dir':
            console.log('[Mock IPC] reveal_item_in_dir called with:', args);
            return undefined;

          case 'plugin:opener|open_path':
            console.log('[Mock IPC] open_path called with:', args);
            return undefined;

          // Export commands
          case 'export_csv':
            console.log('[Mock IPC] export_csv called with:', args);
            return { success: true, path: args?.path };

          case 'export_json':
            console.log('[Mock IPC] export_json called with:', args);
            return { success: true, path: args?.path };

          case 'export_tml':
            console.log('[Mock IPC] export_tml called with:', args);
            return exportTmlNotes;

          // Dive-profile export (#299). Records the call so a spec can assert the plan INPUTS
          // reached the backend - the real command recomputes the reach field from them rather
          // than trusting a client-held one, so sending them is the contract under test.
          case 'export_dive_profile': {
            const win = window as unknown as Record<string, unknown>;
            const calls = (win.__MOCK_DIVE_PROFILE_EXPORTS__ as unknown[]) ?? [];
            calls.push({ path: args?.path, format: args?.format, request: args?.request });
            win.__MOCK_DIVE_PROFILE_EXPORTS__ = calls;
            return undefined;
          }

          case 'render_dive_profile_text':
            return [
              'Mock Cave - planned dive profile',
              'Planned penetration profile from Stalagmight. NOT a decompression schedule.',
              '',
              '   Dist(m)   Depth(m)   Runtime      Gas(L)  Leg',
              '       0.0        0.0      0:00           0  in',
            ].join('\n');

          case 'export_value_histogram': {
            // Distance uses a fixed plausible ramp over the full graph; depth
            // mirrors the backend by filtering out `hiddenLineIds` from the
            // current mock project's lines (falling back to 0..40 m when no
            // lines have been seeded).
            const kind = args?.kind as string | undefined;
            const bins = Math.min(1024, Math.max(1, (args?.bins as number | undefined) ?? 64));
            if (kind === 'distance') {
              const counts = Array.from({ length: bins }, (_, k) =>
                Math.round(20 * Math.exp(-((k - bins / 3) ** 2) / (bins * 2))),
              );
              return { min: 0, max: 250, counts };
            }
            const hiddenSet = new Set<number>(
              Array.isArray(args?.hiddenLineIds) ? (args.hiddenLineIds as number[]) : [],
            );
            const allLines = (currentProject?.lines ?? []) as Array<{
              id: number;
              shots?: Array<{ depth_in?: number; depth_out?: number }>;
            }>;
            if (allLines.length === 0) {
              const counts = Array.from({ length: bins }, (_, k) =>
                Math.round(20 * Math.exp(-((k - bins / 3) ** 2) / (bins * 2))),
              );
              return { min: 0, max: 40, counts };
            }
            const visibleLines = allLines.filter((l) => !hiddenSet.has(l.id));
            if (visibleLines.length === 0) {
              return { min: 0, max: 50, counts: Array.from({ length: bins }, () => 0) };
            }
            const depths: number[] = [];
            let min = Infinity;
            let max = -Infinity;
            for (const line of visibleLines) {
              const shots = line.shots ?? [];
              if (shots.length > 0) {
                const first = shots[0]!.depth_in;
                if (typeof first === 'number' && Number.isFinite(first)) {
                  depths.push(first);
                  if (first < min) min = first;
                  if (first > max) max = first;
                }
                for (const s of shots) {
                  if (typeof s.depth_in === 'number' && Number.isFinite(s.depth_in)) {
                    if (s.depth_in < min) min = s.depth_in;
                    if (s.depth_in > max) max = s.depth_in;
                  }
                  if (typeof s.depth_out === 'number' && Number.isFinite(s.depth_out)) {
                    depths.push(s.depth_out);
                    if (s.depth_out < min) min = s.depth_out;
                    if (s.depth_out > max) max = s.depth_out;
                  }
                }
              }
            }
            if (depths.length === 0 || !Number.isFinite(min) || !Number.isFinite(max)) {
              return { min: 0, max: 50, counts: Array.from({ length: bins }, () => 0) };
            }
            const counts = Array.from({ length: bins }, () => 0);
            const span = max - min;
            for (const d of depths) {
              const k = span > 0 ? Math.min(bins - 1, Math.max(0, Math.floor(((d - min) / span) * bins))) : 0;
              counts[k]! += 1;
            }
            return { min, max, counts };
          }

          case 'preview_svg_export': {
            // Stick-map preview lives in the same backend command pipeline; the
            // mock returns a tiny but valid SVG so the preview component can
            // render without hitting Rust during e2e tests.
            const opts = args?.options as Record<string, unknown> | undefined;
            const threshold = (opts?.branching_threshold as number | undefined) ?? 0;
            // Encode the threshold in a data attribute so tests can verify
            // the preview re-fetches when the slider changes; likewise the
            // colour scales the export would draw (palette head + levels).
            const scaleTag = (sc: unknown): string => {
              const v = sc as { palette?: string[]; levels?: { min: number; max: number; gamma: number } } | undefined;
              if (!v) return 'none';
              return `${v.palette?.[0] ?? 'theme'}:${v.levels ? `${v.levels.min}-${v.levels.max}-${v.levels.gamma}` : 'auto'}`;
            };
            return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" data-threshold="${threshold}" data-depth-scale="${scaleTag(opts?.depth_scale)}" data-distance-scale="${scaleTag(opts?.distance_scale)}"><rect width="100" height="100" fill="#ffffff"/><line x1="10" y1="50" x2="90" y2="50" stroke="#000000" stroke-width="1"/></svg>`;
          }

          case 'export_image': {
            console.log('[Mock IPC] export_image called with:', args);
            // Store args for test assertions via __E2E_MOCKS__.getLastExportImageArgs()
            const exportOptions = args?.options as Record<string, unknown> | undefined;

            // Validate the slimmed ExportImageOptions shape (matches the new
            // backend struct): format + dpi + branching_threshold only.
            if (exportOptions) {
              if (exportOptions.format === undefined) {
                throw new Error('[Mock IPC] export_image: missing required option "format"');
              }
              if (exportOptions.dpi === undefined) {
                throw new Error('[Mock IPC] export_image: missing required option "dpi"');
              }
              if (exportOptions.branching_threshold === undefined) {
                throw new Error('[Mock IPC] export_image: missing required option "branching_threshold"');
              }
              const validFormats = ['png', 'svg', 'pdf'];
              if (!validFormats.includes(exportOptions.format as string)) {
                throw new Error(`[Mock IPC] export_image: invalid format "${exportOptions.format}", must be one of: ${validFormats.join(', ')}`);
              }
            }

            lastExportImageArgs = {
              path: args?.path,
              options: exportOptions ? { ...exportOptions } : null,
            };
            console.log('[Mock IPC] export_image options:', JSON.stringify(exportOptions));
            // Generate a unique loadingId for this export (matches ProgressEmitter behavior)
            const exportLoadingId = Date.now();
            // Emit loading-progress events using shared infrastructure format
            // Use longer delays to allow tests to observe progress states
            setTimeout(() => {
              window.__TAURI_INTERNALS__?.invoke('plugin:event|emit', {
                event: 'loading-progress',
                payload: {
                  loadingId: exportLoadingId,
                  phase: 'export_generating',
                  phaseIndex: 1,
                  phaseCount: 4,
                  current: null,
                  total: null,
                  overallPercent: 30,
                  isIndeterminate: true,
                },
              }).catch(() => {});
            }, 100);
            setTimeout(() => {
              window.__TAURI_INTERNALS__?.invoke('plugin:event|emit', {
                event: 'loading-progress',
                payload: {
                  loadingId: exportLoadingId,
                  phase: 'export_writing',
                  phaseIndex: 2,
                  phaseCount: 4,
                  current: 1,
                  total: 1,
                  overallPercent: 90,
                  isIndeterminate: false,
                },
              }).catch(() => {});
            }, 300);
            setTimeout(() => {
              window.__TAURI_INTERNALS__?.invoke('plugin:event|emit', {
                event: 'loading-progress',
                payload: {
                  loadingId: exportLoadingId,
                  phase: 'export_complete',
                  phaseIndex: 3,
                  phaseCount: 4,
                  current: 1,
                  total: 1,
                  overallPercent: 100,
                  isIndeterminate: false,
                },
              }).catch(() => {});
            }, 400);
            // Return after delay to allow progress events to be received and observed
            return new Promise(resolve => setTimeout(() => resolve({ success: true, path: args?.path }), 500));
          }

          // Line and shot editing commands
          case 'update_shot': {
            console.log('[Mock IPC] update_shot called with:', args);
            // Mutate currentProject to support persistence testing
            // Note: Tauri invoke passes camelCase from JS side
            if (currentProject && args) {
              const lineId = args.lineId as number;
              const shotId = args.shotId as number;
              const updates = args.updates as Record<string, unknown>;
              const line = (currentProject.lines as Array<{ id: number; shots: Array<{ id: number } & Record<string, unknown>> }>)
                .find(s => s.id === lineId);
              if (line) {
                const shot = line.shots.find(sh => sh.id === shotId);
                if (shot && updates) {
                  if (!mockCreditBatchStep) structuralUndo.push(structuredClone({ project: currentProject, joins: colocatedJoins }));
                  Object.assign(shot, updates);
                  console.log('[Mock IPC] update_shot: applied updates to shot', shotId, updates);
                }
              }
            }
            return { success: true, line_ids: [] };
          }

          case 'delete_shot': {
            console.log('[Mock IPC] delete_shot called with:', args);
            // #310: a plain no-op response left every station index unchanged, so nothing
            // could ever be renumbered to test a live anchored pin against. Splice the shot
            // out in place - the real backend's `remove_shot_with_rewire` shortens the line
            // by one shot the same way, shifting every later station down by one index.
            if (currentProject && args) {
              const lineId = args.lineId as number;
              const shotId = args.shotId as number;
              const line = (
                currentProject.lines as Array<{ id: number; shots: Array<{ id: number }> }>
              ).find((s) => s.id === lineId);
              if (line) {
                const idx = line.shots.findIndex((sh) => sh.id === shotId);
                if (idx >= 0) line.shots.splice(idx, 1);
              }
            }
            return { success: true, line_ids: [] };
          }

          case 'delete_last_shot_and_line':
            console.log('[Mock IPC] delete_last_shot_and_line called with:', args);
            return { success: true, line_ids: [] };

          case 'preview_delete_shot': {
            console.log('[Mock IPC] preview_delete_shot called with:', args);
            return mockDeleteOutcomes(args?.lineId as number, args?.shotId as number, args?.shotId as number).impact;
          }

          case 'delete_shot_and_split': {
            // Recorded so a spec can read the second half's colour (`colorB`,
            // demo finding I-9) the dialog sent.
            console.log('[Mock IPC] delete_shot_and_split called with:', args);
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_DELETE_SPLIT_CALLS__ as unknown[] | undefined;
            win.__MOCK_DELETE_SPLIT_CALLS__ = [...(Array.isArray(existing) ? existing : []), args ?? null];
            return { success: true, line_ids: [] };
          }

          case 'split_line': {
            console.log('[Mock IPC] split_line called with:', args);
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_SPLIT_LINE_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args ?? null);
            win.__MOCK_SPLIT_LINE_CALLS__ = calls;

            type MockLine = { id: number; name: string; color: string; shots: Array<{ id: number } & Record<string, unknown>> } & Record<string, unknown>;
            const lines = (currentProject?.lines ?? []) as MockLine[];
            const lineId = (args?.lineId ?? args?.line_id) as number;
            const at = args?.at as { type: 'station'; station_index: number } | { type: 'shot'; shot_id: number; distance: number } | undefined;
            const options = args?.options as { name_b: string; color_b: string; name_a: string; color_a: string } | undefined;
            const line = lines.find((s) => s.id === lineId);
            if (!line || !at || !options) {
              return { success: false, error: `Line ${lineId} not found`, line_ids: [], warnings: [] };
            }
            let k: number;
            if (at.type === 'station') {
              k = at.station_index;
            } else {
              const idx = line.shots.findIndex((s) => s.id === at.shot_id);
              if (idx < 0) {
                return { success: false, error: `Shot ${at.shot_id} not found`, line_ids: [], warnings: [] };
              }
              const target = line.shots[idx] as Record<string, unknown> & { id: number };
              const length = (target.length as number) ?? 0;
              if (at.distance < 0.01) {
                k = idx;
              } else if (length - at.distance < 0.01) {
                k = idx + 1;
              } else {
                const nextId = line.shots.reduce((max, s) => Math.max(max, s.id), 0) + 1;
                line.shots.splice(idx, 0, { ...target, id: nextId, length: at.distance, comment: null, marker_index: null });
                target.length = length - at.distance;
                k = idx + 1;
              }
            }
            if (k <= 0 || k >= line.shots.length) {
              return { success: false, error: 'Cannot split a line at its first or last station', line_ids: [], warnings: [] };
            }
            structuralUndo.push(structuredClone({ project: currentProject, joins: colocatedJoins }));
            lineCounter = Math.max(lineCounter, ...lines.map((s) => s.id)) + 1;
            const newLine: MockLine = {
              ...line,
              id: lineCounter,
              name: options.name_b,
              color: options.color_b,
              shots: line.shots.slice(k),
            };
            line.shots = line.shots.slice(0, k);
            line.name = options.name_a;
            line.color = options.color_a;
            lines.push(newLine);
            // The station graph (plan 5.4): the second half starts ON the split
            // station, so the halves share it, one junction. The mock records
            // it as a merge of the two slots.
            (currentProject!.station_merges as Array<{ station_a: MockStationRef; station_b: MockStationRef }>).push({
              station_a: { line_id: line.id, station_index: line.shots.length },
              station_b: { line_id: newLine.id, station_index: 0 },
            });
            // The backend touches the project, as every edit does (the ruler and the reach
            // field reset on modified_at); the undo snapshot keeps the value from before.
            if (currentProject) currentProject.modified_at = new Date(Date.now() + 1).toISOString();
            return { success: true, line_id: newLine.id, line_ids: [line.id, newLine.id], warnings: [], error: null };
          }

          case 'combine_candidate':
          case 'combine_candidate_for_lines': {
            // A small model of the real query (`combine_candidate.rs`): two
            // line ends touch when they are station-merged, a split left
            // them co-located, or a loop closure ties them. At a junction the
            // station query lists every partner; the others at the point stay
            // as branches. A station in the MIDDLE of a line at the point
            // passes through. Across a closure the other line moves by the
            // misclosure, and any other merge between the two becomes a
            // closure (the real plan also tears ties through third lines).
            type Ref = { line_id: number; station_index: number };
            type MockLine = { id: number; shots: unknown[] };
            const lines = (currentProject?.lines ?? []) as MockLine[];
            const merges = (currentProject?.station_merges ?? []) as Array<{ station_a: Ref; station_b: Ref }>;
            const closures = (currentProject?.loop_closures ?? []) as Array<{
              station_a: Ref;
              station_b: Ref;
              misclosure_distance?: number;
              horizontal_misclosure?: number;
            }>;
            const same = (x: Ref, y: Ref) => x.line_id === y.line_id && x.station_index === y.station_index;
            const closureBetween = (x: Ref, y: Ref) =>
              closures.find((c) => (same(c.station_a, x) && same(c.station_b, y)) || (same(c.station_a, y) && same(c.station_b, x)));
            const isEnd = (r: Ref) => {
              const line = lines.find((s) => s.id === r.line_id);
              return !!line && (r.station_index === 0 || r.station_index === line.shots.length);
            };
            const partnersOf = (r: Ref): Ref[] => [
              ...merges.flatMap((m) => (same(m.station_a, r) ? [m.station_b] : same(m.station_b, r) ? [m.station_a] : [])),
              ...colocatedJoins.flatMap(([x, y]) => (same(x, r) ? [y] : same(y, r) ? [x] : [])),
              ...closures.flatMap((c) => (same(c.station_a, r) ? [c.station_b] : same(c.station_b, r) ? [c.station_a] : [])),
            ];
            const candidate = (at: Ref, partner: Ref, blocked: string | null, branches: number[] = []) => {
              const [a, b] = at.line_id < partner.line_id ? [at, partner] : [partner, at];
              const sa = lines.find((s) => s.id === a.line_id);
              const sb = lines.find((s) => s.id === b.line_id);
              const end = (r: Ref, s?: MockLine) => (r.station_index === 0 && (s?.shots.length ?? 0) > 0 ? 'start' : 'end');
              const endA = end(a, sa);
              const endB = end(b, sb);
              const isMerged = merges.some((m) => (same(m.station_a, a) && same(m.station_b, b)) || (same(m.station_a, b) && same(m.station_b, a)));
              const isColocated = colocatedJoins.some(([x, y]) => (same(x, a) && same(y, b)) || (same(x, b) && same(y, a)));
              const closure = !isMerged && !isColocated ? closureBetween(a, b) : undefined;
              const pair = new Set([a.line_id, b.line_id]);
              const torn = merges
                .filter((m) => pair.has(m.station_a.line_id) && pair.has(m.station_b.line_id) && m.station_a.line_id !== m.station_b.line_id)
                .filter((m) => !((same(m.station_a, a) && same(m.station_b, b)) || (same(m.station_a, b) && same(m.station_b, a))))
                .map((m) => ({ station_a: m.station_a, station_b: m.station_b, kind: 'merge', reason: 'loop' }));
              // The mock's co-located ends coincide exactly, so only a closure
              // join moves a side (the backend also moves one by a side-by-side
              // residual under 1 mm, #740, which the dialog does not list).
              // Horizontal, as the backend's chain gap is.
              const shift = closure ? (closure.horizontal_misclosure ?? closure.misclosure_distance ?? 0) : 0;
              const plan = (kept: number, other: number) => {
                const [keptJoin, otherJoin] = kept === a.line_id ? [a, b] : [b, a];
                const removed = mockCombineRemovals(keptJoin, otherJoin);
                return {
                  kept,
                  moving_line: shift > 0.001 ? other : null,
                  kept_moves_because: null,
                  moved_lines: shift > 0.001 ? [other] : [],
                  shift_m: shift > 0.001 ? shift : 0,
                  torn_ties: torn,
                  azimuth_rotation_deg: null,
                  join_offset_change_m: null,
                  ...(removed.length > 0 ? { closures_removed_across_one_shot: removed } : {}),
                };
              };
              return {
                line_a: a.line_id,
                line_b: b.line_id,
                end_a: endA,
                end_b: endB,
                station_a: a,
                station_b: b,
                merged: isMerged,
                join_kind: isMerged ? 'merged' : closure ? 'closure' : 'co_located',
                reverses: endA === endB,
                blocked_reason: blocked,
                blocked_keeping_a: null,
                blocked_keeping_b: null,
                shot_count_a: sa?.shots.length ?? 0,
                shot_count_b: sb?.shots.length ?? 0,
                comment_a: null,
                comment_b: null,
                station_name_a: null,
                station_name_b: null,
                depth_difference_m: null,
                branches,
                loose_ends: [],
                passing_through: [],
                repeated_shot_ids: 0,
                plan_keeping_a: plan(a.line_id, b.line_id),
                plan_keeping_b: plan(b.line_id, a.line_id),
              };
            };
            const forStation = (at: Ref) => {
              if (!isEnd(at)) return [];
              const partners = partnersOf(at);
              const ends = partners.filter((p) => isEnd(p));
              if (ends.length === 0) {
                return partners.length === 0 ? [] : [candidate(at, partners[0]!, 'Merged to the middle of another line')];
              }
              return ends.map((partner) =>
                candidate(
                  at,
                  partner,
                  null,
                  ends.filter((p) => p !== partner).map((p) => p.line_id)
                )
              );
            };
            if (cmd === 'combine_candidate') {
              // The station menu asks for every pair at the point: the clicked
              // line's first, then each pair of the others ending there.
              const at = args?.station as Ref;
              const own = forStation(at);
              const ends = isEnd(at) ? partnersOf(at).filter((p) => isEnd(p)) : [];
              const others = ends.flatMap((x, i) =>
                ends
                  .slice(i + 1)
                  .filter((y) => y.line_id !== x.line_id)
                  .map((y) => candidate(x, y, null, [at.line_id])),
              );
              return [...own, ...others];
            }
            const [first, second] = [args?.a as number, args?.b as number];
            const ends = (id: number): Ref[] => {
              const line = lines.find((s) => s.id === id);
              return line ? [{ line_id: id, station_index: 0 }, { line_id: id, station_index: line.shots.length }] : [];
            };
            if (first === second || ends(first).length === 0 || ends(second).length === 0) return null;
            for (const at of ends(first)) {
              const found = forStation(at).find((c) => c.line_a === second || c.line_b === second);
              if (found) return found;
            }
            return candidate(
              ends(first)[1]!,
              ends(second)[0]!,
              'These lines do not meet at an end station: merge two of their ends, or create a loop closure between them, first'
            );
          }

          case 'combine_lines': {
            console.log('[Mock IPC] combine_lines called with:', args);
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_COMBINE_LINES_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args ?? null);
            win.__MOCK_COMBINE_LINES_CALLS__ = calls;
            type Ref = { line_id: number; station_index: number };
            type MockLine = { id: number; name: string; color: string; shots: Array<{ id: number } & Record<string, unknown>> } & Record<string, unknown>;
            const lines = (currentProject?.lines ?? []) as MockLine[];
            const kept = lines.find((s) => s.id === (args?.kept as number));
            const other = lines.find((s) => s.id === (args?.other as number));
            const options = args?.options as { name: string; color: string; join?: { kept: string; other: string } } | undefined;
            if (!kept || !other || !options || kept === other) {
              return { success: false, error: 'Lines not found', line_ids: [], warnings: [] };
            }
            const merges = (currentProject?.station_merges ?? []) as Array<{ station_a: Ref; station_b: Ref }>;
            const loopClosures = (currentProject?.loop_closures ?? []) as Array<{ station_a: Ref; station_b: Ref } & Record<string, unknown>>;
            const sameRef = (x: Ref, y: Ref) => x.line_id === y.line_id && x.station_index === y.station_index;
            const closureOf = (x: Ref, y: Ref) =>
              loopClosures.find((c) => (sameRef(c.station_a, x) && sameRef(c.station_b, y)) || (sameRef(c.station_a, y) && sameRef(c.station_b, x)));
            const touching = (x: Ref, y: Ref) =>
              Boolean(closureOf(x, y)) ||
              merges.some((m) => (m.station_a.line_id === x.line_id && m.station_a.station_index === x.station_index && m.station_b.line_id === y.line_id && m.station_b.station_index === y.station_index) ||
                (m.station_b.line_id === x.line_id && m.station_b.station_index === x.station_index && m.station_a.line_id === y.line_id && m.station_a.station_index === y.station_index)) ||
              colocatedJoins.some(([a, b]) => (a.line_id === x.line_id && a.station_index === x.station_index && b.line_id === y.line_id && b.station_index === y.station_index) ||
                (b.line_id === x.line_id && b.station_index === x.station_index && a.line_id === y.line_id && a.station_index === y.station_index));
            const keptEnd = { line_id: kept.id, station_index: kept.shots.length };
            const keptStart = { line_id: kept.id, station_index: 0 };
            const otherStart = { line_id: other.id, station_index: 0 };
            const otherEnd = { line_id: other.id, station_index: other.shots.length };
            let pairing: 'append' | 'append-reversed' | 'prepend' | 'prepend-reversed' | null = null;
            if (options.join) {
              // The join the dialog showed: two lines in a loop meet twice.
              const k = options.join.kept === 'end' ? keptEnd : keptStart;
              const o = options.join.other === 'end' ? otherEnd : otherStart;
              if (touching(k, o)) {
                const reversed = options.join.kept === options.join.other;
                if (options.join.kept === 'end') pairing = reversed ? 'append-reversed' : 'append';
                else pairing = reversed ? 'prepend-reversed' : 'prepend';
              }
            } else if (touching(keptEnd, otherStart)) pairing = 'append';
            else if (touching(keptEnd, otherEnd)) pairing = 'append-reversed';
            else if (touching(keptStart, otherEnd)) pairing = 'prepend';
            else if (touching(keptStart, otherStart)) pairing = 'prepend-reversed';
            if (!pairing) {
              return { success: false, error: 'These lines do not meet at an end station', line_ids: [], warnings: [] };
            }
            structuralUndo.push(structuredClone({ project: currentProject, joins: colocatedJoins }));
            const mod360 = (a: number) => ((a % 360) + 360) % 360;
            let moved = other.shots.map((shot) => ({ ...shot }));
            if (pairing.endsWith('reversed')) {
              moved = moved.reverse().map((shot) => ({
                ...shot,
                azimuth_in: mod360(((shot.azimuth_out as number) ?? 0) + 180),
                azimuth_out: mod360(((shot.azimuth_in as number) ?? 0) + 180),
                depth_in: shot.depth_out,
                depth_out: shot.depth_in,
              }));
            }
            let nextId = kept.shots.reduce((max, s) => Math.max(max, s.id), kept.id * 100000) + 1;
            moved = moved.map((shot) => ({ ...shot, id: nextId++ }));
            const nk = kept.shots.length;
            const no = other.shots.length;
            const joined = pairing;
            // Where a station of either line lands in the combined one.
            const home = (r: Ref): Ref => {
              if (r.line_id === kept.id) return { line_id: kept.id, station_index: joined.startsWith('append') ? r.station_index : r.station_index + no };
              if (r.line_id !== other.id) return r;
              const i = joined.endsWith('reversed') ? no - r.station_index : r.station_index;
              return { line_id: kept.id, station_index: joined.startsWith('append') ? nk + i : i };
            };
            const joinStations = joined.startsWith('append')
              ? [keptEnd, joined.endsWith('reversed') ? otherEnd : otherStart]
              : [keptStart, joined.endsWith('reversed') ? otherStart : otherEnd];
            const isJoin = (x: Ref, y: Ref) =>
              (sameRef(x, joinStations[0]!) && sameRef(y, joinStations[1]!)) || (sameRef(x, joinStations[1]!) && sameRef(y, joinStations[0]!));
            // Any other merge between the two becomes a loop closure inside the
            // combined line; the closure at the join goes.
            const between = (m: { station_a: Ref; station_b: Ref }) => {
              const ids = new Set([m.station_a.line_id, m.station_b.line_id]);
              return ids.has(kept.id) && ids.has(other.id) && ids.size === 2 && !isJoin(m.station_a, m.station_b);
            };
            const tornMerges = merges.filter(between);
            // What the dialog listed as removed across one shot (#746): gone,
            // and one warning each, named by the stations before the combine.
            const removedTies = mockCombineRemovals(joinStations[0]!, joinStations[1]!);
            const isRemoved = (m: { station_a: Ref; station_b: Ref }) =>
              removedTies.some((r) => sameRef(r.station_a, m.station_a) && sameRef(r.station_b, m.station_b));
            // Each station with its line's name before the combine, as the
            // backend names them (the other line is gone afterwards).
            const label = (r: Ref) => {
              const name = lines.find((x) => x.id === r.line_id)?.name?.trim();
              return `${name ? name : `Line ${r.line_id}`} ${r.line_id}:${r.station_index}`;
            };
            // No `parts` (RS-PROSE, optional): the toast reads these words plain.
            const removedWarnings = removedTies.map((r) => ({
              code: 'CLOSURE_REMOVED_ACROSS_ONE_SHOT',
              message: `Removed the merge of ${label(r.station_a)} and ${label(r.station_b)}: combining the lines left its two stations at the two ends of one shot.`,
              severity: 'warning',
            }));
            if (currentProject) {
              const nextClosureId = loopClosures.reduce((max, c) => Math.max(max, Number(c.id ?? 0)), 0) + 1;
              currentProject.loop_closures = [
                ...loopClosures
                  .filter((c) => !isJoin(c.station_a, c.station_b))
                  .map((c) => ({ ...c, station_a: home(c.station_a), station_b: home(c.station_b) })),
                ...tornMerges.map((m, i) => ({
                  id: BigInt(nextClosureId + i),
                  station_a: home(m.station_a),
                  station_b: home(m.station_b),
                  path_length: 0,
                  misclosure_distance: 0,
                  error_percentage: 0,
                  horizontal_misclosure: 0,
                  vertical_misclosure: 0,
                  strategy: 'Batch',
                  is_aligned: false,
                })),
              ] as typeof currentProject.loop_closures;
            }
            kept.shots = joined.startsWith('append') ? [...kept.shots, ...moved] : [...moved, ...kept.shots];
            kept.name = options.name;
            kept.color = options.color;
            lines.splice(lines.indexOf(other), 1);
            if (currentProject) {
              currentProject.station_merges = merges.filter(
                (m) => !between(m) && !isRemoved(m) && m.station_a.line_id !== other.id && m.station_b.line_id !== other.id
              ) as typeof currentProject.station_merges;
            }
            colocatedJoins = colocatedJoins.filter(([a, b]) => a.line_id !== other.id && b.line_id !== other.id);
            // The backend touches the project, as every edit does (the ruler and the reach
            // field reset on modified_at); the undo snapshot keeps the value from before.
            if (currentProject) currentProject.modified_at = new Date(Date.now() + 1).toISOString();
            return { success: true, line_id: kept.id, line_ids: [kept.id], warnings: removedWarnings, error: null };
          }

          case 'preview_delete_shot_range': {
            console.log('[Mock IPC] preview_delete_shot_range called with:', args);
            const { impact, place } = mockDeleteOutcomes(
              args?.lineId as number,
              args?.startShotId as number,
              args?.endShotId as number,
            );
            return { ...place, ...impact, blocking_datums: [] };
          }

          case 'delete_shot_range_split':
            console.log('[Mock IPC] delete_shot_range_split called with:', args);
            return { success: true, line_ids: [] };

          case 'delete_shot_range_shift':
            console.log('[Mock IPC] delete_shot_range_shift called with:', args);
            return { success: true, line_ids: [] };

          case 'update_line': {
            console.log('[Mock IPC] update_line called with:', args);
            // Mutate currentProject to support persistence testing
            // Note: Tauri invoke passes camelCase from JS side
            if (currentProject && args) {
              const lineId = args.lineId as number;
              const updates = args.updates as Record<string, unknown>;
              const line = (currentProject.lines as Array<{ id: number } & Record<string, unknown>>)
                .find(s => s.id === lineId);
              if (line && updates) {
                // The legacy surveyor/date land on EVERY shot, as the backend's
                // `LineUpdates` does: the surveyors (and, for the Ariane
                // "explorers / surveyors" form, the explorers) from the text.
                const shots = (line.shots as Array<Record<string, unknown>> | undefined) ?? [];
                for (const shot of shots) {
                  const credit = structuredClone(mockShotCredit(line, shot));
                  if ('surveyor' in updates) {
                    const people = mockLegacyPeople((updates.surveyor as string | null) ?? '');
                    credit.surveyors = people.surveyors;
                    if (people.halves) credit.explorers = people.explorers;
                  }
                  if ('date' in updates) credit.date = (updates.date as string | null) ?? null;
                  if ('surveyor' in updates || 'date' in updates) mockStoreCredit(shot, credit);
                }
                Object.assign(line, updates);
                console.log('[Mock IPC] update_line: applied updates to line', lineId, updates);
              }
            }
            return { success: true, line_ids: [] };
          }

          case 'delete_line': {
            console.log('[Mock IPC] delete_line called with:', args);
            const lineId = (args?.lineId ?? args?.line_id) as number;
            if (currentProject && lineId !== undefined) {
              currentProject.lines = (currentProject.lines as Array<{ id: number }>).filter(
                (s) => s.id !== lineId,
              );
            }
            return { success: true, line_ids: [] };
          }

          case 'reverse_line': {
            console.log('[Mock IPC] reverse_line called with:', args);
            const lineId = (args?.lineId ?? args?.line_id) as number;
            const swapLr = (args?.swapLeftRight ?? args?.swap_left_right ?? false) as boolean;
            const line = (currentProject?.lines as Array<{
              id: number;
              shots: Array<Record<string, unknown>>;
            }> | undefined)?.find((s) => s.id === lineId);
            if (!line) {
              return { success: false, error: `Line ${lineId} not found` };
            }
            const shotCount = line.shots.length;
            // Mirror the backend transform (#24, models/project/reverse.rs):
            // reverse the order, normalise both readings to [0, 360), reciprocate
            // AND swap the azimuths (they are two FORWARD readings, so swapping
            // alone is a no-op), swap depths, swap and negate pitch, optionally
            // swap L/R. Ids stay attached to positions; everything else travels.
            const ids = line.shots.map((sh) => sh.id);
            const num = (v: unknown) => (typeof v === 'number' ? v : 0);
            // Every wrap here is `rem_euclid`, matching `reverse.rs::reciprocal`
            // and `models::shot::average_azimuth_of`. A bare `%` truncates toward
            // zero and returns the ANTIPODE once the operand goes below -360 -
            // exactly the bug #24 fixed in `average_azimuth_of`, and reachable
            // because validation only WARNS on an out-of-range azimuth.
            const mod360 = (a: number) => ((a % 360) + 360) % 360;
            const recip = (a: number) => mod360(a + 180);
            const reversed = [...line.shots].reverse().map((sh) => {
              const next: Record<string, unknown> = { ...sh };
              // Normalise BEFORE the degenerate test, like `reverse_shots`: that
              // branch swaps its operands verbatim, so an out-of-range reading
              // would otherwise be written straight back onto the record and stay
              // out of range for every later consumer.
              const azIn = mod360(num(sh.azimuth_in));
              const azOut = mod360(num(sh.azimuth_out));
              if (mod360(azOut - azIn) === 180) {
                // Readings exactly opposite: the circular mean is undefined and
                // reciprocating maps the pair to itself, so the backend swaps
                // them instead to turn the bearing around.
                next.azimuth_in = azOut;
                next.azimuth_out = azIn;
              } else {
                next.azimuth_in = recip(azOut);
                next.azimuth_out = recip(azIn);
              }
              next.depth_in = sh.depth_out;
              next.depth_out = sh.depth_in;
              const pitchIn = sh.pitch_in as number | null | undefined;
              const pitchOut = sh.pitch_out as number | null | undefined;
              next.pitch_in = pitchOut == null ? pitchOut : -pitchOut;
              next.pitch_out = pitchIn == null ? pitchIn : -pitchIn;
              if (swapLr) {
                next.left = sh.right;
                next.right = sh.left;
              }
              return next;
            });
            reversed.forEach((sh, i) => {
              sh.id = ids[i];
            });

            // The station graph derives every position from its piece's
            // anchor, so a reverse moves nothing: there is no line offset to
            // compensate (plan 4.4).
            line.shots = reversed;

            // Station i became station shotCount - i, so every external ref into
            // this line moves with it - otherwise a merge, closure or datum
            // silently ends up on the opposite physical end. The mock stores
            // refs positionally (the backend's anchor keys survive the reverse
            // on their own), so mirror the index here.
            const mirror = (ref: { line_id: number; station_index: number } | undefined) => {
              if (ref && ref.line_id === lineId) {
                ref.station_index = shotCount - ref.station_index;
              }
            };
            for (const m of (currentProject!.station_merges ?? []) as Array<{
              station_a: { line_id: number; station_index: number };
              station_b: { line_id: number; station_index: number };
            }>) {
              mirror(m.station_a);
              mirror(m.station_b);
            }
            for (const c of (currentProject!.loop_closures ?? []) as Array<{
              station_a: { line_id: number; station_index: number };
              station_b: { line_id: number; station_index: number };
            }>) {
              mirror(c.station_a);
              mirror(c.station_b);
            }
            for (const zd of (currentProject!.zero_datums ?? []) as Array<{
              station_ref: { line_id: number; station_index: number };
            }>) {
              mirror(zd.station_ref);
            }
            // Comments are keyed "lineId:stationIndex"; rebuild the line's
            // keys in one pass so a mirror can't collide with a key it just wrote.
            const movedComments: Array<[string, string]> = [];
            for (const key of Object.keys(mockStationComments)) {
              const [sid, stationIndex] = key.split(':');
              if (Number(sid) !== lineId) continue;
              const text = mockStationComments[key]!;
              delete mockStationComments[key];
              movedComments.push([`${lineId}:${shotCount - Number(stationIndex)}`, text]);
            }
            for (const [key, text] of movedComments) {
              mockStationComments[key] = text;
            }

            // #24: the frontend's own POSITIONAL refs (gas-plan pins, the loaded-plan
            // baseline, the distance-gradient origin) are mirrored off this field, not
            // inferred from geometry - a reverse keeps every station's world position, so
            // a position diff reports nothing. Omitting it here made the whole forward
            // aftermath a silent no-op under the mock while the specs asserted the mirror.
            // Matches the backend: `{line_id, shot_count}` with the count IN FORCE at
            // this step, and a shot-less line is DROPPED (nothing was renumbered, and
            // it is the divisor for the frontend's mirror).
            return {
              success: true,
              line_ids: [],
              line_id: lineId,
              ...(shotCount > 0
                ? { reversed_lines: [{ line_id: lineId, shot_count: shotCount }] }
                : {}),
            };
          }

          case 'edit_shot_credit': {
            console.log('[Mock IPC] edit_shot_credit called with:', args);
            // The backend's `CreditEdit::apply` per targeted shot: per role, set,
            // then remove, then add (by identity); `set_date` sets or clears.
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_EDIT_SHOT_CREDIT_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args ?? null);
            win.__MOCK_EDIT_SHOT_CREDIT_CALLS__ = calls;
            const targets = (args?.targets ?? null) as
              | { type: 'line'; line_id: number }
              | { type: 'shots'; shots: Array<[number, number]> }
              | null;
            const edit = (args?.edit ?? {}) as Record<string, unknown>;
            const lines = (currentProject?.lines ?? []) as Array<Record<string, unknown> & { id: number }>;
            const picked: Array<[Record<string, unknown>, Record<string, unknown>]> = [];
            if (targets?.type === 'line') {
              const line = lines.find((s) => s.id === targets.line_id);
              if (!line) return { success: false, error: `Line ${targets.line_id} not found` };
              for (const shot of (line.shots as Array<Record<string, unknown>>) ?? []) picked.push([line, shot]);
            } else if (targets?.type === 'shots') {
              for (const [sid, shid] of targets.shots) {
                const line = lines.find((s) => s.id === sid);
                const shot = ((line?.shots as Array<Record<string, unknown>> | undefined) ?? []).find((x) => x.id === shid);
                if (!line || !shot) return { success: false, error: `Shot ${shid} not found in line ${sid}` };
                picked.push([line, shot]);
              }
            } else {
              return { success: false, error: 'edit_shot_credit: missing targets' };
            }
            const editRole = (current: MockPerson[], role: 'surveyors' | 'explorers'): MockPerson[] => {
              const set = edit[`set_${role}`] as MockPerson[] | undefined;
              const remove = (edit[`remove_${role}`] as MockPerson[] | undefined) ?? [];
              const add = (edit[`add_${role}`] as MockPerson[] | undefined) ?? [];
              let list = set ? mockDedupe(set) : [...current];
              const removed = new Set(remove.map(mockPersonKey));
              list = list.filter((p) => !removed.has(mockPersonKey(p)));
              return mockDedupe([...list, ...add]);
            };
            const touched: number[] = [];
            const step: MockCreditStep = [];
            for (const [line, shot] of picked) {
              const stored = shot.credit === undefined ? undefined : structuredClone(shot.credit);
              const before = mockShotCredit(line, shot);
              const after: MockCredit = {
                surveyors: editRole(before.surveyors, 'surveyors'),
                explorers: editRole(before.explorers, 'explorers'),
                date: 'set_date' in edit ? ((edit.set_date as string | null) ?? null) : before.date,
              };
              mockStoreCredit(shot, after);
              step.push({ shot, before: stored, after: structuredClone(shot.credit) });
              const sid = line.id as number;
              if (!touched.includes(sid)) touched.push(sid);
            }
            if (mockCreditBatchStep) mockCreditBatchStep.push(...step);
            else if (step.length > 0) {
              mockCreditUndo.push(step);
              mockCreditRedo.length = 0;
            }
            return { success: true, line_ids: touched };
          }

          case 'create_shot': {
            console.log('[Mock IPC] create_shot called with:', args);
            // Record calls for assertions (anchor args), mirroring execute_batch.
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_CREATE_SHOT_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args ?? null);
            win.__MOCK_CREATE_SHOT_CALLS__ = calls;
            // Mutate currentProject so the committed shot survives the store's
            // refresh: insert after/before the anchor shot (append by default)
            // with a line-monotonic id.
            // Note: Tauri invoke passes camelCase from JS side
            const lineId = (args?.lineId ?? args?.line_id) as number;
            const line = (currentProject?.lines as Array<{
              id: number;
              shots: Array<{ id: number } & Record<string, unknown>>;
            }> | undefined)?.find((s) => s.id === lineId);
            if (!line) {
              return { success: false, error: `Line ${lineId} not found` };
            }
            if (win.__E2E_MOCK_UNDO_EDITS__) {
              structuralUndo.push(structuredClone({ project: currentProject, joins: colocatedJoins, comments: mockStationComments }));
            }
            const shotData = (args?.shot ?? {}) as Record<string, unknown>;
            const afterShotId = (args?.afterShotId ?? args?.after_shot_id ?? null) as number | null;
            const beforeShotId = (args?.beforeShotId ?? args?.before_shot_id ?? null) as number | null;
            const nextId =
              line.shots.reduce(
                (max, s) => Math.max(max, s.id),
                mockShotId(line.id as number, 0) - 1,
              ) + 1;
            const newShot = {
              id: nextId,
              azimuth_in: (shotData.azimuth_in as number) ?? 0,
              azimuth_out: (shotData.azimuth_out as number) ?? 0,
              length: (shotData.length as number) ?? 0,
              depth_in: (shotData.depth_in as number) ?? 0,
              depth_out: (shotData.depth_out as number) ?? 0,
              pitch_in: (shotData.pitch_in as number | null | undefined) ?? null,
              pitch_out: (shotData.pitch_out as number | null | undefined) ?? null,
              left: (shotData.left as number | null | undefined) ?? null,
              right: (shotData.right as number | null | undefined) ?? null,
              up: (shotData.up as number | null | undefined) ?? null,
              down: (shotData.down as number | null | undefined) ?? null,
              comment: (shotData.comment as string | null | undefined) ?? null,
              kind: (shotData.kind as string | undefined) ?? 'Normal',
              marker_index: (shotData.marker_index as number | null | undefined) ?? null,
              temperature: (shotData.temperature as number | null | undefined) ?? null,
            };
            let insertAt = line.shots.length;
            if (afterShotId !== null) {
              const i = line.shots.findIndex((s) => s.id === afterShotId);
              if (i >= 0) insertAt = i + 1;
            } else if (beforeShotId !== null) {
              const i = line.shots.findIndex((s) => s.id === beforeShotId);
              if (i >= 0) insertAt = i;
            }
            // A new shot with no credit of its own takes its neighbour's - the
            // one before it, or the next when inserting at the start - as the
            // backend's `create_shot` does.
            if (shotData.credit !== undefined) {
              (newShot as Record<string, unknown>).credit = shotData.credit;
            } else {
              const neighbour = insertAt > 0 ? line.shots[insertAt - 1] : line.shots[0];
              if (neighbour?.credit !== undefined) {
                (newShot as Record<string, unknown>).credit = structuredClone(neighbour.credit);
              }
            }
            line.shots.splice(insertAt, 0, newShot);
            return { success: true, line_ids: [], shot_id: nextId };
          }

          case 'split_shot_at_distance': {
            console.log('[Mock IPC] split_shot_at_distance called with:', args);
            // Record calls for assertions (exact args), mirroring create_shot.
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_SPLIT_SHOT_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args ?? null);
            win.__MOCK_SPLIT_SHOT_CALLS__ = calls;

            const lineId = (args?.lineId ?? args?.line_id) as number;
            const shotId = (args?.shotId ?? args?.shot_id) as number;
            const distance = args?.distance as number;
            const line = (currentProject?.lines as Array<{
              id: number;
              shots: Array<{ id: number } & Record<string, unknown>>;
            }> | undefined)?.find((s) => s.id === lineId);
            if (!line) {
              return { success: false, error: `Line ${lineId} not found` };
            }
            const idx = line.shots.findIndex((s) => s.id === shotId);
            if (idx < 0) {
              return { success: false, error: `Shot ${shotId} not found in line ${lineId}` };
            }
            const target = line.shots[idx] as Record<string, unknown>;
            const length = (target.length as number) ?? 0;
            // Mirror the backend floor: both children must be at least
            // MIN_SPLIT_CHILD_LENGTH_M (src/utils/shotSplit.ts + models/project.rs),
            // so the mock cannot accept a distance the real command would reject.
            const MIN_SPLIT_CHILD_LENGTH_M = 0.01;
            if (
              !Number.isFinite(distance) ||
              distance < MIN_SPLIT_CHILD_LENGTH_M ||
              length - distance < MIN_SPLIT_CHILD_LENGTH_M
            ) {
              return {
                success: false,
                error: `Both sides of the split must be at least ${MIN_SPLIT_CHILD_LENGTH_M.toFixed(
                  2,
                )}m (shot length ${length.toFixed(2)}m)`,
              };
            }
            // Mirrors the backend's collinear split: shared azimuth/pitch/LRUD,
            // depth linearly interpolated at the split point. The tail is
            // mutated in place (keeps its id); the head is a fresh shot
            // inserted before it, matching split_shot_at_distance's semantics
            // closely enough for UI assertions.
            const depthIn = (target.depth_in as number) ?? 0;
            const depthOut = (target.depth_out as number) ?? 0;
            const midDepth = depthIn + (distance / length) * (depthOut - depthIn);
            const nextId =
              line.shots.reduce(
                (max, s) => Math.max(max, s.id),
                mockShotId(line.id as number, 0) - 1,
              ) + 1;
            const headShot = {
              ...target,
              id: nextId,
              length: distance,
              depth_out: midDepth,
              comment: null,
              marker_index: null,
            };
            target.length = length - distance;
            target.depth_in = midDepth;
            line.shots.splice(idx, 0, headShot);
            return { success: true, line_ids: [], shot_id: nextId };
          }

          case 'merge_projects':
            console.log('[Mock IPC] merge_projects called with:', args);
            return { success: true, line_ids: [] };

          case 'add_project_file': {
            console.log('[Mock IPC] add_project_file called with:', args);
            const win = window as unknown as Record<string, unknown>;
            const existing = win.__MOCK_ADD_PROJECT_FILE_CALLS__ as unknown[] | undefined;
            const calls = Array.isArray(existing) ? existing : [];
            calls.push(args ?? null);
            win.__MOCK_ADD_PROJECT_FILE_CALLS__ = calls;
            if (!currentProject) {
              return { success: false, warnings: [], error: 'No project is open to add the file to', line_ids: [] };
            }
            const addedPath = (args?.path as string | undefined) ?? '';
            const addedFileName = addedPath.split('/').pop() ?? addedPath;
            // Mirrors `execute`'s guard_mutation, as set_surface_elevation does:
            // `projectIsRemote` is the mock's read-only proxy.
            if (projectIsRemote) {
              return {
                success: false,
                warnings: [],
                error: `EDIT_DISABLED: Add '${addedFileName}' to project is disabled: this SpeleoDB project is open read-only. Acquire the lock to edit.`,
                line_ids: [],
              };
            }
            lineCounter++;
            const addedLine = {
              id: lineCounter,
              name: `Added ${lineCounter}`,
              surveyor: 'Test Surveyor',
              date: new Date().toISOString().split('T')[0],
              color: '#3b82f6',
              direction: 'in',
              shots: [
                {
                  id: mockShotId(lineCounter, 0),
                  azimuth_in: 0,
                  azimuth_out: 0,
                  length: 5,
                  depth_in: 0,
                  depth_out: 0,
                  pitch_in: null,
                  pitch_out: null,
                  left: null,
                  right: null,
                  up: null,
                  down: null,
                  comment: null,
                  kind: 'Normal',
                  marker_index: null,
                  temperature: null,
                },
              ],
            };
            currentProject.lines.push(addedLine);
            return {
              success: true,
              warnings: [],
              error: null,
              line_ids: [addedLine.id],
              // Shape of `add_receipt` (crates/core/src/core/state/project_add.rs).
              import_receipt: {
                source_format: 'Stalagmight',
                file_name: addedFileName,
                lines_found: 1,
                lines_imported: 1,
                shot_count: 1,
                closures_requested: 0,
                closures_created: 0,
                unit_conversion: null,
                warnings: [],
                info: [],
                zero_datum_created: null,
              },
            };
          }

          case 'set_shot_kind': {
            console.log('[Mock IPC] set_shot_kind called with:', args);
            const lineId = (args?.lineId ?? args?.line_id) as number;
            const shotId = (args?.shotId ?? args?.shot_id) as number;
            const kind = (args?.kind ?? 'Normal') as string;
            if (currentProject && lineId && shotId !== undefined) {
              const line = (
                currentProject.lines as Array<{ id: number; shots: Array<{ id: number }> }>
              ).find((s) => s.id === lineId);
              if (line) {
                const shot = line.shots.find((s) => s.id === shotId);
                if (shot) {
                  (shot as { kind?: string }).kind = kind;
                }
              }
            }
            return { success: true, line_ids: [] };
          }

          // Raw data (data table fullscreen): the saved version 2 `.stalx` file's
          // members, one table per member and one row per record, as
          // `AppState::list_raw_table_names` / `read_raw_table` serve them
          // (`core/state/raw_data.rs`). The mock serves the members a small saved
          // project has, from its own state.
          case 'get_raw_table_names': {
            console.log('[Mock IPC] get_raw_table_names called');
            if (!currentProject) {
              throw new Error('No project file yet; save the project to browse raw data');
            }
            // File order: the header, then the members as written.
            return ['file', 'summary', 'project', 'settings', 'counters', 'stations', 'lines', 'shots', 'history'];
          }

          case 'get_raw_table': {
            console.log('[Mock IPC] get_raw_table called with:', args);
            if (!currentProject) {
              throw new Error('No project file yet; save the project to browse raw data');
            }
            const project = currentProject;
            const table = (args?.table as string) ?? '';
            const limit = Math.min((args?.limit as number) ?? 1000, 10_000);
            const offset = (args?.offset as number) ?? 0;
            // Values are stringified "server-side" like `raw_data.rs`'s `cell`:
            // strings raw, numbers in their shortest form, null as "NULL",
            // objects and arrays as compact JSON.
            const str = (value: unknown): string =>
              value === null || value === undefined
                ? 'NULL'
                : typeof value === 'object'
                  ? JSON.stringify(value)
                  : String(value);
            const rawLines = project.lines as Array<{
              id: number;
              name?: string | null;
              surveyor?: string | null;
              date?: string | null;
              color?: string | null;
              direction?: string;
              shots?: Array<{ id: number } & Record<string, unknown>>;
            }>;
            const shotCount = rawLines.reduce((n, line) => n + (line.shots?.length ?? 0), 0);
            let columns: string[];
            let allRows: string[][];
            switch (table) {
              case 'file':
                columns = ['format', 'version', 'solver', 'requires', 'conventions', 'generator'];
                allRows = [[
                  'stalx',
                  '2',
                  '1',
                  '[]',
                  '{"length":"m","angles":"deg","azimuth":"cw-from-north","inclination":"+down","depth":"+down","local":"enu-m","gps":"wgs84-deg","temperature":"degC"}',
                  'Stalagmight 0.6.0',
                ]];
                break;
              case 'summary':
                columns = ['name', 'lines', 'stations', 'shots'];
                allRows = [[project.name, String(rawLines.length), String(shotCount + rawLines.length), String(shotCount)]];
                break;
              case 'project':
                columns = ['name', 'location', 'created', 'modified'];
                allRows = [[project.name, str(project.location), project.created_at, project.modified_at]];
                break;
              case 'settings':
                columns = ['validation'];
                allRows = [['{"warn_shot_length_min":0.3,"warn_shot_length_max":50.0}']];
                break;
              case 'counters':
                columns = ['station', 'closure', 'section'];
                allRows = [[String(shotCount + rawLines.length), '1', '0']];
                break;
              case 'stations':
                columns = ['id', 'name'];
                allRows = rawLines.flatMap((line) =>
                  Array.from({ length: (line.shots?.length ?? 0) + 1 }, (_, index) => [
                    String(mockStationId(line.id, index)),
                    mockStationName(line.id, index),
                  ])
                );
                break;
              case 'lines':
                columns = ['id', 'name', 'color', 'direction', 'quality', 'start', 'shots'];
                allRows = rawLines.map((line) => [
                  String(line.id),
                  str(line.name),
                  str(line.color),
                  line.direction ?? 'in',
                  '1',
                  String(mockStationId(line.id, 0)),
                  String(line.shots?.length ?? 0),
                ]);
                break;
              case 'shots':
                columns = [
                  'line', 'index', 'uuid', 'to', 'length', 'azimuth_in', 'azimuth_out', 'depth_in',
                  'depth_out', 'left', 'right', 'up', 'down', 'kind', 'comment',
                ];
                allRows = rawLines.flatMap((line) =>
                  (line.shots ?? []).map((shot, index) => [
                    String(line.id),
                    String(index),
                    `mock-shot-${line.id}-${shot.id}`,
                    String(mockStationId(line.id, index + 1)),
                    str(shot.length),
                    str(shot.azimuth_in),
                    str(shot.azimuth_out),
                    str(shot.depth_in),
                    str(shot.depth_out),
                    shot.left === undefined ? '' : str(shot.left),
                    shot.right === undefined ? '' : str(shot.right),
                    shot.up === undefined ? '' : str(shot.up),
                    shot.down === undefined ? '' : str(shot.down),
                    shot.kind === 'Jump' ? 'jump' : shot.kind === 'Reference' ? 'reference' : '',
                    shot.comment === undefined || shot.comment === null ? '' : str(shot.comment),
                  ])
                );
                break;
              case 'history':
                // One row per entry: the list it is in, its position, then the
                // entry's own keys (objects as compact JSON).
                columns = ['list', 'position', 'v', 't', 'k', 'label', 'ops'];
                allRows = [['undo', '0', '1', project.modified_at, 'update_shot', 'Edit shot 0 → 1', '{"lines":[]}']];
                break;
              default:
                throw new Error(`No such table: ${table}`);
            }
            return {
              columns,
              rows: allRows.slice(offset, offset + limit),
              total_rows: allRows.length,
            };
          }

          // Cache commands
          case 'get_cache_stats':
            console.log('[Mock IPC] get_cache_stats called');
            return mockCacheStats;

          case 'clear_tile_cache': {
            // Normalize provider: could be string, null, or undefined from frontend
            const provider = typeof args?.provider === 'string' ? args.provider : undefined;
            console.log('[Mock IPC] clear_tile_cache called, provider:', provider);
            if (provider) {
              // Clear specific provider
              delete mockCacheStats.providers[provider];
              // Recalculate totals
              let totalTiles = 0n;
              let totalBytes = 0n;
              for (const p of Object.values(mockCacheStats.providers)) {
                totalTiles += p.tiles;
                totalBytes += p.bytes;
              }
              mockCacheStats.total_tiles = totalTiles;
              mockCacheStats.total_bytes = totalBytes;
            } else {
              // Clear all
              mockCacheStats = { total_tiles: 0n, total_bytes: 0n, providers: {} };
            }
            return null; // Tauri serializes () as null
          }

          case 'get_network_status':
            console.log('[Mock IPC] get_network_status called');
            return mockNetworkStatus;

          case 'get_tile_providers': {
            // Return TileProviderInfo[] matching the Rust struct shape: the
            // built-in Esri (the default), Mapbox and TomTom (without a key,
            // as in a build that has none), then the saved config's own providers.
            console.log('[Mock IPC] get_tile_providers called');
            const customProviders =
              ((savedConfig?.map as Record<string, unknown> | undefined)?.custom_providers as
                | Array<Record<string, unknown>>
                | undefined) ?? [];
            return [
              {
                name: 'esri',
                display_label: 'Esri World Imagery',
                attribution: MOCK_ESRI_CREDIT,
                attribution_links: [],
                attribution_logo: null,
                attribution_notice: 'Powered by Esri',
                attribution_url: 'https://www.esri.com',
                tile_size: 256,
                min_zoom: 0,
                max_zoom: 19,
                content_type_hint: 'image/jpeg',
                custom: false,
                available: true,
                problem: null,
                service: 'esri',
                cache_enabled: true,
                cache_header_bound: true,
                cache_limit_days: 365,
              },
              {
                name: 'mapbox',
                display_label: 'Mapbox Satellite',
                attribution: MOCK_MAPBOX_LINKS.map((l) => l.label).join(' '),
                attribution_links: MOCK_MAPBOX_LINKS,
                attribution_logo: 'mapbox',
                attribution_notice: null,
                attribution_url: null,
                tile_size: 512,
                min_zoom: 0,
                max_zoom: 22,
                content_type_hint: 'image/jpeg',
                custom: false,
                available: true,
                problem: null,
                service: 'mapbox',
                cache_enabled: true,
                cache_header_bound: false,
                cache_limit_days: 30,
              },
              {
                name: 'tomtom',
                display_label: 'TomTom Satellite',
                attribution: '© TomTom, © OpenStreetMap, Satellite imagery © Vantor',
                attribution_links: [],
                attribution_logo: null,
                attribution_notice: null,
                attribution_url: 'https://www.tomtom.com/',
                tile_size: 256,
                min_zoom: 0,
                max_zoom: 19,
                content_type_hint: 'image/jpeg',
                custom: false,
                available: false,
                problem: 'no_token',
                service: 'tomtom',
                cache_enabled: true,
                cache_header_bound: true,
                cache_limit_days: 365,
              },
              ...customProviders.map((p) => ({
                name: p.id,
                display_label: p.name,
                attribution: p.attribution,
                attribution_links: [],
                attribution_logo: null,
                attribution_notice: p.attribution_notice ?? null,
                attribution_url: p.attribution_url ?? null,
                tile_size: p.tile_size,
                min_zoom: p.min_zoom,
                max_zoom: p.max_zoom,
                content_type_hint: 'image/png',
                custom: true,
                available: true,
                problem: null,
                service: p.preset ?? null,
                cache_enabled: p.cache_enabled ?? true,
                cache_header_bound: MOCK_IMAGERY_PRESETS.find((m) => m.id === p.preset)?.cache_header_bound ?? false,
                cache_limit_days: MOCK_IMAGERY_PRESETS.find((m) => m.id === p.preset)?.cache_limit_days ?? 365,
              })),
            ];
          }

          case 'get_imagery_presets':
            console.log('[Mock IPC] get_imagery_presets called');
            return MOCK_IMAGERY_PRESETS;

          case 'get_tile_attribution': {
            // Mirrors the offline path of the real command: specs run with no
            // network, so the backend would answer with its compiled-in credit
            // and live: false. Asserting on THAT is the point - the map must
            // still be attributed when the fetch cannot happen.
            console.log('[Mock IPC] get_tile_attribution called');
            const provider = (args?.provider as string) ?? 'esri';
            const custom = (
              ((savedConfig?.map as Record<string, unknown> | undefined)?.custom_providers as
                | Array<Record<string, unknown>>
                | undefined) ?? []
            ).find((p) => p.id === provider);
            if (custom) {
              return {
                provider,
                text: custom.attribution,
                notice: custom.attribution_notice ?? null,
                notice_url: custom.attribution_url ?? null,
                links: [],
                logo: null,
                live: false,
              };
            }
            if (provider === 'esri') {
              return {
                provider,
                text: MOCK_ESRI_CREDIT,
                notice: 'Powered by Esri',
                notice_url: 'https://www.esri.com',
                links: [],
                logo: null,
                live: false,
              };
            }
            return {
              provider,
              text: MOCK_MAPBOX_LINKS.map((l) => l.label).join(' '),
              notice: null,
              notice_url: null,
              links: MOCK_MAPBOX_LINKS,
              logo: 'mapbox',
              live: false,
            };
          }

          case 'test_tile_provider': {
            // A provider test as the backend answers it for a working service:
            // the tile at the given point, as image bytes.
            console.log('[Mock IPC] test_tile_provider called');
            return {
              ok: true,
              code: 'ok',
              status: 200,
              z: 15,
              x: 8940,
              y: 14077,
              image: MOCK_TEST_TILE_PNG,
              content_type: 'image/png',
            };
          }

          // Plugin: event system handlers for @tauri-apps/api/event
          case 'plugin:event|listen': {
            const event = args?.event as string;
            const handler = args?.handler as number;
            console.log('[Mock IPC] plugin:event|listen', event, 'handler:', handler);
            const listenerId = ++eventListenerId;
            eventListeners.set(listenerId, { handler, event });
            return listenerId;
          }

          case 'plugin:event|unlisten': {
            // Real Tauri API passes { event: eventName, eventId: listenerId }
            const eventId = args?.eventId as number;
            console.log('[Mock IPC] plugin:event|unlisten', 'eventId:', eventId);
            eventListeners.delete(eventId);
            return undefined;
          }

          case 'plugin:event|emit': {
            const event = args?.event as string;
            const payload = args?.payload;
            console.log('[Mock IPC] plugin:event|emit', event, payload);
            emitEvent(event, payload);
            return undefined;
          }

          case 'get_survey_geometry_for_file': {
            const filePath = args?.path as string;
            console.log('[Mock IPC] get_survey_geometry_for_file called for:', filePath);

            // Check if this path should simulate an error
            if (geometryErrorPaths.has(filePath)) {
              throw new Error(`Failed to load geometry for ${filePath}`);
            }

            // Check if this path should be delayed
            const delay = geometryDelayPaths.get(filePath);
            // Return a SurveyGeometry-conformant payload matching src/types/survey.ts
            const mockGeometry = {
              origin: [-82.46, 24.93] as [number, number],
              shots: [
                { from: [-82.46, 24.93] as [number, number], to: [-82.4599, 24.9301] as [number, number], kind: 'Normal', line_id: 1 },
                { from: [-82.4599, 24.9301] as [number, number], to: [-82.4598, 24.9302] as [number, number], kind: 'Normal', line_id: 1 },
              ],
            };

            if (delay && delay > 0) {
              return new Promise((resolve) => setTimeout(() => resolve(mockGeometry), delay));
            }

            return mockGeometry;
          }

          case 'take_pending_launch_files':
            // #424: no OS handed this browser-hosted app a file. Present so the
            // startup drain resolves to an empty list instead of falling through
            // to the `null` default, which `for (const p of null)` would throw on.
            return [];

          case 'take_unrecognised_shot_kinds':
            // #27: no unreadable kinds in the mocked fixtures. Present so the
            // post-load call resolves instead of throwing into the catch, which
            // would mask a real regression in that path.
            return [];

          // In-app updater (#579). The default is "nothing on offer", so the
          // launch check every spec triggers resolves quietly instead of
          // parking an update banner over whatever that spec is asserting on.
          // A spec that wants the banner overrides this case.
          case 'check_for_app_update':
            return { status: { kind: 'up_to_date' }, current_version: '0.5.0', installs_on_quit: true };

          // Installed, so no spec starts under the banner that says otherwise.
          case 'get_run_location':
            return 'installed';

          case 'ack_close_request':
            // The close listener's receipt; the backend's unanswered-quit exit
            // is covered in Rust.
            return null;
          case 'arm_forced_exit':
            // The explicit "Quit now" past a running SpeleoDB transfer: the
            // backend half (cut instead of wait) is covered in Rust.
            (window as unknown as { __forcedExitArmed?: number }).__forcedExitArmed =
              ((window as unknown as { __forcedExitArmed?: number }).__forcedExitArmed ?? 0) + 1;
            return null;
          case 'disarm_forced_exit':
            // A "Quit now" whose window destroy failed takes the arm back; the
            // backend half is covered in Rust.
            (window as unknown as { __forcedExitDisarmed?: number }).__forcedExitDisarmed =
              ((window as unknown as { __forcedExitDisarmed?: number }).__forcedExitDisarmed ?? 0) + 1;
            return null;
          case 'arm_app_update_restart':
          case 'unarm_app_update_restart':
            // The backend's one-shot install consent. Succeeds here so a spec
            // that seeds an available update can drive Restart through the real
            // exit guards; the refusal cases are covered in Rust.
            return null;

          case 'discard_app_update_download': {
            // #645: idempotent in the backend, and the mock parks nothing to
            // drop - so it only counts the call, for a spec to assert it.
            const win = window as unknown as Record<string, unknown>;
            win.__MOCK_DISCARD_UPDATE_CALLS__ = ((win.__MOCK_DISCARD_UPDATE_CALLS__ as number | undefined) ?? 0) + 1;
            return null;
          }

          case 'download_app_update':
          case 'install_app_update_and_restart':
            // Unreachable from the default state above (both refuse without a
            // checked update), and a real install would end the browser session.
            // Present so the contract holds and an accidental call is visible as
            // a failed assertion rather than an unhandled null.
            throw new Error(`${cmd} is not driven by the default mock state`);

          // Import from MNemo over USB (#725). One connected MNemo by default; a
          // spec swaps the port list or the pull reply via __MOCK_IPC_OVERRIDES__.
          // The pull answers a path the rest of the mock already treats as a
          // DMP, so Continue lands in the normal DMP import.
          case 'list_mnemo_ports':
            return [
              {
                name: '/dev/cu.usbmodem101',
                // What a real MNemo v2 reports: its board, no MNemo name.
                vid: 0x2341,
                pid: 0x005e,
                manufacturer: 'Arduino',
                product: 'Nano RP2040 Connect',
                likely_mnemo: true,
              },
            ];
          case 'pull_mnemo': {
            const win = window as unknown as Record<string, unknown>;
            const calls = (win.__MOCK_PULL_MNEMO_CALLS__ as unknown[] | undefined) ?? [];
            calls.push(args ?? null);
            win.__MOCK_PULL_MNEMO_CALLS__ = calls;
            return {
              path: '/mock/MNemo-2026-11-13_143005.dmp',
              file_name: 'MNemo-2026-11-13_143005.dmp',
              firmware: 'MNemo mock firmware',
              bytes: 4096,
              lines: 2,
              shots: 14,
              skipped_lines: 0,
              unread_trailing_bytes: 0,
              unreadable_reason: null,
            };
          }
          case 'cancel_mnemo_pull':
            return null;

          // Silent no-ops: commands that should succeed without side-effects
          case 'push_frontend_log':
            return null;

          // SpeleoDB (#203/#204/#205): deterministic logged-out / local defaults so
          // the settings tab + browser render without a live server. No e2e spec
          // drives the hand-off yet; these keep the mounts from erroring on null.
          case 'speleodb_session':
            return {
              logged_in: false,
              user_email: null,
              endpoint: null,
              };
          case 'speleodb_link_status': {
            // Full SpeleoLinkStatus shape (remote_state / access_denied / server_error
            // / project_id included) so a spec that flips is_remote:true still matches
            // the generated SpeleoLinkStatus DTO.
            const overrides = (window as unknown as Record<string, unknown>)
              .__speleoLinkStatusOverrides as Record<string, unknown> | undefined;
            return {
              is_remote: false,
              edit_enabled: true,
              has_unpushed_edits: false,
              permission: null,
              lock_holder: null,
              remote_state: 'unknown',
              access_denied: false,
              server_error: null,
              unwound: false,
              project_id:
                overrides?.is_remote === true
                  ? '00000000-0000-4000-8000-000000000001'
                  : null,
              ...overrides,
            };
          }
          case 'speleodb_list_projects':
            return [];
          // #270: local (un-pushed) state per project id, keyed by id. Nothing is
          // cached in a mocked run, so every list renders without a local-edit
          // accent; specs that need one override this per spec.
          case 'speleodb_local_project_states':
            return {};
          case 'speleodb_take_remote':
            // TakeRemoteResult: the reloaded .stalx path (#198), and
            // `editing_stopped` when SpeleoDB no longer records this account's
            // lock (specs that drive it model that themselves).
            return { local_path: '/mock/project.stalx' };
          case 'speleodb_logout':
          case 'speleodb_unlink':
          // Strip half of the managed-file prompt: deletes a foreign copy's
          // speleo_link row. No payload; specs assert the invocation itself.
          case 'speleodb_remove_link_at':
          case 'speleodb_release_lock':
          // [#258 review] The provenance-scoped unwind. No payload, and no argument:
          // it releases whatever THIS process recorded acquiring, or nothing.
          case 'speleodb_release_lock_acquired_here':
          case 'speleodb_release_current_lock':
            return null;
          case 'speleodb_project_access_at': {
            const win = window as unknown as Record<string, unknown>;
            const overrides = win.__speleoLinkStatusOverrides as Record<string, unknown> | undefined;
            if (overrides?.is_remote !== true) return null;
            const projectId =
              typeof overrides.project_id === 'string' && overrides.project_id.length > 0
                ? overrides.project_id
                : '00000000-0000-4000-8000-000000000001';
            const endpoint =
              typeof overrides.endpoint === 'string' && overrides.endpoint.length > 0
                ? overrides.endpoint
                : 'https://speleodb.example';
            const userEmail =
              typeof overrides.user_email === 'string' && overrides.user_email.length > 0
                ? overrides.user_email
                : null;
            const permission = (overrides.permission as Permission | null | undefined) ?? 'READ_AND_WRITE';
            const lockHolder = (overrides.lock_holder as string | null | undefined) ?? null;
            const localOnly = args?.localOnly === true;
            const verified = !localOnly && userEmail !== null && overrides.verification !== 'unavailable';
            const hasReleaseContext = userEmail !== null && overrides.release_context !== null;
            const access: SpeleoFileAccess = {
              project: {
                id: projectId,
                name: typeof overrides.project_name === 'string' ? overrides.project_name : 'Mock Remote Project',
                permission,
                lock_holder: lockHolder,
                type_tag: 'project',
                latest_commit_sha: null,
              },
              endpoint,
              verification: verified ? 'verified' : 'unavailable',
              release_context: hasReleaseContext
                ? {
                    project_modified_at: currentProject?.modified_at ?? new Date().toISOString(),
                    project_edits: '0',
                    session_generation: '1',
                    project_id: projectId,
                    endpoint,
                    user_email: userEmail,
                  }
                : null,
            };
            return access;
          }
          // [#303] Discard the local copy: SpeleoDB's version is open, and the lock
          // was kept or handed back as asked.
          case 'speleodb_discard_changes':
            return { kind: 'discarded', local_path: '/mock/project.stalx',
              lock: { kind: args?.keepLock === false ? 'released' : 'editing' } };
          // Cached SpeleoDB copies on the home screen. Nothing is cached in a mocked
          // run; specs that need copies (owner-classified) override the listing.
          case 'speleodb_cached_projects':
            return [];
          // The cache copy a conversion to an unmanaged file leaves behind: removed.
          case 'speleodb_remove_detached_copy':
            return true;
          case 'speleodb_remove_cached_copy':
            return { success: true, warnings: [], error: null, line_ids: [] };
          case 'speleodb_purge_cached_copies':
            return { removed: 0, kept_unpushed: [], kept_open: [], failed: [], locks_released: [], locks_unchecked: [] };
          case 'speleodb_project_collaborators': {
            // The linked project's collaborators as survey-credit suggestions;
            // specs override via __MOCK_SPELEODB_COLLABORATORS__.
            const override = (window as unknown as Record<string, unknown>).__MOCK_SPELEODB_COLLABORATORS__;
            if (Array.isArray(override)) return override;
            return [
              { name: 'Mock Collaborator', email: 'collaborator@example.org', level: 'READ_AND_WRITE' },
              { name: null, email: 'test@example.com', level: 'ADMIN' },
            ];
          }
          case 'speleodb_publish':
            // #207 publish result: the reloaded (now-remote) local .stalx path.
            return {
              project_id: 'mock-project-id',
              endpoint: 'https://speleodb.example',
              local_path: '/mock/project.stalx',
            };
          case 'speleodb_check_login':
          case 'speleodb_login':
            return {
              user_email: 'test@example.com',
              endpoint: 'https://speleodb.example',
            };

          default:
            console.warn(`[Mock IPC] Unhandled command: ${cmd}`);
            return null;
        }
      };
    })();

    // Mock the Tauri internals (Tauri 2.x API)
    const tauriInternals = {
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        return mockHandler(cmd, args);
      },
      transformCallback: (callback: () => void, once?: boolean) => {
        const id = Math.random().toString(36).substring(7);
        (window as unknown as Record<string, unknown>)[`_${id}`] = callback;
        return id;
      },
      convertFileSrc: (filePath: string, protocol?: string) => {
        return `asset://localhost/${filePath}`;
      },
      // sep()/delimiter() in @tauri-apps/api/path read these synchronously.
      plugins: {
        path: { sep: '/', delimiter: ':' },
      },
      metadata: {
        currentWindow: { label: 'main' },
        currentWebview: { label: 'main' },
      },
    };

    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = tauriInternals;

    // Mock window.__TAURI__ for older API usage
    (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
      invoke: tauriInternals.invoke,
      convertFileSrc: tauriInternals.convertFileSrc,
      transformCallback: tauriInternals.transformCallback,
    };

    // Mock window API for getCurrentWindow
    (window as unknown as { __TAURI_INTERNALS__: typeof tauriInternals & { windows?: unknown } }).__TAURI_INTERNALS__.metadata = {
      currentWindow: {
        label: 'main',
      },
      currentWebview: {
        label: 'main',
      },
    };

    // Mock Tauri dialog plugin for dynamic import
    // This is needed because @tauri-apps/plugin-dialog uses its own invoke mechanism
    const mockDialogModule = {
      open: async (_options?: unknown) => {
        console.log('[Mock Dialog] open called');
        return '/mock/test-survey.dmp';
      },
      save: async (_options?: unknown) => {
        console.log('[Mock Dialog] save called');
        return '/mock/saved-project.stalx';
      },
      message: async (_message: string, _options?: unknown) => {
        console.log('[Mock Dialog] message called');
        return undefined;
      },
      ask: async (_message: string, _options?: unknown) => {
        console.log('[Mock Dialog] ask called');
        return true;
      },
      confirm: async (_message: string, _options?: unknown) => {
        console.log('[Mock Dialog] confirm called');
        return true;
      },
    };

    // Store the mock module for potential interception
    (window as unknown as Record<string, unknown>).__TAURI_DIALOG_MOCK__ = mockDialogModule;

    // Mock __TAURI_EVENT_PLUGIN_INTERNALS__ for @tauri-apps/api/event cleanup
    // The real Tauri event API calls unregisterListener on unlisten
    interface TauriEventPluginInternals {
      unregisterListener: (eventId: number) => void;
    }
    const tauriEventPluginInternals: TauriEventPluginInternals = {
      unregisterListener: (eventId: number) => {
        console.log('[Mock Event] unregisterListener:', eventId);
        eventListeners.delete(eventId);
      },
    };
    (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = tauriEventPluginInternals;

    // Mock event system for E2E tests (loading progress events, etc.)
    // This is wired to the plugin:event system so @tauri-apps/api/event.listen() works
    interface TauriEventMock {
      listen: (event: string, handler: (e: { payload: unknown }) => void) => Promise<() => void>;
      unlisten: (eventId: number) => void;
      emit: (event: string, payload: unknown) => void;
    }
    const tauriEventMock: TauriEventMock = {
      // Listen for events - returns an unlisten function
      listen: async (event: string, handler: (e: { payload: unknown }) => void) => {
        const listenerId = ++eventListenerId;
        const callbackId = `mock_cb_${listenerId}`;
        (window as unknown as Record<string, unknown>)[`_${callbackId}`] = handler;
        eventListeners.set(listenerId, { handler: callbackId as unknown as number, event });
        console.log('[Mock Event] listen:', event, 'listenerId:', listenerId);
        return () => {
          eventListeners.delete(listenerId);
          delete (window as unknown as Record<string, unknown>)[`_${callbackId}`];
        };
      },
      // Unlisten by eventId
      unlisten: (eventId: number) => {
        console.log('[Mock Event] unlisten:', eventId);
        eventListeners.delete(eventId);
      },
      // Emit events through the same system that @tauri-apps/api/event.listen uses
      emit: (event: string, payload: unknown) => {
        console.log('[Mock Event] emitEvent:', event, payload);
        emitEvent(event, payload);
      },
    };
    (window as unknown as Record<string, unknown>).__tauriEventMock = tauriEventMock;

    console.log('[Mock IPC] Tauri mocks installed');
  });
}

export type { MockProject, MockLine, MockShot };
