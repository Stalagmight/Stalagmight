/**
 * The COVERAGE PLAN for `undo-persistence-fuzz`: a fixed sequence of mutations
 * chosen so that every reachable live `HistoryEntry` / `Changeset` wire shape
 * (`src-tauri/crates/models/src/survey/changeset/`) and every live command
 * category (`src-tauri/crates/core/src/core/undo/history_item.rs::command_kind`)
 * is present on the persisted stack when the run crosses the save/reload
 * boundary.
 *
 * ## Why a plan and not a random draw
 *
 * `undo-redo-fuzz` draws its mutations at random, which is right for finding
 * unexpected interactions but wrong for a scenario whose hypothesis is
 * "persisted history entries across every live Changeset shape survive save,
 * reload (with shot-id renumbering), full unwind, and full rewind". A random
 * stream reaches a given shape by luck and a short run may miss several, so the
 * coverage claim would be unfalsifiable. Here the ORDER and the SET are fixed;
 * only the targets and the values are drawn from `ctx.rng()`, so different
 * seeds still exercise different lines, stations, geometry, metadata, and text
 * while every run makes the same coverage promise. The scenario then inspects
 * BOTH the saved `.stalx` v2 `history` JSON on disk (`lib/persistedHistory.ts`)
 * AND the restored `get_undo_stack` / `get_redo_stack` items after reopen, and
 * ASSERTS the promised shapes and categories are really there.
 *
 * ## Live Changeset model (replaced retired `UndoData` variants)
 *
 * The station-graph backend (`src-tauri/crates/core/src/core/undo.rs`,
 * `src-tauri/crates/models/src/survey/changeset/entry.rs`) stores every undo
 * and redo step as one uniform `HistoryEntry` carrying:
 *
 *   - envelope: `v` (2 or 3), `t` (UTC RFC 3339), `k` (`command_kind`),
 *     `label`, `label_parts` (v3 prose pills), `refs`, and `preview` (recorded
 *     preview rows);
 *   - `ops: Changeset`: `project`, `stations`, `order`, `lines` (line images,
 *     field-level `meta` edits, and uuid-keyed `ShotSide` copy runs / literal
 *     rows), `datums`, `placements`, `closures`, `sections`, `file_hashes`,
 *     `line_hashes`, `counters`, and `credits`.
 *
 * `CATEGORY_BY_COMMAND_TYPE` below is pinned against
 * `src-tauri/crates/core/src/core/undo/history_item.rs::command_kind` by a unit
 * test (`e2e/agent/lib/persistedHistory.test.ts`), so adding a new undoable
 * command in Rust without categorizing it here fails CI immediately.
 */
import type { ScenarioContext } from './framework';
import type { TargetingDigest } from '../lib/fuzzOracleCore';
import type { HistoryShape } from '../lib/persistedHistory';

/**
 * `src-tauri/crates/models/src/id_stride.rs`. The loader renumbers every shot
 * to `line_id * FEATURE_ID_STRIDE + sequence_order`
 * (`Line::assign_session_shot_ids`), and the in-session allocator hands out ids
 * from the same space - which is why a stale persisted id would COLLIDE rather
 * than miss (a v2 history names shots by uuid and forgets session ids across
 * reload). Mirrored here so the scenario can prove, before it saves, that the
 * ids it is about to persist really have diverged from positional order.
 */
export const FEATURE_ID_STRIDE = 100_000;

/**
 * Semantic command categories covering every undoable `command_kind` arm in
 * `src-tauri/crates/core/src/core/undo/history_item.rs`.
 */
export type CommandCategory =
  | 'line_structure'
  | 'line_metadata'
  | 'shot_structure'
  | 'shot_edit'
  | 'station_topology'
  | 'station_metadata'
  | 'loop_closure'
  | 'zero_datum'
  | 'placement_move'
  | 'cave_section'
  | 'project_settings'
  | 'batch'
  | 'import_merge';

/**
 * `UndoHistoryItem.commandType` (and persisted `HistoryEntry.k`) -> live
 * `CommandCategory`. Every undoable arm of
 * `src-tauri/crates/core/src/core/undo/history_item.rs::command_kind` has a row
 * here (pinned by `e2e/agent/lib/persistedHistory.test.ts`).
 */
export const CATEGORY_BY_COMMAND_TYPE: Readonly<Record<string, CommandCategory>> = {
  create_line: 'line_structure',
  delete_line: 'line_structure',
  reverse_line: 'line_structure',
  update_line_metadata: 'line_metadata',
  create_shot: 'shot_structure',
  delete_shot: 'shot_structure',
  update_shot: 'shot_edit',
  set_shot_kind: 'shot_edit',
  edit_shot_credit: 'shot_edit',
  merge_stations: 'station_topology',
  unmerge_stations: 'station_topology',
  unmerge_station_pair: 'station_topology',
  create_loop_closure: 'loop_closure',
  remove_loop_closure: 'loop_closure',
  set_zero_datum: 'zero_datum',
  remove_zero_datum: 'zero_datum',
  set_station_comment: 'station_metadata',
  set_station_name: 'station_metadata',
  move_comment: 'station_metadata',
  move_line: 'placement_move',
  move_segment: 'placement_move',
  move_station: 'placement_move',
  batch: 'batch',
  untrack_import: 'import_merge',
  merge_projects: 'import_merge',
  add_project_file: 'import_merge',
  create_cave_section: 'cave_section',
  update_cave_section: 'cave_section',
  delete_cave_section: 'cave_section',
  move_lines_to_cave_section: 'cave_section',
  apply_cave_section_color: 'cave_section',
  update_project_settings: 'project_settings',
  set_surface_elevation: 'project_settings',
};

/** Safe own-property lookup on `CATEGORY_BY_COMMAND_TYPE` (rejects prototype keys). */
export function categoryOfCommandType(commandType: string): CommandCategory | undefined {
  return Object.hasOwn(CATEGORY_BY_COMMAND_TYPE, commandType)
    ? CATEGORY_BY_COMMAND_TYPE[commandType]
    : undefined;
}

/** One `projectStore` action plus its args, exactly as the bridge dispatches it. */
export interface CoverageAction {
  action: string;
  args: unknown[];
  /** Short label for the action history in a failure message. */
  label: string;
}

/**
 * `STALAGMIGHT_PERSIST_FUZZ_DELETE_IN_TARGET=1` moves the plan's mid-line
 * delete onto the TARGET line instead of the spare one.
 *
 * That single change was the repro for finding 13 (the stale-id WEDGE): a
 * line that has had a shot deleted has handed out more ids than it has shots,
 * so the newest persisted id ran PAST the renumbered range and an id-based undo
 * missed instead of colliding. Fixed in the changeset engine (shots are keyed
 * by uuid), and kept as an opt-in regression arrangement: with the delete on
 * the SPARE line the target's ids stay inside the renumbered range (a stale id
 * would COLLIDE), and with it on the target they run past it (a stale id would
 * MISS). Both are worth exercising; only one can be the default.
 *
 * Read at CALL time, never frozen into a const: it is part of a trace header,
 * so `pnpm agent:fuzz-shrink` restores it from inside its own `main()`.
 */
export function deleteInTarget(): boolean {
  return process.env.STALAGMIGHT_PERSIST_FUZZ_DELETE_IN_TARGET === '1';
}

/** State the plan carries between its steps. */
export interface CoverageMemo {
  /**
   * The fresh line most steps target. Disconnected initially, no zero datum,
   * not in a loop, so the plan's promises hold on ANY fixture rather than only
   * on one whose topology happens to cooperate.
   */
  createdLineId: number | null;
  /**
   * A second fresh line used as the victim of `deleteShotMid` (when
   * `!deleteInTarget()`) and `deleteLineSpare` without disturbing the target
   * line's id space.
   */
  spareLineId: number | null;
  /** The cave section created by `createCaveSection` so `updateCaveSection` can edit it. */
  caveSectionId: number | null;
  /** Closure ids present before the plan's `createLoopClosure` step. */
  closureIdsBefore: number[];
}

export function newCoverageMemo(): CoverageMemo {
  return {
    createdLineId: null,
    spareLineId: null,
    caveSectionId: null,
    closureIdsBefore: [],
  };
}

export interface CoverageStep {
  /** Stable name; used in metrics (`step:<name>`) and the action history. */
  name: string;
  /** The live command category this step exercises. */
  category: CommandCategory;
  /** The persisted `HistoryEntry` / `Changeset` wire shapes this step guarantees on disk. */
  shapes: readonly HistoryShape[];
  /**
   * True when NO fixture topology can refuse this step. A guaranteed step that
   * pushes no entry is a bug in the plan and fails the scenario; a
   * topology-dependent one is logged and counted instead.
   */
  guaranteed: boolean;
  /** Why the step is here, one line, shown in failure diagnostics. */
  purpose: string;
  /** Set when the step creates an entity the plan needs to keep hold of. */
  remembers?: 'target' | 'spare' | 'caveSection';
  build(ctx: ScenarioContext, digest: TargetingDigest, memo: CoverageMemo): CoverageAction | null;
}

// ---------------------------------------------------------------------------
// Value generators. Deliberately NOT shared with `undoRedoFuzzActions.ts`.
//
// That module's generators are boundary-biased on purpose, which is right for
// input-shaped fuzzing. Here every step MUST succeed so the coverage promise
// holds on every seed and fixture, so the ranges below are nominal and well
// inside every validator. Keeping them local also keeps `undo-redo-fuzz`'s
// draw stream and documented repro seeds untouched.
// ---------------------------------------------------------------------------

const COLORS = ['#3388FF', '#FF8833', '#33CC66', '#CC33AA', '#FFCC00', '#6666FF'] as const;
/**
 * Kinds that differ from `Normal`, which is what every shot this plan creates
 * starts as. Setting `Normal` would be a forward no-op with a no-op inverse,
 * and an undo landing on the WRONG shot would then be unobservable.
 */
const NON_DEFAULT_SHOT_KINDS = ['Jump', 'Reference'] as const;
const SURVEY_DIRECTIONS = ['in', 'out'] as const;

function rounded(ctx: ScenarioContext, min: number, max: number, decimals: number): number {
  return Number((min + ctx.rng() * (max - min)).toFixed(decimals));
}

/** A valid, unremarkable `ShotData` (every field present). */
export function nominalShot(ctx: ScenarioContext): Record<string, unknown> {
  const azimuth = rounded(ctx, 0, 359.9, 1);
  const depthIn = rounded(ctx, 0, 30, 2);
  return {
    azimuth_in: azimuth,
    azimuth_out: Number(((azimuth + rounded(ctx, -1.5, 1.5, 1) + 360) % 360).toFixed(1)),
    length: rounded(ctx, 1, 12, 2),
    depth_in: depthIn,
    depth_out: Number(Math.max(0, depthIn + rounded(ctx, -3, 3, 2)).toFixed(2)),
    pitch_in: null,
    pitch_out: null,
    left: rounded(ctx, 0.1, 4, 2),
    right: rounded(ctx, 0.1, 4, 2),
    up: rounded(ctx, 0.1, 4, 2),
    down: rounded(ctx, 0.1, 4, 2),
    comment: null,
    kind: 'Normal',
    marker_index: null,
    temperature: null,
  };
}

/** A valid `LineData` with 3 shots (enough for a mid-line insert AND a delete). */
function nominalLine(ctx: ScenarioContext): Record<string, unknown> {
  return {
    name: `persist-${ctx.randInt(1000, 9999)}`,
    surveyor: `persist-surveyor-${ctx.randInt(1, 9)}`,
    date: `20${ctx.randInt(10, 26)}-0${ctx.randInt(1, 9)}-1${ctx.randInt(0, 9)}`,
    color: ctx.pick(COLORS),
    direction: ctx.pick(SURVEY_DIRECTIONS),
    quality: ctx.randInt(1, 5),
    shots: [nominalShot(ctx), nominalShot(ctx), nominalShot(ctx)],
  };
}

function nominalOffset(ctx: ScenarioContext): Record<string, number> {
  return {
    x: rounded(ctx, -3, 3, 3),
    y: rounded(ctx, -3, 3, 3),
    z: rounded(ctx, -1.5, 1.5, 3),
  };
}

/** Lines by ascending id, so a pick never depends on `Vec` order. */
function sortedLines(digest: TargetingDigest): [number, number[]][] {
  return [...digest.s].sort((a, b) => a[0] - b[0]);
}

function shotsOf(digest: TargetingDigest, lineId: number): number[] {
  const found = digest.s.find((entry) => entry[0] === lineId);
  return found ? [...found[1]] : [];
}

/**
 * A shot whose id will address a DIFFERENT shot after the reload, together with
 * the position it will then land on.
 *
 * The digest lists a line's shot ids in payload (i.e. positional) order, and
 * the loader renumbers position `i` to `lineId * FEATURE_ID_STRIDE + i`. So a
 * persisted id `ids[i]` addresses position `ids[i] - lineId * STRIDE` after
 * the reload, and it is a COLLISION exactly when that number is a different,
 * but still valid, position.
 */
function pickCollidingShot(
  ctx: ScenarioContext,
  digest: TargetingDigest,
  lineId: number,
): { shotId: number; position: number; lands: number } | null {
  const ids = shotsOf(digest, lineId);
  const colliding = ids
    .map((id, position) => ({ shotId: id, position, lands: id - lineId * FEATURE_ID_STRIDE }))
    .filter((entry) => entry.lands !== entry.position && entry.lands >= 0 && entry.lands < ids.length);
  if (colliding.length === 0) return null;
  return colliding[ctx.randInt(0, colliding.length - 1)] ?? null;
}

/** Station refs inside one line, ascending by index. */
function stationsOf(digest: TargetingDigest, lineId: number): number[] {
  return digest.st
    .filter((ref) => ref[0] === lineId)
    .map((ref) => ref[1])
    .sort((a, b) => a - b);
}

function toRef(lineId: number, stationIndex: number): Record<string, number> {
  return { line_id: lineId, station_index: stationIndex };
}

/** The created line, or null when `createLine` did not land. */
function target(memo: CoverageMemo): number | null {
  return memo.createdLineId;
}

// ---------------------------------------------------------------------------
// The coverage plan.
//
// Every live `Changeset` section and `HistoryEntry` envelope shape is placed
// deliberately:
//
//   1-4   fresh target + spare lines, mid-line shot delete, and full line
//         delete (`ops.order`, `ops.lines.create/delete`, `ops.stations.add/del`,
//         `ops.shots.rows`, `ops.shots.copy-forward`, `ops.counters`, `ops.credits`).
//   5-12  geometry & graph steps: `moveStation` (`ops.shots.copy-edits`),
//         `reverseLine` (`ops.shots.copy-reversed`),
//         `executeBatch` (`batch`, `entry:recorded-preview`), `moveLine`
//         (`ops.placements`), `mergeStations` (`ops.stations.archived`),
//         `createLoopClosure` / `removeLoopClosure` (`ops.closures`),
//         `zeroDatum` (`ops.datums`).
//   13-14 cave sections: `createCaveSection` (`ops.sections`, `ops.lines.meta.sec`,
//         `entry:refs`) and `updateCaveSection`.
//   15-21 metadata & settings: `updateLineClear` / `updateLine` (`ops.lines.meta`
//         in both null <-> value directions), `editShotCredit` (`ops.credits`,
//         `ops.shots.copy-edits`), `setStationName` (`ops.stations.name`),
//         `updateStationComment` (`ops.stations.comment`), `updateProjectSettings`
//         (`ops.project.name`, `ops.project.settings`), `setSurfaceElevation`
//         (`ops.project.settings`).
//   22-26 shot-level entries contiguous at the top (`createShotBefore`,
//         `createShotAfter`, `updateShot`, `setShotKind`, `updateShotTop`):
//         5 entries deep against `MAX_PRE_SAVE_UNDOS = 4`, so wherever the
//         pre-save undos leave the cursor, the reload lands INSIDE the
//         diverged-id shot block and both undo and redo cross renumbered shot
//         ids.
// ---------------------------------------------------------------------------

export const COVERAGE_STEPS: readonly CoverageStep[] = [
  {
    name: 'createLine',
    category: 'line_structure',
    shapes: [
      'entry:v3-label-parts',
      'entry:refs',
      'ops:order',
      'ops:lines.create',
      'ops:shots.rows',
      'ops:stations.add',
      'ops:counters',
      'ops:credits',
    ],
    guaranteed: true,
    purpose: 'create_line: LineImage creation, literal Rows, station add, order, counters, credits',
    remembers: 'target',
    build(ctx) {
      const data = nominalLine(ctx);
      return { action: 'createLine', args: [data], label: 'createLine(target,shots=3)' };
    },
  },
  {
    name: 'createLineSpare',
    category: 'line_structure',
    shapes: ['ops:order', 'ops:lines.create', 'ops:shots.rows', 'ops:stations.add'],
    guaranteed: true,
    purpose:
      'a second fresh line used as the victim for deleteShotMid (default) and deleteLineSpare ' +
      'without disturbing the target lines id space',
    remembers: 'spare',
    build(ctx) {
      const data = nominalLine(ctx);
      return { action: 'createLine', args: [data], label: 'createLine(spare,shots=3)' };
    },
  },
  {
    name: 'deleteShotMid',
    category: 'shot_structure',
    shapes: ['ops:shots.rows', 'ops:shots.copy-forward', 'ops:stations.del'],
    guaranteed: true,
    purpose:
      'delete_shot mid-line: literal deleted Rows on before + Forward CopyRun on after + station del; ' +
      'STALAGMIGHT_PERSIST_FUZZ_DELETE_IN_TARGET=1 moves it onto the target line',
    build(ctx, digest, memo) {
      const lineId = deleteInTarget() ? target(memo) : memo.spareLineId;
      if (lineId === null) return null;
      const shotIds = shotsOf(digest, lineId);
      if (shotIds.length < 3) return null;
      const shotId = shotIds[1 + ctx.randInt(0, shotIds.length - 3)];
      if (shotId === undefined) return null;
      return {
        action: 'deleteShot',
        args: [lineId, shotId],
        label: `deleteShot(s=${lineId},shot=${shotId})`,
      };
    },
  },
  {
    name: 'deleteLineSpare',
    category: 'line_structure',
    shapes: ['ops:order', 'ops:lines.delete', 'ops:shots.rows', 'ops:stations.del'],
    guaranteed: true,
    purpose: 'delete_line on spare line: whole before LineImage deletion + order removal + station del',
    build(_ctx, _digest, memo) {
      const lineId = memo.spareLineId;
      if (lineId === null) return null;
      return {
        action: 'deleteLine',
        args: [lineId],
        label: `deleteLine(spare=${lineId})`,
      };
    },
  },
  {
    name: 'moveStation',
    category: 'placement_move',
    shapes: ['ops:shots.copy-edits'],
    guaranteed: true,
    purpose: 'move_station: rewrites adjacent shot geometry (and/or placement) across save/reopen',
    build(ctx, digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      const stations = stationsOf(digest, lineId);
      const index = stations[ctx.randInt(0, stations.length - 1)];
      if (index === undefined) return null;
      return {
        action: 'moveStation',
        args: [toRef(lineId, index), nominalOffset(ctx)],
        label: `moveStation(${lineId}/${index})`,
      };
    },
  },
  {
    name: 'reverseLine',
    category: 'line_structure',
    shapes: ['ops:shots.copy-reversed'],
    guaranteed: true,
    purpose: 'reverse_line: reversed/flipped CopyRun mode across save/reopen',
    build(ctx, digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      if (shotsOf(digest, lineId).length === 0) return null;
      const swap = ctx.rng() < 0.5;
      return {
        action: 'reverseLine',
        args: [lineId, swap],
        label: `reverseLine(s=${lineId},swapLR=${swap})`,
      };
    },
  },
  {
    name: 'executeBatch',
    category: 'batch',
    shapes: ['entry:recorded-preview', 'ops:shots.copy-edits', 'ops:placements'],
    guaranteed: true,
    purpose: 'batch: multi-subcommand Changeset with recorded preview rows',
    build(ctx, digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      const shotIds = shotsOf(digest, lineId).sort((a, b) => a - b);
      const shotId = shotIds[ctx.randInt(0, shotIds.length - 1)];
      if (shotId === undefined) return null;
      return {
        action: 'executeBatch',
        args: [
          [
            {
              type: 'update_shot',
              line_id: lineId,
              shot_id: shotId,
              updates: { length: rounded(ctx, 1, 15, 2) },
            },
            { type: 'move_line', line_id: lineId, offset: nominalOffset(ctx) },
          ],
        ],
        label: `executeBatch(updShot+mvLine,s=${lineId})`,
      };
    },
  },
  {
    name: 'moveLine',
    category: 'placement_move',
    shapes: ['ops:placements'],
    guaranteed: true,
    purpose: 'move_line: Placement list change before merging into any datum-anchored component',
    build(ctx, _digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      return {
        action: 'moveLine',
        args: [lineId, nominalOffset(ctx)],
        label: `moveLine(s=${lineId})`,
      };
    },
  },
  {
    name: 'mergeStations',
    category: 'station_topology',
    shapes: ['ops:stations.del', 'ops:stations.archived'],
    guaranteed: true,
    purpose:
      'merge_stations: archives the merged station into kept.archived and supplies connectivity for loop closure',
    build(ctx, digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      const own = stationsOf(digest, lineId);
      const ownIndex = own[own.length - 1];
      const others = sortedLines(digest).filter(
        (entry) => entry[0] !== lineId && entry[1].length > 0,
      );
      const other = others[ctx.randInt(0, others.length - 1)];
      if (ownIndex === undefined || other === undefined) return null;
      const otherStations = stationsOf(digest, other[0]);
      const otherIndex = otherStations[ctx.randInt(0, otherStations.length - 1)];
      if (otherIndex === undefined) return null;
      return {
        action: 'mergeStations',
        args: [toRef(lineId, ownIndex), toRef(other[0], otherIndex)],
        label: `mergeStations(${lineId}/${ownIndex},${other[0]}/${otherIndex})`,
      };
    },
  },
  {
    name: 'createLoopClosure',
    category: 'loop_closure',
    shapes: ['ops:closures'],
    guaranteed: false,
    purpose: 'create_loop_closure: ListChange<LoopClosure> addition (topology-dependent)',
    build(ctx, digest, memo) {
      memo.closureIdsBefore = [...digest.c].sort((a, b) => a - b);
      const lineId = target(memo);
      if (lineId === null) return null;
      const own = stationsOf(digest, lineId);
      const ownIndex = own[0];
      const merged = [...digest.m].sort(
        (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3],
      );
      const link = merged.find((entry) => entry[0] === lineId || entry[2] === lineId);
      if (ownIndex === undefined || link === undefined) return null;
      const otherLine = link[0] === lineId ? link[2] : link[0];
      const otherMergedIndex = link[0] === lineId ? link[3] : link[1];
      const otherStations = stationsOf(digest, otherLine).filter(
        (index) => index !== otherMergedIndex,
      );
      const otherIndex = otherStations[ctx.randInt(0, otherStations.length - 1)];
      if (otherIndex === undefined) return null;
      return {
        action: 'createLoopClosure',
        args: [toRef(lineId, ownIndex), toRef(otherLine, otherIndex), 'Move'],
        label: `createLoopClosure(${lineId}/${ownIndex},${otherLine}/${otherIndex})`,
      };
    },
  },
  {
    name: 'removeLoopClosure',
    category: 'loop_closure',
    shapes: ['ops:closures'],
    guaranteed: false,
    purpose: 'remove_loop_closure: ListChange<LoopClosure> removal (topology-dependent)',
    build(ctx, digest, memo) {
      const ids = [...digest.c].sort((a, b) => a - b);
      const fresh = ids.filter((id) => !memo.closureIdsBefore.includes(id));
      const pool = fresh.length > 0 ? fresh : ids;
      const id = pool[ctx.randInt(0, pool.length - 1)];
      if (id === undefined) return null;
      return {
        action: 'removeLoopClosure',
        args: [id],
        label: `removeLoopClosure(${id}${fresh.length > 0 ? ',just-created' : ',pre-existing'})`,
      };
    },
  },
  {
    name: 'zeroDatum',
    category: 'zero_datum',
    shapes: ['ops:datums'],
    guaranteed: true,
    purpose:
      'set_zero_datum / remove_zero_datum: ListChange<ZeroDatum> adaptive to whether the fixture already carries datums',
    build(ctx, digest, memo) {
      const existing = [...digest.z].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const first = existing[0];
      if (first !== undefined) {
        return {
          action: 'removeZeroDatum',
          args: [toRef(first[0], first[1])],
          label: `removeZeroDatum(${first[0]}/${first[1]})`,
        };
      }
      const lineId = target(memo);
      if (lineId === null) return null;
      const gps = {
        latitude: rounded(ctx, 20.2, 20.5, 6),
        longitude: rounded(ctx, -87.5, -87.2, 6),
        depth_reference: rounded(ctx, 0, 5, 2),
      };
      return {
        action: 'setZeroDatum',
        args: [toRef(lineId, 0), gps, { fitToBounds: false }],
        label: `setZeroDatum(${lineId}/0)`,
      };
    },
  },
  {
    name: 'createCaveSection',
    category: 'cave_section',
    shapes: ['ops:sections', 'ops:lines.meta', 'ops:lines.meta.sec', 'ops:counters'],
    guaranteed: true,
    purpose: 'create_cave_section: ListChange<Section> + LineMetaEdit.sec + counters',
    remembers: 'caveSection',
    build(ctx, _digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      return {
        action: 'createCaveSection',
        args: [`persist-sec-${ctx.randInt(1000, 9999)}`, '#3388FF', [lineId]],
        label: `createCaveSection(line=${lineId})`,
      };
    },
  },
  {
    name: 'updateCaveSection',
    category: 'cave_section',
    shapes: ['ops:sections'],
    guaranteed: true,
    purpose: 'update_cave_section: in-place Section rename and recolor in ops.sections',
    build(ctx, _digest, memo) {
      const sectionId = memo.caveSectionId;
      if (sectionId === null) return null;
      return {
        action: 'updateCaveSection',
        args: [sectionId, { name: `persist-sec-upd-${ctx.randInt(1000, 9999)}`, color: '#FF8833' }],
        label: `updateCaveSection(sec=${sectionId})`,
      };
    },
  },
  {
    name: 'updateLineClear',
    category: 'line_metadata',
    shapes: ['ops:lines.meta'],
    guaranteed: true,
    purpose:
      'update_line_metadata clearing nullable surveyor/date (value -> null direction of LineUpdates double_option; line names are required)',
    build(ctx, _digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      return {
        action: 'updateLine',
        args: [lineId, { surveyor: null, date: null, quality: ctx.randInt(1, 5) }],
        label: `updateLine(s=${lineId},clear surveyor/date)`,
      };
    },
  },
  {
    name: 'updateLine',
    category: 'line_metadata',
    shapes: ['ops:lines.meta'],
    guaranteed: true,
    purpose:
      'update_line_metadata restoring nullable fields from null + color/direction/quality',
    build(ctx, _digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      return {
        action: 'updateLine',
        args: [
          lineId,
          {
            name: `persist-renamed-${ctx.randInt(1000, 9999)}`,
            surveyor: `persist-surveyor-${ctx.randInt(1, 9)}`,
            date: `20${ctx.randInt(10, 26)}-0${ctx.randInt(1, 9)}-1${ctx.randInt(0, 9)}`,
            color: ctx.pick(COLORS),
            direction: ctx.pick(SURVEY_DIRECTIONS),
            quality: ctx.randInt(1, 5),
          },
        ],
        label: `updateLine(s=${lineId},name/surveyor/date from null + color/direction/quality)`,
      };
    },
  },
  {
    name: 'editShotCredit',
    category: 'shot_edit',
    shapes: ['ops:credits', 'ops:shots.copy-edits'],
    guaranteed: true,
    purpose: 'edit_shot_credit: multi-shot SurveyCredit table entry + CopyRun credit edits',
    build(ctx, _digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      const suffix = ctx.randInt(100, 999);
      return {
        action: 'editShotCredit',
        args: [
          { type: 'line', line_id: lineId },
          {
            set_surveyors: [{ name: `Credit Surveyor ${suffix}` }],
            set_explorers: [{ name: `Credit Explorer ${suffix}` }],
            set_date: `20${ctx.randInt(10, 26)}-0${ctx.randInt(1, 9)}-2${ctx.randInt(0, 8)}`,
          },
        ],
        label: `editShotCredit(line=${lineId})`,
      };
    },
  },
  {
    name: 'setStationName',
    category: 'station_metadata',
    shapes: ['ops:stations.name'],
    guaranteed: true,
    purpose: 'set_station_name: StationChanges.name FieldCol<String> across save/reopen',
    build(ctx, digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      const stations = stationsOf(digest, lineId);
      // Pick an interior station (index 1) so it is never the merged endpoint or station 0.
      const index = stations[1] ?? stations[0];
      if (index === undefined) return null;
      return {
        action: 'setStationName',
        args: [toRef(lineId, index), `P${ctx.randInt(100, 999)}`],
        label: `setStationName(${lineId}/${index})`,
      };
    },
  },
  {
    name: 'updateStationComment',
    category: 'station_metadata',
    shapes: ['ops:stations.comment'],
    guaranteed: true,
    purpose: 'set_station_comment: StationChanges.comment FieldCol<Option<String>>',
    build(ctx, digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      const stations = stationsOf(digest, lineId);
      const index = stations[ctx.randInt(0, stations.length - 1)];
      if (index === undefined) return null;
      return {
        action: 'updateStationComment',
        args: [toRef(lineId, index), `persist-station-${ctx.randInt(0, 9999)}`],
        label: `updateStationComment(${lineId}/${index})`,
      };
    },
  },
  {
    name: 'updateProjectSettings',
    category: 'project_settings',
    shapes: ['ops:project.name', 'ops:project.settings'],
    guaranteed: true,
    purpose: 'update_project_settings: ProjectChanges.name + ProjectChanges.settings (validation)',
    build(ctx) {
      const validation = {
        warn_shot_length_min: rounded(ctx, 0.2, 0.8, 2),
        warn_shot_length_max: rounded(ctx, 35, 65, 1),
        warn_depth_change_per_shot_max: rounded(ctx, 8, 20, 1),
        warn_azimuth_deviation_max: rounded(ctx, 15, 35, 1),
        azimuth_diff_threshold: rounded(ctx, 2, 6, 1),
        pitch_diff_threshold: rounded(ctx, 2, 6, 1),
        inclination_depth_diff_threshold: rounded(ctx, 0.5, 2.5, 2),
      };
      return {
        action: 'updateProjectSettings',
        args: [`Persist Survey ${ctx.randInt(1000, 9999)}`, validation],
        label: 'updateProjectSettings(name+validation)',
      };
    },
  },
  {
    name: 'setSurfaceElevation',
    category: 'project_settings',
    shapes: ['ops:project.settings'],
    guaranteed: true,
    purpose: 'set_surface_elevation: ProjectChanges.settings.surface_elevation',
    build(ctx) {
      const elevation = rounded(ctx, 1, 250, 2);
      return {
        action: 'setSurfaceElevation',
        args: [elevation],
        label: `setSurfaceElevation(${elevation})`,
      };
    },
  },
  {
    name: 'createShotBefore',
    category: 'shot_structure',
    shapes: ['ops:shots.rows', 'ops:shots.copy-forward', 'ops:stations.add'],
    guaranteed: true,
    purpose:
      'create_shot with a BEFORE anchor: allocated id lands at position 0, diverging ids from positions',
    build(ctx, digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      const shotIds = shotsOf(digest, lineId).sort((a, b) => a - b);
      const beforeId = shotIds[0];
      if (beforeId === undefined) return null;
      return {
        action: 'createShot',
        args: [lineId, nominalShot(ctx), null, beforeId],
        label: `createShot(s=${lineId},before=${beforeId})`,
      };
    },
  },
  {
    name: 'createShotAfter',
    category: 'shot_structure',
    shapes: ['ops:shots.rows', 'ops:shots.copy-forward', 'ops:stations.add'],
    guaranteed: true,
    purpose: 'create_shot with an AFTER anchor mid-line',
    build(ctx, digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      const shotIds = shotsOf(digest, lineId).sort((a, b) => a - b);
      const afterId = shotIds[Math.floor(shotIds.length / 2)];
      if (afterId === undefined) return null;
      return {
        action: 'createShot',
        args: [lineId, nominalShot(ctx), afterId],
        label: `createShot(s=${lineId},after=${afterId})`,
      };
    },
  },
  {
    name: 'updateShot',
    category: 'shot_edit',
    shapes: ['ops:shots.copy-forward', 'ops:shots.copy-edits'],
    guaranteed: true,
    purpose:
      'update_shot on the diverged line: CopyRun with measurement edits targeting a post-reload colliding shot',
    build(ctx, digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      const collide = pickCollidingShot(ctx, digest, lineId);
      const shotIds = shotsOf(digest, lineId).sort((a, b) => a - b);
      const shotId = collide?.shotId ?? shotIds[ctx.randInt(0, shotIds.length - 1)];
      if (shotId === undefined) return null;
      return {
        action: 'updateShot',
        args: [
          lineId,
          shotId,
          { length: rounded(ctx, 1, 15, 2), azimuth_in: rounded(ctx, 0, 359.9, 1) },
        ],
        label:
          `updateShot(s=${lineId},shot=${shotId}` +
          `${collide ? `,pos ${collide.position} -> lands on ${collide.lands} after reload` : ',no collision available'})`,
      };
    },
  },
  {
    name: 'setShotKind',
    category: 'shot_edit',
    shapes: ['ops:shots.copy-forward', 'ops:shots.copy-edits'],
    guaranteed: true,
    purpose:
      'set_shot_kind on the diverged line: CopyRun kind edit targeting a post-reload colliding shot',
    build(ctx, digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      const collide = pickCollidingShot(ctx, digest, lineId);
      const shotIds = shotsOf(digest, lineId).sort((a, b) => a - b);
      const shotId = collide?.shotId ?? shotIds[ctx.randInt(0, shotIds.length - 1)];
      if (shotId === undefined) return null;
      const kind = ctx.pick(NON_DEFAULT_SHOT_KINDS);
      return {
        action: 'setShotKind',
        args: [lineId, shotId, kind],
        label:
          `setShotKind(s=${lineId},shot=${shotId},${kind}` +
          `${collide ? `,pos ${collide.position} -> lands on ${collide.lands} after reload` : ',no collision available'})`,
      };
    },
  },
  {
    name: 'updateShotTop',
    category: 'shot_edit',
    shapes: ['ops:shots.copy-forward', 'ops:shots.copy-edits'],
    guaranteed: true,
    purpose:
      'a second shot edit at the top so the diverged-id shot block is 5 deep (one past MAX_PRE_SAVE_UNDOS)',
    build(ctx, digest, memo) {
      const lineId = target(memo);
      if (lineId === null) return null;
      const collide = pickCollidingShot(ctx, digest, lineId);
      const shotIds = shotsOf(digest, lineId).sort((a, b) => a - b);
      const shotId = collide?.shotId ?? shotIds[ctx.randInt(0, shotIds.length - 1)];
      if (shotId === undefined) return null;
      return {
        action: 'updateShot',
        args: [lineId, shotId, { depth_out: rounded(ctx, 0, 30, 2), left: rounded(ctx, 0.1, 4, 2) }],
        label:
          `updateShot(s=${lineId},shot=${shotId},top` +
          `${collide ? `,pos ${collide.position} -> lands on ${collide.lands} after reload` : ',no collision available'})`,
      };
    },
  },
];

/** Every command category the plan exercises, in first-appearance order. */
export const PLANNED_CATEGORIES: readonly CommandCategory[] = [
  ...new Set(COVERAGE_STEPS.map((step) => step.category)),
];

/** Command categories promised by guaranteed steps; missing one means the plan broke. */
export const GUARANTEED_CATEGORIES: readonly CommandCategory[] = [
  ...new Set(COVERAGE_STEPS.filter((step) => step.guaranteed).map((step) => step.category)),
];

/** Every `HistoryEntry` / `Changeset` wire shape the plan exercises. */
export const PLANNED_HISTORY_SHAPES: readonly HistoryShape[] = [
  ...new Set(COVERAGE_STEPS.flatMap((step) => step.shapes)),
];

/** `HistoryEntry` / `Changeset` wire shapes promised by guaranteed steps on disk. */
export const GUARANTEED_HISTORY_SHAPES: readonly HistoryShape[] = [
  ...new Set(COVERAGE_STEPS.filter((step) => step.guaranteed).flatMap((step) => step.shapes)),
];

/**
 * True when `shotIds` no longer equals what the LOADER would renumber them to.
 *
 * `line_id * FEATURE_ID_STRIDE + sequence_order` is both what the load assigns
 * (`Line::assign_session_shot_ids`) and where the in-session allocator draws
 * from, so ids that still match positional order would survive a reload
 * unchanged and a stale persisted id would address the same shot it always did.
 * The divergence is the whole precondition, so the scenario asserts it rather
 * than assuming the plan produced it.
 */
export function idsDivergeFromPosition(lineId: number, shotIds: readonly number[]): boolean {
  return shotIds.some((id, index) => id !== lineId * FEATURE_ID_STRIDE + index);
}
