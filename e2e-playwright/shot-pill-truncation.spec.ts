import { test, expect } from './fixtures/coverage';
import type { Locator, Page } from '@playwright/test';
import { setupMockedPage, createProject, seedProjectWithLines, waitForMapIdle, type LineSeed } from './helpers/app';

/**
 * Narrow-container truncation for two-colour and single-colour shot pills
 * (DataTable 96px gutter, Station Detail Connected rows, Warnings tab, and
 * prefixed pills).
 *
 * Verifies real browser geometry for:
 * - Native `from` + foreign `to` with no prefix (`StartRoom -> JunctionNorth`)
 * - Reversed colours: foreign `from` + native `to`, dot-only head stays uncrushed
 * - Three-colour shot: foreign `from` + foreign `to`
 * - Single-colour shot: two long endpoints share space instead of losing `to`
 * - Asymmetric lengths: short endpoint hugs its text and long end reclaims the rest
 * - Warnings tab shot pill stays inside its card via `inline-flex max-w-full`
 * - Line prefix (`context`) in both colour directions and single-colour shots:
 *   prefix shrinks first to protect both station names, stops before crushing
 *   the leading dot, then endpoints share space evenly
 * - Wide container: short + long endpoints hug their content with no blank gap
 * - Station Detail Connected rows and closure-adjusted view in DataTable
 */

type Ref = { line_id: number; station_index: number };

interface E2E {
  projectStore: {
    getState: () => {
      project: { lines: Array<{ id: number; shots: Array<{ id: number }> }> } | null;
      mergeStations: (a: Ref, b: Ref, answers?: unknown) => Promise<unknown>;
      refreshProjectState: () => Promise<void>;
    };
    setState: (partial: Record<string, unknown>) => void;
  };
  uiStore: {
    getState: () => {
      setSelection: (s: unknown) => void;
      setDetailPanelTab: (tab: 'details' | 'warnings') => void;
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
  fromMainWidth: number;
  fromMainScrollWidth: number;
  fromMainClientWidth: number;
  toMainWidth: number;
  toMainScrollWidth: number;
  toMainClientWidth: number;
  arrowWidth: number;
}

async function measureShotPill(pill: Locator): Promise<PillMetrics> {
  return pill.evaluate((el) => {
    const rect = (node: Element | null) => node?.getBoundingClientRect() ?? null;
    const pillBox = el.getBoundingClientRect();
    const containerBox = (el.parentElement ?? el).getBoundingClientRect();
    const dotBox = rect(el.querySelector('.sh-lpill-dot'));
    const headEl = el.querySelector('.sh-lpill-seg--head');
    const headBox = rect(headEl);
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

    return {
      pillWidth: pillBox.width,
      containerWidth: containerBox.width,
      dotWidth: dotBox?.width ?? 0,
      dotRight: dotBox?.right ?? 0,
      headWidth: headBox?.width ?? null,
      headRight: headBox?.right ?? null,
      fromMainWidth: fromMain?.getBoundingClientRect().width ?? 0,
      fromMainScrollWidth: fromMain?.scrollWidth ?? 0,
      fromMainClientWidth: fromMain?.clientWidth ?? 0,
      toMainWidth: toMain?.getBoundingClientRect().width ?? 0,
      toMainScrollWidth: toMain?.scrollWidth ?? 0,
      toMainClientWidth: toMain?.clientWidth ?? 0,
      arrowWidth: arrowEl?.getBoundingClientRect().width ?? 0,
    };
  });
}

test.describe('Shot pill narrow-container truncation', () => {
  test('DataTable, Station Detail, and Warnings keep both endpoints readable across colour combinations', async ({
    page,
  }) => {
    await setupMockedPage(page);
    await createProject(page, 'Shot Pill Truncation');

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
        // Shot 0: native StartRoom -> foreign JunctionNorth (azimuth mismatch also seeds a shot warning)
        { azimuth_in: 135, azimuth_out: 170, length: 12, depth_in: 5, depth_out: 6 },
        // Shot 1: foreign JunctionNorth -> native MiddleChamber (reversed colours)
        { azimuth_in: 140, azimuth_out: 140, length: 8, depth_in: 6, depth_out: 6 },
        // Shot 2: native MiddleChamber -> native DeepGallery (single-colour shot, two long names)
        { azimuth_in: 145, azimuth_out: 145, length: 9, depth_in: 6, depth_out: 7 },
        // Shot 3: native DeepGallery -> foreign NorthBranchEnd
        { azimuth_in: 150, azimuth_out: 150, length: 7, depth_in: 7, depth_out: 7 },
        // Shot 4: foreign NorthBranchEnd -> foreign MainStart (three-colour shot)
        { azimuth_in: 155, azimuth_out: 155, length: 6, depth_in: 7, depth_out: 8 },
        // Shot 5: foreign MainStart -> native B2 (asymmetric: long foreign -> short native)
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
        // Side[5] shows Main[0] ("MainStart", owned by Main) -> Shot 4 is Branch -> Main on Side (3-colour)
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

    // 1. Native StartRoom -> foreign JunctionNorth (no head)
    const nativeToForeign = await measureShotPill(shotPill(0));
    expect(nativeToForeign.headWidth).toBeNull();
    expect(nativeToForeign.pillWidth).toBeLessThanOrEqual(nativeToForeign.containerWidth + 1);
    expect(nativeToForeign.dotWidth).toBeGreaterThanOrEqual(6);
    expect(nativeToForeign.arrowWidth).toBeGreaterThanOrEqual(12);
    expect(nativeToForeign.fromMainWidth).toBeGreaterThanOrEqual(18);
    expect(nativeToForeign.toMainWidth).toBeGreaterThanOrEqual(18);
    expect(Math.abs(nativeToForeign.fromMainWidth - nativeToForeign.toMainWidth)).toBeLessThanOrEqual(4);

    // 2. Reversed colours: foreign JunctionNorth -> native MiddleChamber (dot-only head)
    const rev = await measureShotPill(shotPill(1));
    expect(rev.headWidth).not.toBeNull();
    expect(rev.pillWidth).toBeLessThanOrEqual(rev.containerWidth + 1);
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

    // 5. Asymmetric long foreign -> short native ("B2"): "B2" hugs its text and long end reclaims the rest
    const longToShort = await measureShotPill(shotPill(5));
    expect(longToShort.pillWidth).toBeLessThanOrEqual(longToShort.containerWidth + 1);
    expect(longToShort.toMainScrollWidth).toBeLessThanOrEqual(longToShort.toMainClientWidth + 1);
    expect(longToShort.fromMainWidth - longToShort.toMainWidth).toBeGreaterThan(8);

    // 6. Asymmetric short native ("B2") -> long foreign: "B2" hugs its text and long end reclaims the rest
    const shortToLong = await measureShotPill(shotPill(6));
    expect(shortToLong.pillWidth).toBeLessThanOrEqual(shortToLong.containerWidth + 1);
    expect(shortToLong.fromMainScrollWidth).toBeLessThanOrEqual(shortToLong.fromMainClientWidth + 1);
    expect(shortToLong.toMainWidth - shortToLong.fromMainWidth).toBeGreaterThan(10);

    // 7. Station Detail panel Connected shots stay within the panel with single-line labels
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
    const labelHeight = await prevLink.evaluate((el) => el.previousElementSibling!.getBoundingClientRect().height);
    expect(labelHeight).toBeLessThanOrEqual(26);

    // 8. Station Other-Line Shots row in Station Detail stays inside the panel with readable endpoints
    const otherShotLink = page.getByTestId(`station-detail-other-shot-${mainId}-0`).locator('button.sh-lpill');
    await expect(otherShotLink).toBeVisible();
    const otherMetrics = await measureShotPill(otherShotLink);
    expect(otherMetrics.pillWidth).toBeLessThanOrEqual(otherMetrics.containerWidth + 1);
    expect(otherMetrics.fromMainWidth).toBeGreaterThanOrEqual(18);
    expect(otherMetrics.toMainWidth).toBeGreaterThanOrEqual(18);

    // 9. Warnings tab shot pills (two-tone and single-colour) stay inside their inline-flex button and card
    await seedNames(page, [
      [sideId!, 0, 'VeryLongStartingChamberName'],
      [mainId!, 1, 'VeryLongDestinationJunctionName'],
      [sideId!, 2, 'VeryLongMiddleChamberName'],
      [sideId!, 3, 'VeryLongDeepGalleryName'],
    ]);
    await page.evaluate(
      ({ lineId, shot0Id, shot2Id }) => {
        const e2e = (window as unknown as { __E2E_TEST__: E2E }).__E2E_TEST__;
        e2e.projectStore.setState({
          warnings: [
            {
              lineId,
              shotId: shot0Id,
              shotIndex: 0,
              code: 'AZIMUTH_DIFF',
              message: 'Shot Side Passage: VeryLongStartingChamberName → VeryLongDestinationJunctionName (Main Line) azimuth mismatch 35.0°',
              severity: 'warning',
              isResolved: false,
            },
            {
              lineId,
              shotId: shot2Id,
              shotIndex: 2,
              code: 'SHORT_SHOT',
              message: 'Shot Side Passage: VeryLongMiddleChamberName → VeryLongDeepGalleryName length 0.1m below threshold',
              severity: 'warning',
              isResolved: false,
            },
          ],
        });
        e2e.uiStore.getState().setDetailPanelTab('warnings');
      },
      { lineId: sideId!, shot0Id: shotIds[0]!, shot2Id: shotIds[2]! },
    );
    const warningShotBtns = page.locator('[data-testid$="-open-shot"]');
    await expect(warningShotBtns).toHaveCount(2);
    for (const idx of [0, 1]) {
      const warningGeo = await warningShotBtns.nth(idx).evaluate((btn) => {
        const pill = btn.querySelector('.sh-lpill') as HTMLElement;
        const isSplit = pill.classList.contains('sh-lpill--split');
        const fromMain = isSplit
          ? (pill.querySelector('.sh-lpill-seg--to-arrow .sh-lpill-main') as HTMLElement)
          : (pill.querySelectorAll('.sh-lpill-shot-end')[0] as HTMLElement);
        const toMain = isSplit
          ? (pill.querySelector('.sh-lpill-seg--from-arrow .sh-lpill-main') as HTMLElement)
          : (pill.querySelectorAll('.sh-lpill-shot-end')[1] as HTMLElement);
        const card = btn.closest('.overflow-auto') ?? btn.parentElement!;
        return {
          btnDisplay: getComputedStyle(btn).display,
          pillRight: pill.getBoundingClientRect().right,
          cardRight: card.getBoundingClientRect().right,
          fromW: fromMain.getBoundingClientRect().width,
          toW: toMain.getBoundingClientRect().width,
        };
      });
      expect(warningGeo.btnDisplay).toBe('inline-flex');
      expect(warningGeo.pillRight).toBeLessThanOrEqual(warningGeo.cardRight + 1);
      expect(warningGeo.fromW).toBeGreaterThanOrEqual(24);
      expect(warningGeo.toW).toBeGreaterThanOrEqual(24);
      expect(Math.abs(warningGeo.fromW - warningGeo.toW)).toBeLessThanOrEqual(4);
    }

    // 10. Adjusted geometry view in DataTable preserves the exact same balanced shot pill layout
    await page.evaluate((lineId) => {
      const ui = (window as unknown as { __E2E_TEST__: E2E }).__E2E_TEST__.uiStore.getState();
      ui.setDetailPanelTab('details');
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

  test('prefixed two-tone and single-colour shot pills shrink the prefix first, protect the dot, share space evenly, and hug content when wide', async ({
    page,
  }) => {
    await setupMockedPage(page);
    await createProject(page, 'Shot Pill Prefix Matrix');

    // Measure CSS layout tiers directly against the app's loaded stylesheet, deriving the
    // medium width dynamically from each pill's wide measurements so font metrics never flake.
    const results = await page.evaluate(() => {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;top:0;left:0;z-index:99999;font-size:12px;background:#111;';
      document.body.appendChild(host);

      const measurePill = (pill: HTMLElement) => {
        const isSplit = pill.classList.contains('sh-lpill--split');
        const dot = pill.querySelector('.sh-lpill-dot') as HTMLElement;
        const head = pill.querySelector('.sh-lpill-seg--head') as HTMLElement | null;
        const ctx = pill.querySelector('.sh-lpill-ctx') as HTMLElement | null;
        const fromMain = isSplit
          ? (pill.querySelector('.sh-lpill-seg--to-arrow .sh-lpill-main') as HTMLElement)
          : (pill.querySelectorAll('.sh-lpill-shot-end')[0] as HTMLElement);
        const toMain = isSplit
          ? (pill.querySelector('.sh-lpill-seg--from-arrow .sh-lpill-main') as HTMLElement)
          : (pill.querySelectorAll('.sh-lpill-shot-end')[1] as HTMLElement);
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

      const mountSplit = ({
        hasHead,
        hasCtx,
        sameHead,
        fromHome,
        toHome,
        fromText,
        toText,
        widthPx,
      }: {
        hasHead: boolean;
        hasCtx: boolean;
        sameHead: boolean;
        fromHome: boolean;
        toHome: boolean;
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
          `<span class="${fromClasses}" style="--pill-bg:#2a1414;--pill-border:#dc2626;--pill-text:#fff;--pill-dot:#dc2626;--home-dot:#dc2626;">` +
          (!hasHead ? `<span class="sh-lpill-dot"></span>` : '') +
          `<span class="sh-lpill-main"><span class="sh-lpill-end">${fromText}</span></span>` +
          (fromHome ? `<span class="sh-lpill-home"></span>` : '') +
          `</span> ` +
          `<span class="sh-lpill-seg sh-lpill-seg--arrow" style="--pill-bg:#201b2a;--pill-border:#8855aa;--pill-text:#fff;">` +
          `<span class="sh-lpill-main">\u2192</span>` +
          `</span> ` +
          `<span class="sh-lpill-seg sh-lpill-seg--from-arrow sh-lpill-seg--end" style="--pill-bg:#141e33;--pill-border:#3b82f6;--pill-text:#fff;--home-dot:#3b82f6;">` +
          `<span class="sh-lpill-main"><span class="sh-lpill-end">${toText}</span></span>` +
          (toHome ? `<span class="sh-lpill-home"></span>` : '') +
          `</span>` +
          `</span>` +
          `</span>`;
        host.appendChild(box);
        return measurePill(box.firstElementChild as HTMLElement);
      };

      const mountSingle = ({
        hasCtx,
        fromText,
        toText,
        widthPx,
      }: {
        hasCtx: boolean;
        fromText: string;
        toText: string;
        widthPx: number;
      }) => {
        const box = document.createElement('div');
        box.style.cssText = `width:${widthPx}px;display:flex;min-width:0;`;
        box.innerHTML =
          `<span class="sh-lpill" style="--pill-bg:#2a1414;--pill-border:#dc2626;--pill-text:#fff;--pill-muted:#ccc;--pill-dot:#dc2626;">` +
          `<span class="sh-lpill-dot"></span>` +
          (hasCtx ? `<span class="sh-lpill-ctx">Side Passage:</span> ` : '') +
          `<span class="sh-lpill-shot">` +
          `<span class="sh-lpill-main sh-lpill-shot-end"><span class="sh-lpill-end">${fromText}</span></span> ` +
          `<span class="sh-lpill-shot-arrow">\u2192</span> ` +
          `<span class="sh-lpill-main sh-lpill-shot-end"><span class="sh-lpill-end">${toText}</span></span>` +
          `</span>` +
          `</span>`;
        host.appendChild(box);
        return measurePill(box.firstElementChild as HTMLElement);
      };

      // A. Foreign-from with line prefix (reversed colours + home dot on from)
      const revCtxWide = mountSplit({ hasHead: true, hasCtx: true, sameHead: false, fromHome: true, toHome: false, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 400 });
      const revCtxMedW = Math.round(revCtxWide.pillW - revCtxWide.ctxW! * 0.5);
      const revCtxMedium = mountSplit({ hasHead: true, hasCtx: true, sameHead: false, fromHome: true, toHome: false, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: revCtxMedW });
      const revCtxNarrow = mountSplit({ hasHead: true, hasCtx: true, sameHead: false, fromHome: true, toHome: false, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 120 });

      // B. Native-from with line prefix (same-colour head + home dot on to)
      const sameCtxWide = mountSplit({ hasHead: true, hasCtx: true, sameHead: true, fromHome: false, toHome: true, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 400 });
      const sameCtxMedW = Math.round(sameCtxWide.pillW - sameCtxWide.ctxW! * 0.5);
      const sameCtxMedium = mountSplit({ hasHead: true, hasCtx: true, sameHead: true, fromHome: false, toHome: true, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: sameCtxMedW });
      const sameCtxNarrow = mountSplit({ hasHead: true, hasCtx: true, sameHead: true, fromHome: false, toHome: true, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 115 });

      // C. Single-colour shot with line prefix
      const singleCtxWide = mountSingle({ hasCtx: true, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 400 });
      const singleCtxMedW = Math.round(singleCtxWide.pillW - singleCtxWide.ctxW! * 0.5);
      const singleCtxMedium = mountSingle({ hasCtx: true, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: singleCtxMedW });
      const singleCtxNarrow = mountSingle({ hasCtx: true, fromText: 'StartRoom', toText: 'JunctionNorth', widthPx: 115 });

      // D. Wide container hug-content check: short "1" + long "JunctionNorth" must never stretch "1"
      const wideHugNoHead = mountSplit({ hasHead: false, hasCtx: false, sameHead: false, fromHome: false, toHome: true, fromText: '1', toText: 'JunctionNorth', widthPx: 400 });
      const wideHugWithHead = mountSplit({ hasHead: true, hasCtx: false, sameHead: false, fromHome: true, toHome: false, fromText: '1', toText: 'JunctionNorth', widthPx: 400 });
      const wideHugSingle = mountSingle({ hasCtx: false, fromText: '1', toText: 'JunctionNorth', widthPx: 400 });

      host.remove();
      return {
        revCtxWide,
        revCtxMedium,
        revCtxNarrow,
        sameCtxWide,
        sameCtxMedium,
        sameCtxNarrow,
        singleCtxWide,
        singleCtxMedium,
        singleCtxNarrow,
        wideHugNoHead,
        wideHugWithHead,
        wideHugSingle,
      };
    });

    // A. Foreign-from with line prefix:
    expect(results.revCtxWide.ctxTruncated).toBe(false);
    expect(results.revCtxWide.fromTruncated).toBe(false);
    expect(results.revCtxWide.toTruncated).toBe(false);
    expect(results.revCtxMedium.ctxTruncated).toBe(true);
    expect(results.revCtxMedium.fromTruncated).toBe(false);
    expect(results.revCtxMedium.toTruncated).toBe(false);
    expect(results.revCtxNarrow.pillW).toBeLessThanOrEqual(121);
    expect(results.revCtxNarrow.headRight!).toBeGreaterThanOrEqual(results.revCtxNarrow.dotRight + 1);
    expect(results.revCtxNarrow.fromW).toBeGreaterThanOrEqual(22);
    expect(results.revCtxNarrow.toW).toBeGreaterThanOrEqual(22);
    expect(Math.abs(results.revCtxNarrow.fromW - results.revCtxNarrow.toW)).toBeLessThanOrEqual(4);

    // B. Native-from with line prefix (same-colour head):
    expect(results.sameCtxWide.ctxTruncated).toBe(false);
    expect(results.sameCtxWide.fromTruncated).toBe(false);
    expect(results.sameCtxWide.toTruncated).toBe(false);
    expect(results.sameCtxMedium.ctxTruncated).toBe(true);
    expect(results.sameCtxMedium.fromTruncated).toBe(false);
    expect(results.sameCtxMedium.toTruncated).toBe(false);
    expect(results.sameCtxNarrow.pillW).toBeLessThanOrEqual(116);
    expect(results.sameCtxNarrow.headRight!).toBeGreaterThanOrEqual(results.sameCtxNarrow.dotRight + 1);
    expect(results.sameCtxNarrow.fromW).toBeGreaterThanOrEqual(22);
    expect(results.sameCtxNarrow.toW).toBeGreaterThanOrEqual(22);
    expect(Math.abs(results.sameCtxNarrow.fromW - results.sameCtxNarrow.toW)).toBeLessThanOrEqual(4);

    // C. Single-colour shot with line prefix:
    expect(results.singleCtxWide.ctxTruncated).toBe(false);
    expect(results.singleCtxWide.fromTruncated).toBe(false);
    expect(results.singleCtxWide.toTruncated).toBe(false);
    expect(results.singleCtxMedium.ctxTruncated).toBe(true);
    expect(results.singleCtxMedium.fromTruncated).toBe(false);
    expect(results.singleCtxMedium.toTruncated).toBe(false);
    expect(results.singleCtxNarrow.pillW).toBeLessThanOrEqual(116);
    expect(results.singleCtxNarrow.fromW).toBeGreaterThanOrEqual(22);
    expect(results.singleCtxNarrow.toW).toBeGreaterThanOrEqual(22);
    expect(Math.abs(results.singleCtxNarrow.fromW - results.singleCtxNarrow.toW)).toBeLessThanOrEqual(4);

    // D. Wide hug-content invariant for two-tone and single-colour pills:
    expect(results.wideHugNoHead.fromW).toBeLessThanOrEqual(results.wideHugNoHead.fromScrollW + 2);
    expect(results.wideHugNoHead.fromW).toBeLessThan(20);
    expect(results.wideHugWithHead.fromW).toBeLessThanOrEqual(results.wideHugWithHead.fromScrollW + 2);
    expect(results.wideHugWithHead.fromW).toBeLessThan(20);
    expect(results.wideHugSingle.fromW).toBeLessThanOrEqual(results.wideHugSingle.fromScrollW + 2);
    expect(results.wideHugSingle.fromW).toBeLessThan(20);
  });
});
