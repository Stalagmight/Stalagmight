import { describe, expect, it } from 'vitest';
import { computeIssueScores, resolveIssueRender, type IssueRenderInput } from '../issueScore';
import { computeShotQualityMetrics, METRIC_AZ, METRIC_INCL_DEPTH, METRIC_LENGTH, METRIC_PITCH } from '../shotQuality';
import type { ProjectWarning } from '../../../../types/commands';
import type { LoopClosure } from '../../../../types/project';
import type { SurveyData } from '../../../../types/survey-data';
import { issueScaleFrom, type IssueThresholds } from '../issueScale';
import { buildSurveyData, warn, type ShotReadings } from './surveyQualityFixture';

const T = { azimuthDiff: 20, pitchDiff: 10, inclinationDepthDiff: 15 };
const scaleOf = (t: IssueThresholds) => issueScaleFrom(t, {}, [], 'worst');

/**
 * Standard fixture:
 *   line 1: shots [101, 102] -> stations idx 0,1,2 (global 0,1,2)
 *   line 2: shot  [201]      -> stations idx 0,1   (global 3,4)
 * shot 101 (g0) connects global 0-1; shot 102 (g1) connects global 1-2;
 * shot 201 (g2) connects global 3-4. Every shot is pristine unless `shots`
 * says otherwise.
 */
function fixture(opts: { merged?: number[][]; shots?: Record<number, ShotReadings> } = {}): SurveyData {
  return buildSurveyData({
    lines: [
      { id: 1, shotIds: [101, 102] },
      { id: 2, shotIds: [201] },
    ],
    stations: [
      { lineId: 1, stationIndex: 0 },
      { lineId: 1, stationIndex: 1 },
      { lineId: 1, stationIndex: 2 },
      { lineId: 2, stationIndex: 0 },
      { lineId: 2, stationIndex: 1 },
    ],
    ...(opts.merged ? { merged: opts.merged } : {}),
    ...(opts.shots ? { shots: opts.shots } : {}),
  });
}

function scores(
  data: SurveyData,
  warnings: ProjectWarning[] = [],
  scale = scaleOf(T),
  closures: readonly LoopClosure[] = [],
) {
  const s = computeIssueScores(data, computeShotQualityMetrics(data), warnings, scale, closures);
  return {
    shot: [...s.shotScore].map((v) => +v.toFixed(3)),
    station: [...s.stationScore].map((v) => +v.toFixed(3)),
    label: [...s.labelScore].map((v) => +v.toFixed(3)),
    ignored: [...s.ignored],
  };
}

function closure(
  a: [number, number],
  b: [number, number],
  isAligned: boolean,
): LoopClosure {
  return {
    id: 1n,
    station_a: { line_id: a[0], station_index: a[1] },
    station_b: { line_id: b[0], station_index: b[1] },
    path_length: 20,
    misclosure_distance: isAligned ? 0 : 1,
    error_percentage: isAligned ? 0 : 5,
    horizontal_misclosure: isAligned ? 0 : 1,
    vertical_misclosure: 0,
    strategy: 'Move',
    is_aligned: isAligned,
  };
}

describe('computeIssueScores: shots', () => {
  it('pristine readings and no warnings score 0 everywhere', () => {
    const s = scores(fixture());
    expect(s.shot).toEqual([0, 0, 0]);
    expect(s.station).toEqual([0, 0, 0, 0, 0]);
  });

  it('grades a shot by how far its readings disagree, relative to the threshold', () => {
    // az delta 10 of 20 -> 0.5; az delta 40 -> 2; pitch delta 40 of 10 -> capped 3.
    const s = scores(
      fixture({
        shots: {
          0: { azimuthIn: 90, azimuthOut: 100 },
          1: { azimuthIn: 90, azimuthOut: 130 },
          2: { pitchIn: -20, pitchOut: 20 },
        },
      }),
    );
    expect(s.shot).toEqual([0.5, 2, 3]);
    expect(s.label).toEqual([0.5, 2, 3]);
  });

  it('an unresolved error forces 3 on colour and label', () => {
    const s = scores(fixture({ shots: { 0: { azimuthIn: 90, azimuthOut: 95 } } }), [warn(1, 101, 'error')]);
    expect(s.shot[0]).toBe(3);
    expect(s.label[0]).toBe(3);
  });

  it('another unresolved warning floors the colour at 1 but not the label', () => {
    const s = scores(fixture({ shots: { 1: { azimuthIn: 90, azimuthOut: 130 } } }), [
      warn(1, 101, 'warning', { code: 'SHORT_SHOT' }),
      warn(1, 102, 'warning', { code: 'LONG_SHOT' }),
    ]);
    expect(s.shot[0]).toBe(1); // pristine readings, floored
    expect(s.label[0]).toBe(0);
    expect(s.shot[1]).toBe(2); // already worse than the floor
  });

  it('a resolved limit warning no longer floors the colour', () => {
    const s = scores(fixture(), [warn(1, 101, 'warning', { code: 'SHORT_SHOT', isResolved: true })]);
    expect(s.shot[0]).toBe(0);
  });

  it('an ignored deviation drops only its own metric', () => {
    const data = fixture({
      shots: { 0: { azimuthIn: 0, azimuthOut: 30, pitchIn: 0, pitchOut: 20, length: 10 } },
    });
    // az 30/20 = 1.5, pitch 20/10 = 2.
    expect(scores(data).shot[0]).toBe(2);
    const ignoredPitch = scores(data, [warn(1, 101, 'warning', { code: 'PITCH_DEVIATION', isResolved: true })]);
    expect(ignoredPitch.shot[0]).toBe(1.5);
    expect(ignoredPitch.ignored[0]).toBe(METRIC_PITCH);
    const ignoredBoth = scores(data, [
      warn(1, 101, 'warning', { code: 'PITCH_DEVIATION', isResolved: true }),
      warn(1, 101, 'warning', { code: 'AZIMUTH_DEVIATION', isResolved: true }),
    ]);
    expect(ignoredBoth.ignored[0]).toBe(METRIC_PITCH | METRIC_AZ);
    // The remaining metric (incl. vs depth: mean 10 vs implied 0) is 10/15.
    expect(ignoredBoth.shot[0]).toBeCloseTo(0.667, 3);
  });

  it('ignoring the inclination-vs-depth mismatch also drops the length delta', () => {
    const s = scores(fixture(), [warn(1, 101, 'warning', { code: 'INCLINATION_DEPTH_MISMATCH', isResolved: true })]);
    expect(s.ignored[0]).toBe(METRIC_INCL_DEPTH | METRIC_LENGTH);
  });

  it('an unknown unresolved code floors at 1; a stale warning is skipped', () => {
    const s = scores(fixture(), [warn(1, 101, 'warning', { code: 'SOMETHING_NEW' }), warn(9, 999, 'error'), warn(1, 999, 'error')]);
    expect(s.shot).toEqual([1, 0, 0]);
  });
});

describe('computeIssueScores: levels, switched-off errors, average', () => {
  // az 30 of 20 -> 1.5, pitch 20 of 10 -> 2 on shot 101; shot 102 pristine.
  const data = () => fixture({ shots: { 0: { azimuthIn: 0, azimuthOut: 30, pitchIn: 0, pitchOut: 20, length: 10 } } });

  it('per-error levels regrade without touching the warnings', () => {
    const lenient = issueScaleFrom(T, { inclination: { min: 0, warn: 20, max: 40 } }, [], 'worst');
    expect(scores(data(), [], lenient).shot[0]).toBe(1.5); // pitch now 1, az 1.5 wins
    const strictMin = issueScaleFrom(T, { azimuth: { min: 30, warn: 40, max: 50 } }, [], 'worst');
    expect(scores(data(), [], strictMin).shot[0]).toBe(2); // az at Min scores 0
  });

  it('a switched-off error leaves the colour and the label score', () => {
    const noPitch = issueScaleFrom(T, {}, ['inclination'], 'worst');
    const s = scores(data(), [], noPitch);
    expect(s.shot[0]).toBe(1.5);
    expect(s.label[0]).toBe(1.5);
    // Everything off: only the incl/depth-free remainder is gone too.
    const allOff = issueScaleFrom(T, {}, ['azimuth', 'inclination', 'inclinationDepth', 'length'], 'worst');
    expect(scores(data(), [], allOff).shot).toEqual([0, 0, 0]);
  });

  it("an error's own open warning sets no floor: switching it off or raising its levels can clear the shot", () => {
    // Shot 101: az 30 of 20 (the validator warns AZIMUTH_DEVIATION), pitch agrees.
    const d = fixture({ shots: { 0: { azimuthIn: 0, azimuthOut: 30, length: 10 } } });
    const azWarn = warn(1, 101, 'warning', { code: 'AZIMUTH_DEVIATION' });
    expect(scores(d, [azWarn]).shot[0]).toBe(1.5); // graded by the metric
    const off = issueScaleFrom(T, {}, ['azimuth'], 'worst');
    expect(scores(d, [azWarn], off).shot[0]).toBe(0);
    const lenient = issueScaleFrom(T, { azimuth: { min: 40, warn: 50, max: 60 } }, [], 'worst');
    expect(scores(d, [azWarn], lenient).shot[0]).toBe(0);
    // The same holds for the inclination checks.
    for (const code of ['PITCH_DEVIATION', 'INCLINATION_DEPTH_MISMATCH']) {
      expect(scores(fixture(), [warn(1, 101, 'warning', { code })]).shot[0]).toBe(0);
    }
  });

  it('switched-off errors do not lift hard errors or the warning floor', () => {
    const allOff = issueScaleFrom(T, {}, ['azimuth', 'inclination', 'inclinationDepth', 'length'], 'worst');
    const s = scores(data(), [warn(1, 101, 'error'), warn(1, 102, 'warning', { code: 'SHORT_SHOT' })], allOff);
    expect(s.shot.slice(0, 2)).toEqual([3, 1]);
  });

  it('average mode takes the mean palette position of a shot errors', () => {
    const avg = issueScaleFrom(T, {}, ['inclinationDepth', 'length'], 'average');
    // az 1.5 -> position 0.625, pitch 2 -> 0.75: mean 0.6875 -> score 1.75.
    expect(scores(data(), [], avg).shot[0]).toBe(1.75);
  });

  it('average mode averages a station over every shot touching it (and its merge group)', () => {
    const avg = issueScaleFrom(T, {}, ['inclinationDepth', 'length'], 'average');
    const s = scores(data(), [], avg);
    // Station 1 joins shot 101 (1.75 -> position 0.6875) and pristine shot 102 (0):
    // mean 0.34375 -> 0.6875. Station 0 only touches shot 101.
    expect(s.station.slice(0, 3)).toEqual([1.75, 0.688, 0]);
    // Merging station 2 (pristine) with station 4 (pristine) keeps 0; merging
    // station 0 with station 3 pulls in shot 201 (pristine): mean 0.34375.
    const merged = scores(fixture({ merged: [[0, 3]], shots: { 0: { azimuthIn: 0, azimuthOut: 30, pitchIn: 0, pitchOut: 20, length: 10 } } }), [], avg);
    expect(merged.station[0]).toBe(0.688);
    expect(merged.station[3]).toBe(0.688);
  });

  it('average mode does not average away a datum warning on its station', () => {
    const avg = issueScaleFrom(T, {}, [], 'average');
    const datumError: ProjectWarning = {
      ...warn(2, 201, 'error', { code: 'datum_gps_gap' }),
      datumStationIndex: 1,
    };
    // Station 4 (2:1) is merged with station 0, so its average also takes in
    // pristine shot 101 - only the datum raise keeps it at 3.
    const s = scores(fixture({ merged: [[0, 4]] }), [datumError], avg);
    expect(s.station[4]).toBe(3);
    // Sibling slot 0 at the same merged junction gets the same raised score too.
    expect(s.station[0]).toBe(3);
  });

  it('average mode propagates junction warnings to every slot regardless of line order (#843 U6)', () => {
    const avg = issueScaleFrom(T, {}, [], 'average');
    // Line 1 (shots 101, 102) and Line 2 (shots 201, 202) share a merged
    // junction at 1:1 == 2:1. Depth-spread warning attaches to Line 1 shot 101
    // (datumStationIndex 1). Test BOTH line orders so neither draw order can
    // paint a healthy/diluted sibling over the warning dot.
    const buildOrdered = (firstId: number, secondId: number) =>
      buildSurveyData({
        lines: [
          { id: firstId, shotIds: [firstId * 100 + 1, firstId * 100 + 2] },
          { id: secondId, shotIds: [secondId * 100 + 1, secondId * 100 + 2] },
        ],
        stations: [
          { lineId: firstId, stationIndex: 0 },
          { lineId: firstId, stationIndex: 1 },
          { lineId: firstId, stationIndex: 2 },
          { lineId: secondId, stationIndex: 0 },
          { lineId: secondId, stationIndex: 1 },
          { lineId: secondId, stationIndex: 2 },
        ],
        merged: [[1, 4]],
      });

    for (const [firstId, secondId] of [[1, 2], [2, 1]] as const) {
      const data = buildOrdered(firstId, secondId);
      const depthWarn: ProjectWarning = {
        ...warn(1, 101, 'warning', { code: 'JUNCTION_DEPTH_SPREAD' }),
        datumStationIndex: 1,
      };
      const s = scores(data, [depthWarn], avg);
      // Both slots of the merged junction stay at SCORE_WARNING (1), never
      // diluted to ~0.25 by the 3 pristine shots meeting at the junction.
      expect(s.station[1]).toBe(1);
      expect(s.station[4]).toBe(1);
      // Shot-specific scoring stays intact: Line 2's shots remain 0 (pristine).
      const line2ShotStart = firstId === 2 ? 0 : 2;
      expect(s.shot[line2ShotStart]).toBe(0);
      expect(s.shot[line2ShotStart + 1]).toBe(0);
      // Independent nearby station (e.g. 2:2) stays 0.
      const line2End = firstId === 2 ? 2 : 5;
      expect(s.station[line2End]).toBe(0);

      // Resolving (ignoring) the warning clears BOTH junction slots.
      const resolved = scores(data, [{ ...depthWarn, isResolved: true }], avg);
      expect(resolved.station[1]).toBe(0);
      expect(resolved.station[4]).toBe(0);
    }
  });

  it('average mode propagates station warnings across three-way junctions and asymmetric/duplicate merge maps', () => {
    const avg = issueScaleFrom(T, {}, [], 'average');
    const data = buildSurveyData({
      lines: [
        { id: 1, shotIds: [101] },
        { id: 2, shotIds: [201] },
        { id: 3, shotIds: [301] },
      ],
      stations: [
        { lineId: 1, stationIndex: 0 },
        { lineId: 1, stationIndex: 1 },
        { lineId: 2, stationIndex: 0 },
        { lineId: 2, stationIndex: 1 },
        { lineId: 3, stationIndex: 0 },
        { lineId: 3, stationIndex: 1 },
      ],
      merged: [[1, 3, 5]],
    });
    const w: ProjectWarning = {
      ...warn(1, 101, 'warning', { code: 'JUNCTION_DEPTH_SPREAD' }),
      datumStationIndex: 1,
    };
    const s = scores(data, [w], avg);
    expect([s.station[1], s.station[3], s.station[5]]).toEqual([1, 1, 1]);
    // Unmerged endpoints of lines 2 and 3 remain clear (0).
    expect([s.station[2], s.station[4]]).toEqual([0, 0]);

    // Asymmetric/non-transitive merge map + duplicate self-ref: step (5) must
    // neither drop slot 5 nor double-count slot 1's shots, and step (6) must
    // still propagate from 1:1 -> 2:1 -> 3:1.
    const asym = buildSurveyData({
      lines: [
        { id: 1, shotIds: [101] },
        { id: 2, shotIds: [201] },
        { id: 3, shotIds: [301] },
      ],
      stations: [
        { lineId: 1, stationIndex: 0 },
        { lineId: 1, stationIndex: 1 },
        { lineId: 2, stationIndex: 0 },
        { lineId: 2, stationIndex: 1 },
        { lineId: 3, stationIndex: 0 },
        { lineId: 3, stationIndex: 1 },
      ],
      shots: { 0: { azimuthIn: 0, azimuthOut: 60 } }, // score 3 on shot 101
    });
    asym.stationMergedWith.set(1, [
      { line_id: 1, station_index: 1 }, // duplicate self-ref
      { line_id: 2, station_index: 1 },
      { line_id: 2, station_index: 1 }, // duplicate peer ref
    ]);
    asym.stationMergedWith.set(3, [
      { line_id: 1, station_index: 1 },
      { line_id: 3, station_index: 1 },
    ]);
    asym.stationMergedWith.set(5, [{ line_id: 2, station_index: 1 }]);
    // Step (5) average over 3 shots (pos 1, 0, 0 -> mean 1/3 -> score 0.667),
    // never skewed by duplicate refs and shared to slot 5 across the chain.
    const sNoWarn = scores(asym, [], avg);
    expect(sNoWarn.station[1]).toBeCloseTo(0.667, 3);
    expect(sNoWarn.station[3]).toBeCloseTo(0.667, 3);
    expect(sNoWarn.station[5]).toBeCloseTo(0.667, 3);
    // Step (6) station warning on 1:1 still reaches 3:1 across the chain.
    const sAsym = scores(asym, [w], avg);
    expect([sAsym.station[1], sAsym.station[3], sAsym.station[5]]).toEqual([1, 1, 1]);

    // Backward/incoming-only asymmetric edge: slot 5 points to slot 3 (2:1),
    // while slot 3 omits slot 5. Both step (5) and step (6) must still include
    // slot 5 in the shared merge component.
    asym.stationMergedWith.set(3, [{ line_id: 1, station_index: 1 }]);
    const sBackNoWarn = scores(asym, [], avg);
    expect(sBackNoWarn.station[1]).toBeCloseTo(0.667, 3);
    expect(sBackNoWarn.station[3]).toBeCloseTo(0.667, 3);
    expect(sBackNoWarn.station[5]).toBeCloseTo(0.667, 3);
    const sBackWarn = scores(asym, [w], avg);
    expect([sBackWarn.station[1], sBackWarn.station[3], sBackWarn.station[5]]).toEqual([1, 1, 1]);
  });
});

describe('computeIssueScores: stations', () => {
  it('a station takes the highest score of the shots touching it', () => {
    const s = scores(fixture({ shots: { 0: { azimuthIn: 90, azimuthOut: 100 }, 1: { azimuthIn: 90, azimuthOut: 130 } } }));
    // g0: shot 101 (0.5); g1: shots 101 + 102 (2); g2: shot 102 (2).
    expect(s.station).toEqual([0.5, 2, 2, 0, 0]);
  });

  it('an error shot colours both its endpoint stations red', () => {
    expect(scores(fixture(), [warn(1, 101, 'error')]).station).toEqual([3, 3, 0, 0, 0]);
  });

  it('shares the score across a transitive merge group', () => {
    const s = scores(fixture({ merged: [[2, 3, 4]] }), [warn(1, 102, 'error')]);
    expect(s.station).toEqual([0, 3, 3, 3, 3]);
  });

  it('a station with no shots and no flagged merge partner stays 0', () => {
    const data = buildSurveyData({
      lines: [
        { id: 1, shotIds: [101] },
        { id: 3, shotIds: [] },
      ],
      stations: [
        { lineId: 1, stationIndex: 0 },
        { lineId: 1, stationIndex: 1 },
        { lineId: 3, stationIndex: 0 },
      ],
    });
    expect(scores(data, [warn(1, 101, 'error')]).station[2]).toBe(0);
  });

  it('a GPS gap warning colours the fix station it names, not only its shot', () => {
    // Attached to shot 101 (stations 0-1) but naming station 1:2, which only
    // pristine shot 102 touches.
    const w: ProjectWarning = { ...warn(1, 101, 'warning', { code: 'datum_gps_gap' }), datumStationIndex: 2 };
    const s = scores(fixture(), [w]);
    expect(s.station[2]).toBe(1);
  });

  it('a depth-spread warning colours aligned snapped/tied partners so they cannot paint over the warning dot', () => {
    // Warning on station 1:2 (global 2), snapped to station 2:1 (global 4) via
    // an aligned Move closure. Injection: drop `followAligned` in issueScore.ts
    // and s.station[4] stays 0.
    const w: ProjectWarning = {
      ...warn(1, 102, 'warning', { code: 'JUNCTION_DEPTH_SPREAD' }),
      datumStationIndex: 2,
    };
    const aligned = scores(fixture(), [w], scaleOf(T), [closure([1, 2], [2, 1], true)]);
    expect(aligned.station[2]).toBe(1);
    expect(aligned.station[4]).toBe(1);

    // `_START` variant propagates identically.
    const startWarn: ProjectWarning = {
      ...warn(1, 101, 'warning', { code: 'JUNCTION_DEPTH_SPREAD_START' }),
      datumStationIndex: 0,
    };
    const alignedStart = scores(fixture(), [startWarn], scaleOf(T), [closure([1, 0], [2, 0], true)]);
    expect(alignedStart.station[0]).toBe(1);
    expect(alignedStart.station[3]).toBe(1);

    // An ignored (resolved) depth-spread warning clears both anchor and partner.
    const resolved = scores(fixture(), [{ ...w, isResolved: true }], scaleOf(T), [closure([1, 2], [2, 1], true)]);
    expect(resolved.station[2]).toBe(0);
    expect(resolved.station[4]).toBe(0);

    // A datum GPS gap warning does NOT propagate across an aligned closure.
    const gpsGap: ProjectWarning = {
      ...warn(1, 102, 'warning', { code: 'datum_gps_gap' }),
      datumStationIndex: 2,
    };
    const gpsScores = scores(fixture(), [gpsGap], scaleOf(T), [closure([1, 2], [2, 1], true)]);
    expect(gpsScores.station[2]).toBe(1);
    expect(gpsScores.station[4]).toBe(0);

    // An unaligned (torn) closure must NOT carry the warning colour across.
    const torn = scores(fixture(), [w], scaleOf(T), [closure([1, 2], [2, 1], false)]);
    expect(torn.station[2]).toBe(1);
    expect(torn.station[4]).toBe(0);
  });

  it('propagates depth-spread warning colour across hidden anchored lines, hidden closure vias, and hidden merged hubs', () => {
    // Line 99 is hidden (absent from filtered SurveyData), while lines 1 and 2
    // are visible. (a) Hidden anchor 99:1 tied via aligned closure to visible
    // 2:1, and merged with visible 1:1 via stationMergedWith retaining hidden
    // refs. (b) Visible 1:2 merged with hidden via 99:0, which connects through
    // hidden bridge 99:2 to visible 2:0. (c) Fully hidden merged hub (10:1 ==
    // 20:0, both absent from filtered SurveyData) tied via 20:0 to visible 2:1
    // (which carries far-transitive closure ref to 10:1 per wire/stations.rs),
    // with the warning anchored on 10:1.
    const data = fixture({ merged: [[0, 1]] });
    data.stationMergedWith.set(0, [
      { line_id: 1, station_index: 1 },
      { line_id: 99, station_index: 1 },
    ]);
    data.stationMergedWith.set(1, [
      { line_id: 1, station_index: 0 },
      { line_id: 99, station_index: 1 },
    ]);
    data.stationMergedWith.set(2, [{ line_id: 99, station_index: 0 }]);

    // (a) Warning anchored on hidden line 99:1 reaches visible merged hub
    // (1:0, 1:1) and aligned closure partner (2:1).
    const hiddenAnchor: ProjectWarning = {
      ...warn(99, 9901, 'warning', { code: 'JUNCTION_DEPTH_SPREAD' }),
      datumStationIndex: 1,
    };
    const sHidden = scores(data, [hiddenAnchor], scaleOf(T), [closure([99, 1], [2, 1], true)]);
    expect(sHidden.station).toEqual([1, 1, 0, 0, 1]);

    // (b) Warning on visible 1:2 reaches visible 2:0 through hidden merged via
    // 99:0 -> hidden bridge 99:2 -> visible 2:0.
    const viaHiddenBridge: ProjectWarning = {
      ...warn(1, 102, 'warning', { code: 'JUNCTION_DEPTH_SPREAD' }),
      datumStationIndex: 2,
    };
    const sBridge = scores(data, [viaHiddenBridge], scaleOf(T), [
      closure([99, 0], [99, 2], true),
      closure([99, 2], [2, 0], true),
    ]);
    expect(sBridge.station[2]).toBe(1);
    expect(sBridge.station[3]).toBe(1);

    // (c) Fully hidden merged hub (10:1 == 20:0): closure connects 20:0 to
    // visible 2:1 (global 4); wire/stations.rs puts direct (20:0) and
    // far-transitive (10:1 via 20:0) entries on 2:1. Warning anchored on 10:1
    // reaches visible 2:1, and a second visible station (1:2) tied to 10:1 also
    // bridges to 2:1. Injection: drop `stationClosuresWith` seeding in
    // `getAlignedAdj` and `sHiddenHub.station[4]` stays 0.
    const hubData = fixture();
    const c1 = closure([20, 0], [2, 1], true);
    const c2 = { ...closure([10, 1], [1, 2], true), id: 2n };
    hubData.stationClosuresWith.set(4, [
      { closure_id: 1n, station_ref: { line_id: 20, station_index: 0 }, via_station: null, is_transitive: false },
      {
        closure_id: 1n,
        station_ref: { line_id: 10, station_index: 1 },
        via_station: { line_id: 20, station_index: 0 },
        is_transitive: true,
      },
    ]);
    hubData.stationClosuresWith.set(2, [
      { closure_id: 2n, station_ref: { line_id: 10, station_index: 1 }, via_station: null, is_transitive: false },
      {
        closure_id: 2n,
        station_ref: { line_id: 20, station_index: 0 },
        via_station: { line_id: 10, station_index: 1 },
        is_transitive: true,
      },
    ]);
    const hiddenHubWarn: ProjectWarning = {
      ...warn(10, 1001, 'warning', { code: 'JUNCTION_DEPTH_SPREAD' }),
      datumStationIndex: 1,
    };
    const sHiddenHub = scores(hubData, [hiddenHubWarn], scaleOf(T), [c1, c2]);
    expect(sHiddenHub.station[2]).toBe(1);
    expect(sHiddenHub.station[4]).toBe(1);
  });

  it('resolveIssueRender recomputes station scores when closure alignment changes', () => {
    const data = fixture();
    const warnings: ProjectWarning[] = [
      { ...warn(1, 102, 'warning', { code: 'JUNCTION_DEPTH_SPREAD' }), datumStationIndex: 2 },
    ];
    const i: IssueRenderInput = { color: true, labels: null, warnings, scale: scaleOf(T), palette: null };
    const torn = resolveIssueRender(data, i, [closure([1, 2], [2, 1], false)])!;
    expect(torn.scores.stationScore[4]).toBe(0);
    const aligned = resolveIssueRender(data, i, [closure([1, 2], [2, 1], true)])!;
    expect(aligned.scores.stationScore[4]).toBe(1);
  });
});

describe('resolveIssueRender', () => {
  const none = [] as const;
  const input = (over: Partial<IssueRenderInput> = {}): IssueRenderInput => ({
    color: true,
    labels: null,
    warnings: [],
    scale: scaleOf(T),
    palette: null,
    ...over,
  });

  it('is null while neither the colouring nor the labels are on', () => {
    expect(resolveIssueRender(fixture(), null, none)).toBeNull();
    expect(resolveIssueRender(fixture(), input({ color: false }), none)).toBeNull();
  });

  it('returns the same objects while nothing they depend on changes', () => {
    const data = fixture();
    const i = input();
    const a = resolveIssueRender(data, i, none);
    expect(resolveIssueRender(data, { ...i }, none)).toBe(a);
    // New warnings -> new scores.
    expect(resolveIssueRender(data, input({ warnings: [] }), none)!.scores).not.toBe(a!.scores);
  });

  it('a threshold change recomputes; the same values do not', () => {
    const data = fixture({ shots: { 0: { azimuthIn: 90, azimuthOut: 100 } } });
    const warnings: ProjectWarning[] = [];
    const a = resolveIssueRender(data, input({ warnings }), none)!;
    expect(resolveIssueRender(data, input({ warnings, scale: scaleOf({ ...T }) }), none)).toBe(a);
    const b = resolveIssueRender(data, input({ warnings, scale: scaleOf({ ...T, azimuthDiff: 5 }) }), none)!;
    expect(b.scores.shotScore[0]).toBe(2);
  });

  it('carries the label input only while the labels are on, reusing the scores', () => {
    const data = fixture();
    const warnings: ProjectWarning[] = [];
    const colourOnly = resolveIssueRender(data, input({ warnings }), none)!;
    expect(colourOnly.labels).toBeNull();
    const format = { precision: undefined, lengthUnit: 'meters' as const, abbrev: { az: 'a', inc: 'i', dep: 'd', len: 'l', loop: 'o' } };
    const withLabels = resolveIssueRender(data, input({ warnings, labels: format }), none)!;
    expect(withLabels.labels?.format).toBe(format);
    expect(withLabels.scores).toBe(colourOnly.scores);
  });
});
