/**
 * Which lines the map leaves out while Sections are hidden (#327).
 *
 * A hidden Section's lines vanish from the map - geometry, stations, labels,
 * comments, closures, hover and picking - but stay in the project, the
 * statistics and the Sections panel (dimmed there). One exception: a line the
 * user SELECTS (in the panel, the data table, a Details link) is drawn while it
 * is selected, so a selection is never something the map silently refuses to
 * show and "Zoom to" always frames something. The Section stays hidden; moving
 * the selection elsewhere hides the line again.
 */
import type { Line } from '../types/project';
import type { SurveyData } from '../types/survey-data';
import { selectActiveSurveyData, type GeometrySlice } from './geometrySelectors';
import type { GeometryMode, Selection } from './uiStore';

export interface MapHiddenLines {
  ids: ReadonlySet<number>;
  /** Changes exactly when `ids`' contents do ('' when nothing is hidden). */
  key: string;
}

const NONE: MapHiddenLines = { ids: new Set(), key: '' };

/** The line a selection entry is on, if it is on one. */
function lineOfSelection(s: Selection | null | undefined): number | undefined {
  if (!s) return undefined;
  return s.type === 'station' ? s.stationRef?.line_id : s.lineId;
}

/** The lines the current selection keeps on the map. */
export function revealedLineIds(selection: Selection | null, multiSelection: readonly Selection[]): Set<number> {
  const out = new Set<number>();
  for (const s of [selection, ...multiSelection]) {
    const id = lineOfSelection(s);
    if (id !== undefined) out.add(id);
  }
  return out;
}

/** The lines of hidden Sections, minus the revealed ones. */
export function computeMapHiddenLines(
  lines: readonly Pick<Line, 'id' | 'cave_section_id'>[],
  hiddenSections: readonly number[],
  revealed: ReadonlySet<number>,
): MapHiddenLines {
  if (hiddenSections.length === 0) return NONE;
  const hiddenSet = new Set(hiddenSections);
  const ids: number[] = [];
  for (const line of lines) {
    const section = line.cave_section_id;
    if (section !== undefined && section !== null && hiddenSet.has(section) && !revealed.has(line.id)) {
      ids.push(line.id);
    }
  }
  if (ids.length === 0) return NONE;
  ids.sort((a, b) => a - b);
  return { ids: new Set(ids), key: ids.join(',') };
}

interface MemoEntry {
  hiddenSections: readonly number[];
  selection: Selection | null;
  multiSelection: readonly Selection[];
  result: MapHiddenLines;
}
// Keyed weakly on `lines` so a closed or replaced project's `Line[]` (whose
// lazy `.shots` getters close over `SurveyData`) is never retained here.
let memoByLines = new WeakMap<readonly Line[], MemoEntry>();
let lastResult: MapHiddenLines = NONE;

/** Drop any cached hidden-line mask (called on project close). */
export function clearSectionVisibilityCache(): void {
  memoByLines = new WeakMap<readonly Line[], MemoEntry>();
  lastResult = NONE;
}

/** {@link computeMapHiddenLines} over store state, memoized on the inputs'
 *  identities and returning the previous result when the contents match, so
 *  callers can compare `key`s (or the object) cheaply on every render. */
export function mapHiddenLines(
  lines: readonly Line[] | undefined,
  ui: { hiddenSections: readonly number[]; selection: Selection | null; multiSelection: readonly Selection[] },
): MapHiddenLines {
  if (!lines || lines.length === 0) {
    lastResult = NONE;
    return NONE;
  }
  const prev = memoByLines.get(lines);
  if (
    prev &&
    prev.hiddenSections === ui.hiddenSections &&
    prev.selection === ui.selection &&
    prev.multiSelection === ui.multiSelection
  ) {
    lastResult = prev.result;
    return prev.result;
  }
  const next = computeMapHiddenLines(
    lines,
    ui.hiddenSections,
    ui.hiddenSections.length === 0 ? new Set() : revealedLineIds(ui.selection, ui.multiSelection),
  );
  const result = lastResult.key === next.key ? lastResult : next;
  lastResult = result;
  memoByLines.set(lines, {
    hiddenSections: ui.hiddenSections,
    selection: ui.selection,
    multiSelection: ui.multiSelection,
    result,
  });
  return result;
}

/**
 * Shared survey geometry + visibility mask pair for the map.
 *
 * Returns the active geometry (`selectActiveSurveyData`, uncompacted and
 * shared - zero copied typed arrays or cached survey variants) alongside the
 * memoized hidden-line set. The renderer, label pass, hit index, and overlays
 * evaluate `hiddenLines` as a mask over that shared geometry.
 */
export interface MapSurveyView {
  surveyData: SurveyData;
  hiddenLines: MapHiddenLines;
}

export function selectMapSurveyView(
  project: GeometrySlice & { project: { lines: Line[] } | null },
  ui: {
    geometryMode: GeometryMode;
    hiddenSections: readonly number[];
    selection: Selection | null;
    multiSelection: readonly Selection[];
  },
): MapSurveyView | null {
  const surveyData = selectActiveSurveyData(project, ui.geometryMode);
  if (!surveyData) return null;
  const hiddenLines = mapHiddenLines(project.project?.lines, ui);
  return { surveyData, hiddenLines };
}
