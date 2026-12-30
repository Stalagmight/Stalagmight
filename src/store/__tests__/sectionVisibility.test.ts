import { describe, expect, it } from 'vitest';
import type { Line } from '../../types/ipc/Line';
import { emptySurveyData, type SurveyData } from '../../types/survey-data';
import { clearSectionVisibilityCache, computeMapHiddenLines, mapHiddenLines, revealedLineIds, selectMapSurveyView } from '../sectionVisibility';
import type { Selection } from '../uiStore';

const lines = [
  { id: 1, cave_section_id: 7 },
  { id: 2, cave_section_id: 7 },
  { id: 3 },
  { id: 4, cave_section_id: 8 },
] as unknown as Line[];

describe('revealedLineIds', () => {
  it('collects the line of every selected line, shot and station', () => {
    const sel: Selection = { type: 'station', stationRef: { line_id: 4, station_index: 2 } };
    const multi: Selection[] = [{ type: 'line', lineId: 1 }, { type: 'shot', lineId: 2, shotId: 9 }, sel];
    expect([...revealedLineIds(sel, multi)].sort()).toEqual([1, 2, 4]);
    expect(revealedLineIds(null, []).size).toBe(0);
  });
});

describe('computeMapHiddenLines', () => {
  it('hides the lines of hidden Sections, keeps ungrouped and revealed ones', () => {
    expect([...computeMapHiddenLines(lines, [7], new Set()).ids]).toEqual([1, 2]);
    expect(computeMapHiddenLines(lines, [7], new Set()).key).toBe('1,2');
    expect([...computeMapHiddenLines(lines, [7, 8], new Set([2])).ids]).toEqual([1, 4]);
  });

  it('is empty (key "") when nothing is hidden', () => {
    expect(computeMapHiddenLines(lines, [], new Set()).key).toBe('');
    // A hidden Section with no lines hides nothing.
    expect(computeMapHiddenLines(lines, [99], new Set()).key).toBe('');
  });
});

describe('mapHiddenLines', () => {
  it('returns the same object while the contents do not change', () => {
    const ui = { hiddenSections: [7], selection: null, multiSelection: [] as Selection[] };
    const first = mapHiddenLines(lines, ui);
    // A selection elsewhere (an ungrouped line) changes nothing.
    const other: Selection = { type: 'line', lineId: 3 };
    expect(mapHiddenLines(lines, { ...ui, selection: other, multiSelection: [other] })).toBe(first);
    // Selecting a hidden line reveals it.
    const hidden: Selection = { type: 'line', lineId: 1 };
    const next = mapHiddenLines(lines, { ...ui, selection: hidden, multiSelection: [hidden] });
    expect(next.key).toBe('2');
  });

  it('clearSectionVisibilityCache drops the memoized result', () => {
    const ui = { hiddenSections: [7], selection: null, multiSelection: [] as Selection[] };
    const first = mapHiddenLines(lines, ui);
    clearSectionVisibilityCache();
    const after = mapHiddenLines(lines, ui);
    expect(after).not.toBe(first);
    expect(after.key).toBe(first.key);
  });

  it('keeps result identity stable across interleaved line arrays on WeakMap cache hits', () => {
    const linesA = [{ id: 1, cave_section_id: 7 }, { id: 3 }] as unknown as Line[];
    const linesB = [{ id: 2, cave_section_id: 7 }] as unknown as Line[];
    const ui = { hiddenSections: [7], selection: null, multiSelection: [] as Selection[] };

    const resA = mapHiddenLines(linesA, ui);
    const resB = mapHiddenLines(linesB, ui);
    expect(resA.key).toBe('1');
    expect(resB.key).toBe('2');

    // WeakMap hit on linesA updates lastResult back to resA.
    expect(mapHiddenLines(linesA, ui)).toBe(resA);
    // Recomputing linesA with a new selection that does not change hidden lines
    // must reuse resA's identity instead of allocating a fresh MapHiddenLines.
    const other: Selection = { type: 'line', lineId: 3 };
    expect(mapHiddenLines(linesA, { ...ui, selection: other, multiSelection: [other] })).toBe(resA);
  });
});

describe('selectMapSurveyView', () => {
  function data(): SurveyData {
    const d = emptySurveyData();
    d.lines = [1, 2, 3].map((id, i) => ({
      id, name: null, color: '#000', direction: 'in' as const, quality: 1, next_shot_id: 1, shotOffset: i, shotCount: 1,
    }));
    d.shotCount = 3;
    d.shotIds = Uint32Array.from([100, 200, 300]);
    d.shotLineIds = Uint32Array.from([1, 2, 3]);
    for (const k of ['shotAzimuthIn', 'shotAzimuthOut', 'shotLength', 'shotDepthIn', 'shotDepthOut', 'shotPitchIn',
      'shotPitchOut', 'shotLeft', 'shotRight', 'shotUp', 'shotDown', 'shotTemperature'] as const) {
      d[k] = new Float32Array(3);
    }
    d.shotFlags = new Uint8Array(3);
    d.shotMarkerIndex = new Int32Array(3);
    d.stationCount = 6;
    d.stationLineIds = Uint32Array.from([1, 1, 2, 2, 3, 3]);
    d.stationIndices = Uint32Array.from([0, 1, 0, 1, 0, 1]);
    d.stationCoords = new Float64Array(18);
    d.stationFlags = new Uint8Array(6);
    d.stationIds = Uint32Array.from([1, 2, 3, 4, 5, 6]);
    return d;
  }

  it('shares the exact active SurveyData reference and pairs it with the hidden-line mask', () => {
    const measured = data();
    const adjusted = data();
    const project = {
      project: { lines },
      stations: [],
      surveyData: measured,
      stationsAdjusted: [],
      surveyDataAdjusted: adjusted,
    };
    const ui = { geometryMode: 'measured' as const, hiddenSections: [] as number[], selection: null, multiSelection: [] };

    const shown = selectMapSurveyView(project, ui)!;
    expect(shown.surveyData).toBe(measured);
    expect(shown.hiddenLines.ids.size).toBe(0);
    expect(shown.hiddenLines.key).toBe('');

    // Hiding a Section NEVER copies SurveyData: both measured and adjusted keep
    // their exact shared source references with zero retained variants.
    const hidden = selectMapSurveyView(project, { ...ui, hiddenSections: [7] })!;
    expect(hidden.surveyData).toBe(measured);
    expect([...hidden.hiddenLines.ids]).toEqual([1, 2]);
    expect(hidden.hiddenLines.key).toBe('1,2');

    const adjustedHidden = selectMapSurveyView(project, { ...ui, geometryMode: 'closureAdjusted', hiddenSections: [7] })!;
    expect(adjustedHidden.surveyData).toBe(adjusted);
    expect(adjustedHidden.hiddenLines).toBe(hidden.hiddenLines);

    // Selecting a hidden line temporarily reveals it while still sharing measured.
    const revealed = selectMapSurveyView(project, {
      ...ui,
      hiddenSections: [7],
      selection: { type: 'line', lineId: 1 },
    })!;
    expect(revealed.surveyData).toBe(measured);
    expect([...revealed.hiddenLines.ids]).toEqual([2]);
  });
});
