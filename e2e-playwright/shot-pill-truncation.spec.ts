import { test, expect } from './fixtures/coverage';
import type { Locator, Page } from '@playwright/test';
import { setupMockedPage, createProject, seedProjectWithLines, waitForMapIdle, type LineSeed } from './helpers/app';

/**
 * Issue #843 U4: two-colour and single-colour shot pills in narrow containers
 * (DataTable 96px gutter, Station Detail Connected rows, and prefixed pills).
 *
 * Verifies real browser geometry (Chromium flexbox) for:
 * - U4 exact case: native `from` + foreign `to`, no prefix (`StartRoom -> JunctionNorth`)
 * - Reversed colours: foreign `from` + native `to`, dot-only head stays uncrushed
 * - Three-colour shot: foreign `from` + foreign `to`
 * - Single-colour shot: two long endpoints share space instead of losing `to`
 * - Asymmetric lengths: short endpoint stays 100% untruncated while long endpoint ellipsizes
 * - Line prefix (`context`) in BOTH colour directions: prefix shrinks first to protect
 *   both station names, stops before crushing the leading dot, then endpoints share space
 * - Wide container: short + long endpoints hug their content with no blank gap
 * - Station Detail Connected rows & Plan (read-only) mode
 */

type Ref = { line_id: number; station_index: number };
const ref = (line_id: number, station_index: number): Ref => ({ line_id, station_index });

interface E2E {
  projectStore: {
    getState: () => {
      project: { lines: Array<{ id: number; shots: Array<{ id: number }> }> } | null;
      mergeStations: (a: Ref, b: Ref, answers?: unknown) => Promise<unknown>;
      refreshProjectState: () => Promise<void>;
    };
  };
  uiStore: {
    getState: () => {
      setSelection: (s: unknown) => void;
      setGeometryMode: (mode: 'measured' | 'adjusted') => void;
    };
  };
}

async function seedNames(page: Page, names: Array<[number, number, string]>): Promise<void> {
  await page.evaluate(async (list) => {
    const w = window as unknown as {
      __MOCK_SET_STATION_NAME__: (l: number, i: number, n: string | null) => void;
      __E2E_TEST__: E2E;
    };
    for (const [lineId, idx, name] of list) w.__MOCK_SET_STATION_NAME__(lineId, idx, name);
    await w.__E2E_TEST__.projectStore.getState().refreshProjectState();
  }, names);
}

interface PillMetrics {
  pillWidth: number;
  containerWidth: number;
  dotWidth: number;
  dotRight: number;
  headWidth: number | null;
  headRight: number | null;
  ctxWidth: number | null;
  fromMainWidth: number;
  fromMainScrollWidth: number;
  fromMainClientWidth: number;
  toMainWidth: number;
  toMainScrollWidth: number;
  toMainClientWidth: number;
  arrowWidth: number;
  fromSegLeft: number;
  toSegRight: number;
  pillRight: number;
}

async function measureShotPill(pill: Locator): Promise<PillMetrics> {
  return pill.evaluate((el) => {
    const rect = (node: Element | null) => node?.getBoundingClientRect() ?? null;
    const pillBox = el.getBoundingClientRect();
    const containerBox = (el.parentElement ?? el).getBoundingClientRect();
    const dotBox = rect(el.querySelector('.sh-lpill-dot'));
    const headEl = el.querySelector('.sh-lpill-seg--head');
    const headBox = rect(headEl);
    const ctxBox = rect(el.querySelector('.sh-lpill-ctx'));
    const isSplit = el.classList.contains('sh-lpill--split');
    const fromMain = isSplit
      ? (el.querySelector('.sh-lpill-seg--to-arrow .sh-lpill-main') as HTMLElement | null)
      : (el.querySelectorAll('.sh-lpill-shot-end')[0] as HTMLElement | null);
    const toMain = isSplit
      ? (el.querySelector('.sh-lpill-seg--from-arrow .sh-lpill-main') as HTMLElement | null)
      : (el.querySelectorAll('.sh-lpill-shot-end')[1] as HTMLElement | null);
    const arrowEl = isSplit
      ? el.querySelector('.sh-lpill-seg--arrow')
      : el.querySelector('.sh-lpill-shot-arrow');
    const fromSeg = isSplit ? el.querySelector('.sh-lpill-seg--to-arrow') : fromMain;
    const toSeg = isSplit ? el.querySelector('.sh-lpill-seg--from-arrow') : toMain;

    return {
      pillWidth: pillBox.width,
      containerWidth: containerBox.width,
      dotWidth: dotBox?.width ?? 0,
      dotRight: dotBox?.right ?? 0,
      headWidth: headBox?.width ?? null,
      headRight: headBox?.right ?? null,
      ctxWidth: ctxBox?.width ?? null,
      fromMainWidth: fromMain?.getBoundingClientRect().width ?? 0,
      fromMainScrollWidth: fromMain?.scrollWidth ?? 0,
      fromMainClientWidth: fromMain?.clientWidth ?? 0,
      toMainWidth: toMain?.getBoundingClientRect().width ?? 0,
      toMainScrollWidth: toMain?.scrollWidth ?? 0,
      toMainClientWidth: toMain?.clientWidth ?? 0,
      arrowWidth: arrowEl?.getBoundingClientRect().width ?? 0,
      fromSegLeft: fromSeg?.getBoundingClientRect().left ?? 0,
      toSegRight: toSeg?.getBoundingClientRect().right ?? 0,
      pillRight: pillBox.right,
    };
  });
}

test.describe('Shot pill narrow-container truncation (#843 U4)', () => {
  test('DataTable 96px gutter keeps both endpoints readable for two-colour, reversed, three-colour, and single-colour shots', async ({
    page,
  }) => {
    await setupMockedPage(page);
    await createProject(page, 'U4 Shot Pill Truncation');

    const main: LineSeed = {
      name: 'Main Line',
      shots: [
        { azimuth_in: 0, azimuth_out: 0, length: 10, depth_in: 5, depth_out: 5 },
        { azimuth_in: 10, azimuth_out: 10, length: 10, depth_in: 5, depth_out: 6 },
      ],
    };
    const side: LineSeed = {
      name: 'Side Passage',
      shots: [
        // Shot 0: native StartRoom -> foreign JunctionNorth (exact U4 case)
        { azimuth_in: 135, azimuth_out: 135, length: 12, depth_in: 5, depth_out: 6 },
        // Shot 1: foreign JunctionNorth -> native MiddleChamber (reversed colours)
        { azimuth_in: 140, azimuth_out: 140, length: 8, depth_in: 6, depth_out: 6 },
        // Shot 2: native MiddleChamber -> native DeepGallery (single-colour shot, two long names)
        { azimuth_in: 145, azimuth_out: 145, length: 9, depth_in: 6, depth_out: 7 },
        // Shot 3: native DeepGallery -> foreign NorthBranchEnd (three-line project check)
        { azimuth_in: 150, azimuth_out: 150, length: 7, depth_in: 7, depth_out: 7 },
        // Shot 4: foreign NorthBranchEnd -> foreign SouthAnchor (three-colour shot!)
        { azimuth_in: 155, azimuth_out: 155, length: 6, depth_in: 7, depth_out: 8 },
        // Shot 5: foreign SouthAnchor -> native B2 (asymmetric: long foreign -> short native)
        { azimuth_in: 160, azimuth_out: 160, length: 5, depth_in: 8, depth_out: 8 },
        // Shot 6: native B2 -> foreign VeryLongEastEndpoint (asymmetric: short native -> long foreign)
        { azimuth_in: 165, azimuth_out: 165, length: 5, depth_in: 8, depth_out: 9 },
      ],
    };
    const branch: LineSeed = {
      name: 'North Branch',
      shots: [
        { azimuth_in: 45, azimuth_out: 45, length: 8, depth_in: 7, depth_out: 7 },
        { azimuth_in: 50, azimuth_out: 50, length: 8, depth_in: 7, depth_out: 8 },
      ],
    };

    await seedProjectWithLines(page, [main, side, branch]);
    await waitForMapIdle(page);

    const [mainId, sideId, branchId] = await page.evaluate(() =>
      (window as unknown as { __E2E_TEST__: E2E }).__E2E_TEST__.projectStore.getState().project!.lines.map((l) => l.id),
    );

    await seedNames(page, [
      [mainId!, 0, 'MainStart'],
      [mainId!, 1, 'JunctionNorth'],
      [mainId!, 2, 'VeryLongEastEndpoint'],
      [sideId!, 0, 'StartRoom'],
      [sideId!, 2, 'MiddleChamber'],
      [sideId!, 3, 'DeepGallery'],
      [sideId!, 6, 'B2'],
      [branchId!, 0, 'NorthBranchEnd'],
      [branchId!, 1, 'SouthAnchor'],
    ]);

    // Merge junctions keeping Main Line / North Branch as owners.
    await page.evaluate(
      async ({ m, s, b }) => {
        const store = (window as unknown as { __E2E_TEST__: E2E }).__E2E_TEST__.projectStore.getState();
        // Side[1] shows Main[1] ("JunctionNorth", owned by Main)
        await store.mergeStations({ line_id: m, station_index: 1 }, { line_id: s, station_index: 1 });
        // Side[4] shows Branch[0] ("NorthBranchEnd", owned by Branch - pass keep since sideId < branchId)
        await store.mergeStations(
          { line_id: b, station_index: 0 },
          { line_id: s, station_index: 4 },
          { keep: b * 100_000 + 0, renames: [] },
        );
        // Side[5] shows Main[0] ("MainStart", owned by Main) -> Shot 4 is Branch -> Main on Side (3-colour!)
        await store.mergeStations({ line_id: m, station_index: 0 }, { line_id: s, station_index: 5 });
        // Side[7] shows Main[2] ("VeryLongEastEndpoint", owned by Main)
        await store.mergeStations({ line_id: m, station_index: 2 }, { line_id: s, station_index: 7 });
      },
      { m: mainId!, s: sideId!, b: branchId! },
    );

    // Select Side Passage and open the DataTable (Shots view).
    await page.evaluate((lineId) => {
      (window as unknown as { __E2E_TEST__: E2E }).__E2E_TEST__.uiStore
        .getState()
        .setSelection({ type: 'line', lineId });
    }, sideId!);
    await page.keyboard.press('Control+3');
    await expect(page.getByTestId('data-table')).toBeVisible({ timeout: 3000 });

    const shotIds = await page.evaluate((lineId) => {
      const line = (window as unknown as { __E2E_TEST__: E2E }).__E2E_TEST__.projectStore
        .getState()
        .project!.lines.find((l) => l.id === lineId)!;
      return line.shots.map((s) => s.id);
    }, sideId!);

    const shotPill = (idx: number) =>
      page.getByTestId(`data-table-shot-row-label-${sideId}-${shotIds[idx]}`).locator('.sh-lpill');

    // 1. Exact U4 case: native StartRoom -> foreign JunctionNorth (no head)
    const u4 = await measureShotPill(shotPill(0));
    expect(u4.headWidth).toBeNull();
    expect(u4.pillWidth).toBeLessThanOrEqual(u4.containerWidth + 1);
    expect(u4.dotWidth).toBeGreaterThanOrEqual(6);
    expect(u4.arrowWidth).toBeGreaterThanOrEqual(12);
    expect(u4.fromMainWidth).toBeGreaterThanOrEqual(18);
    expect(u4.toMainWidth).toBeGreaterThanOrEqual(18);
    expect(Math.abs(u4.fromMainWidth - u4.toMainWidth)).toBeLessThanOrEqual(4);

    // 2. Reversed colours: foreign JunctionNorth -> native MiddleChamber (dot-only head)
    const rev = await measureShotPill(shotPill(1));
    expect(rev.headWidth).not.toBeNull();
    expect(rev.pillWidth).toBeLessThanOrEqual(rev.containerWidth + 1);
    // Dot-only head must not shrink and crush the dot.
    expect(rev.dotWidth).toBeGreaterThanOrEqual(6);
    expect(rev.headRight!).toBeGreaterThanOrEqual(rev.dotRight + 1);
    expect(rev.fromMainWidth).toBeGreaterThanOrEqual(15);
    expect(rev.toMainWidth).toBeGreaterThanOrEqual(15);
    expect(Math.abs(rev.fromMainWidth - rev.toMainWidth)).toBeLessThanOrEqual(4);

    // 3. Single-colour shot with two long endpoints: MiddleChamber -> DeepGallery
    const single = await measureShotPill(shotPill(2));
    expect(single.pillWidth).toBeLessThanOrEqual(single.containerWidth + 1);
    expect(single.dotWidth).toBeGreaterThanOrEqual(6);
    expect(single.arrowWidth).toBeGreaterThanOrEqual(10);
    expect(single.fromMainWidth).toBeGreaterThanOrEqual(18);
    expect(single.toMainWidth).toBeGreaterThanOrEqual(18);
    expect(Math.abs(single.fromMainWidth - single.toMainWidth)).toBeLessThanOrEqual(4);

    // 4. Three-colour shot: foreign NorthBranchEnd -> foreign MainStart on Side Passage
    const three = await measureShotPill(shotPill(4));
    expect(three.headWidth).not.toBeNull();
    expect(three.pillWidth).toBeLessThanOrEqual(three.containerWidth + 1);
    expect(three.headRight!).toBeGreaterThanOrEqual(three.dotRight + 1);
    expect(three.fromMainWidth).toBeGreaterThanOrEqual(15);
    expect(three.toMainWidth).toBeGreaterThanOrEqual(15);
    expect(Math.abs(three.fromMainWidth - three.toMainWidth)).toBeLessThanOrEqual(4);

    // 5. Asymmetric long foreign -> short native ("B2"): "B2" stays 100% untruncated!
    const longToShort = await measureShotPill(shotPill(5));
    expect(longToShort.pillWidth).toBeLessThanOrEqual(longToShort.containerWidth + 1);
    expect(longToShort.toMainScrollWidth).toBeLessThanOrEqual(longToShort.toMainClientWidth + 1);
    expect(longToShort.fromMainWidth).toBeGreaterThanOrEqual(20);

    // 6. Asymmetric short native ("B2") -> long foreign: "B2" stays 100% untruncated!
    const shortToLong = await measureShotPill(shotPill(6));
    expect(shortToLong.pillWidth).toBeLessThanOrEqual(shortToLong.containerWidth + 1);
    expect(shortToLong.fromMainScrollWidth).toBeLessThanOrEqual(shortToLong.fromMainClientWidth + 1);
    expect(shortToLong.toMainWidth).toBeGreaterThanOrEqual(24);

    // 7. Station Detail panel Connected shots stay within the panel and keep both endpoints readable
    await page.evaluate(
      ({ lineId }) => {
        (window as unknown as { __E2E_TEST__: E2E }).__E2E_TEST__.uiStore
          .getState()
          .setSelection({ type: 'station', stationRef: { line_id: lineId, station_index: 1 } });
      },
      { lineId: sideId! },
    );
    const prevLink = page.getByTestId(`shot-${sideId}-1-link`);
    const nextLink = page.getByTestId(`shot-${sideId}-2-link`);
    await expect(prevLink).toBeVisible();
    await expect(nextLink).toBeVisible();
    const prevMetrics = await measureShotPill(prevLink);
    expect(prevMetrics.fromMainWidth).toBeGreaterThanOrEqual(24);
    expect(prevMetrics.toMainWidth).toBeGreaterThanOrEqual(24);
    // Label beside Previous shot must stay on one line (shrink-0).
    const labelHeight = await prevLink.evaluate((el) => el.previousElementSibling!.getBoundingClientRect().height);
    expect(labelHeight).toBeLessThanOrEqual(26);

    // 8. Station Other-Line Shots row in Station Detail stays inside the panel with readable endpoints
    const otherShotLink = page.getByTestId(`station-detail-other-shot-${mainId}-0`).locator('button.sh-lpill');
    await expect(otherShotLink).toBeVisible();
    const otherMetrics = await measureShotPill(otherShotLink);
    expect(otherMetrics.pillWidth).toBeLessThanOrEqual(otherMetrics.containerWidth + 1);
    expect(otherMetrics.fromMainWidth).toBeGreaterThanOrEqual(18);
    expect(otherMetrics.toMainWidth).toBeGreaterThanOrEqual(18);

    // 9. Closure-adjusted (read-only) view preserves the exact same shot pill layout in DataTable & Details
    await page.evaluate((lineId) => {
      const ui = (window as unknown as { __E2E_TEST__: E2E }).__E2E_TEST__.uiStore.getState();
      ui.setGeometryMode('adjusted');
      ui.setSelection({ type: 'line', lineId });
    }, sideId!);
    await page.getByTestId('data-table-view-shots').click();
    await expect(shotPill(0)).toBeVisible();
    const adjMetrics = await measureShotPill(shotPill(0));
    expect(adjMetrics.fromMainWidth).toBeGreaterThanOrEqual(18);
    expect(adjMetrics.toMainWidth).toBeGreaterThanOrEqual(18);
    expect(Math.abs(adjMetrics.fromMainWidth - adjMetrics.toMainWidth)).toBeLessThanOrEqual(4);
  });

  test('prefixed shot pills shrink the line prefix first, protect the dot, share space evenly, and hug content when wide', async ({
    page,
  }) => {
    await setupMockedPage(page);
    await createProject(page, 'U4 Prefix Matrix');

    // Mount a live DOM fixture using the app's exact loaded stylesheet and class structure
    // so we can measure every width tier (wide / medium / narrow) deterministically.
    const results = await page.evaluate(() => {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;top:0;left:0;z-index:99999;font-size:12px;background:#111;';
      document.body.appendChild(host);

      const mkSplit = ({
        hasHead,
        hasCtx,
        sameHead,
        fromText,
        toText,
        widthPx,
      }: {
        hasHead: boolean;
        hasCtx: boolean;
        sameHead: boolean;
        fromText: string;
        toText: string;
        widthPx: number;
      }) => {
        const box = document.createElement('div');
        box.style.cssText = `width:${widthPx}px;display:flex;min-width:0;`;
        const headHtml = hasHead
          ? `<span class="sh-lpill-seg sh-lpill-seg--start sh-lpill-seg--head${hasCtx ? ' sh-lpill-seg--ctx' : ''}${sameHead ? ' sh-lpill-seg--same-next' : ''}" style="--pill-bg:#2a1414;--pill-border:#dc2626;--pill-text:#fff;--pill-muted:#ccc;--pill-dot:#dc2626;">` +
            `<span class="sh-lpill-dot"></span>` +
            (hasCtx ? `<span class="sh-lpill-ctx">Side Passage:</span> ` : '') +
            `</span>`
          : '';
        const fromClasses = `sh-lpill-seg sh-lpill-seg--to-arrow${!hasHead ? ' sh-lpill-seg--start sh-lpill-seg--has-dot' : ''}${sameHead ? ' sh-lpill-seg--same-prev' : ''}`;
        box.innerHTML =
          `<span class="sh-lpill sh-lpill--split">` +
          headHtml +
          `<span class="sh-lpill-body${hasHead ? ' sh-lpill-body--after-head' : ''}">` +
          `<span class="${fromClasses}" style="--pill-bg:#2a1414;--pill-border:#dc2626;--pill-text:#fff;--pill-dot:#dc2626;">` +
          (!hasHead ? `<span class="sh-lpill-dot"></span>` : '') +
          `<span class="sh-lpill-main"><span class="sh-lpill-end">${fromText}</span></span>` +
          `</span> ` +
          `<span class="sh-lpill-seg sh-lpill-seg--arrow" style="--pill-bg:#201b2a;--pill-border:#8855aa;--pill-text:#fff;">` +
          `<span class="sh-lpill-main">\u2192</span>` +
          `</span> ` +
          `<span class="sh-lpill-seg sh-lpill-seg--from-arrow sh-lpill-seg--end" style="--pill-bg:#141e33;--pill-border:#3b82f6;--pill-text:#fff;">` +
          `<span class="sh-lpill-main"><span class="sh-lpill-end">${toText}</span></span>` +
          `</span>` +
          `</span>` +
          `</span>`;
        host.appendChild(box);
        const pill = box.firstElementChild as HTMLElement;
        const dot = pill.querySelector('.sh-lpill-dot') as HTMLElement;
        const head = pill.querySelector('.sh-lpill-seg--head') as HTMLElement | null;
        const ctx = pill.querySelector('.sh-lpill-ctx') as HTMLElement | null;
        const fromMain = pill.querySelector('.sh-lpill-seg--to-arrow .sh-lpill-main') as HTMLElement;
        const toMain = pill.querySelector('.sh-lpill-seg--from-arrow .sh-lpill-main') as HTMLElement;
        return {
          pillW: pill.getBoundingClientRect().width,
          dotW: dot.getBoundingClientRect().width,
          dotRight: dot.getBoundingClientRect().right,
          headW: head?.getBoundingClientRect().width ?? null,
          headRight: head?.getBoundingClientRect().right ?? null,
          ctxW: ctx?.getBoundingClientRect().width ?? null,
          ctxTruncated: ctx ? ctx.scrollWidth > ctx.clientWidth + 1 : false,
          fromW: fromMain.getBoundingClientRect().width,
          fromTruncated: fromMain.scrollWidth > fromMain.clientWidth + 1,
          fromScrollW: fromMain.scrollWidth,
          toW: toMain.getBoundingClientRect().width,
          toTruncated: toMain.scrollWidth > toMain.clientWidth + 1,
          toScrollW: toMain.scrollWidth,
        };
      };

      // A. Foreign-from with line prefix ("Side Passage: StartRoom -> JunctionNorth")
      const revCtxWide = mkSplit({ hasHead: true, hasCtx: true, sameHead: false, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 400 });
      const revCtxMedium = mkSplit({ hasHead: true, hasCtx: true, sameHead: false, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 210 });
      const revCtxNarrow = mkSplit({ hasHead: true, hasCtx: true, sameHead: false, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 120 });

      // B. Native-from with line prefix (same-colour head: "Side Passage: StartRoom -> JunctionNorth")
      const sameCtxWide = mkSplit({ hasHead: true, hasCtx: true, sameHead: true, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 400 });
      const sameCtxMedium = mkSplit({ hasHead: true, hasCtx: true, sameHead: true, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 205 });
      const sameCtxNarrow = mkSplit({ hasHead: true, hasCtx: true, sameHead: true, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 115 });

      // C. Wide container hug-content check: short "1" + long "JunctionNorth" must NOT add blank padding to "1"
      const wideHugNoHead = mkSplit({ hasHead: false, hasCtx: false, sameHead: false, fromText: '1', toText: 'JunctionNorth', widthPx: 400 });
      const wideHugWithHead = mkSplit({ hasHead: true, hasCtx: false, sameHead: false, fromText: '1', toText: 'JunctionNorth', widthPx: 400 });

      host.remove();
      return {
        revCtxWide,
        revCtxMedium,
        revCtxNarrow,
        sameCtxWide,
        sameCtxMedium,
        sameCtxNarrow,
        wideHugNoHead,
        wideHugWithHead,
      };
    });

    // A. Foreign-from with line prefix:
    // Wide: nothing truncated
    expect(results.revCtxWide.ctxTruncated).toBe(false);
    expect(results.revCtxWide.fromTruncated).toBe(false);
    expect(results.revCtxWide.toTruncated).toBe(false);
    // Medium: prefix truncates while BOTH station names stay 100% intact!
    expect(results.revCtxMedium.ctxTruncated).toBe(true);
    expect(results.revCtxMedium.fromTruncated).toBe(false);
    expect(results.revCtxMedium.toTruncated).toBe(false);
    // Narrow: prefix collapsed to dot min-width without crushing dot; BOTH endpoints share space evenly!
    expect(results.revCtxNarrow.pillW).toBeLessThanOrEqual(121);
    expect(results.revCtxNarrow.headRight!).toBeGreaterThanOrEqual(results.revCtxNarrow.dotRight + 1);
    expect(results.revCtxNarrow.fromW).toBeGreaterThanOrEqual(22);
    expect(results.revCtxNarrow.toW).toBeGreaterThanOrEqual(22);
    expect(Math.abs(results.revCtxNarrow.fromW - results.revCtxNarrow.toW)).toBeLessThanOrEqual(4);

    // B. Native-from with line prefix (same-colour head):
    expect(results.sameCtxWide.ctxTruncated).toBe(false);
    expect(results.sameCtxWide.fromTruncated).toBe(false);
    expect(results.sameCtxWide.toTruncated).toBe(false);
    // Medium: prefix truncates while BOTH station names stay 100% intact!
    expect(results.sameCtxMedium.ctxTruncated).toBe(true);
    expect(results.sameCtxMedium.fromTruncated).toBe(false);
    expect(results.sameCtxMedium.toTruncated).toBe(false);
    // Narrow: dot uncrushed, BOTH StartRoom and JunctionNorth share remaining space evenly!
    expect(results.sameCtxNarrow.pillW).toBeLessThanOrEqual(116);
    expect(results.sameCtxNarrow.headRight!).toBeGreaterThanOrEqual(results.sameCtxNarrow.dotRight + 1);
    expect(results.sameCtxNarrow.fromW).toBeGreaterThanOrEqual(22);
    expect(results.sameCtxNarrow.toW).toBeGreaterThanOrEqual(22);
    expect(Math.abs(results.sameCtxNarrow.fromW - results.sameCtxNarrow.toW)).toBeLessThanOrEqual(4);

    // C. Wide hug-content invariant: short "1" must hug its own text width, never stretch to match "JunctionNorth"
    expect(results.wideHugNoHead.fromW).toBeLessThanOrEqual(results.wideHugNoHead.fromScrollW + 2);
    expect(results.wideHugNoHead.fromW).toBeLessThan(20);
    expect(results.wideHugWithHead.fromW).toBeLessThanOrEqual(results.wideHugWithHead.fromScrollW + 2);
    expect(results.wideHugWithHead.fromW).toBeLessThan(20);
  });
});
